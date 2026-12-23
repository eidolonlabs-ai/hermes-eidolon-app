/**
 * Server lifecycle, active tenant switching, workspace generation fencing,
 * TOFU identity conflict state, relay capability detection, and App Lock state.
 */

import { atom } from 'nanostores';
import { hermesDb } from '../lib/db/database';
import type { SavedServerRow, ServerAuthType } from '../lib/db/schema';
import {
  tenantGuard,
  type DemoServerId,
  type ScopedTenantContext,
} from '../lib/db/tenant-guard';
import { demoDialogEngine } from '../lib/demo/demo-dialog-engine';
import { resetDemoServer, seedDemoWorld } from '../lib/demo/demo-seeder';
import { gatewaySocketPool } from '../lib/network/gateway-socket-pool';
import {
  TofuIdentityConflictError,
  detectRelayCapabilities,
  fetchStatusAnonymously,
  hermesRestClient,
  verifyTofuInstallId,
  type RelayCapabilities,
} from '../lib/network/rest-client';
import { normalizeServerUrl, validateCustomHeaders } from '../lib/protocol/address-parser';
import { appQueryClient } from '../lib/query-client';
import { appLockService } from '../lib/security/app-lock';
import { credentialVault, type ServerCredentials } from '../lib/security/credential-vault';
import { syncPreferencesToDom } from './preferences-store';

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  | 'session_expired';

export interface TofuConflictState {
  readonly serverId: string;
  readonly serverName: string;
  readonly baseUrl: string;
  readonly expectedInstallId: string;
  readonly actualInstallId: string;
}

export interface AddLiveServerInput {
  readonly name?: string;
  readonly rawUrl: string;
  readonly authType: ServerAuthType;
  readonly credentials?: ServerCredentials;
  readonly customHeaders?: Record<string, string>;
  readonly useRelay?: boolean;
  readonly relayCookieSourceId?: string;
}

export interface TenantLifecycleHooks {
  readonly hydrate: (server: SavedServerRow, ctx: ScopedTenantContext) => Promise<void> | void;
  readonly reset: () => void;
}

export const $savedServers = atom<SavedServerRow[]>([]);
export const $activeServer = atom<SavedServerRow | null>(null);
export const $connectionState = atom<ConnectionState>('idle');
export const $relayAvailable = atom<boolean>(false);
export const $relayCapabilities = atom<RelayCapabilities>({ relay: false, pkceLoopback: false });
export const $tofuConflict = atom<TofuConflictState | null>(null);
export const $workspaceGeneration = atom<number>(0);
export const $appLocked = atom<boolean>(appLockService.getState().locked);
export const $bootstrapped = atom<boolean>(false);

const lifecycleHooks = new Set<TenantLifecycleHooks>();

export function registerTenantLifecycle(hooks: TenantLifecycleHooks): () => void {
  lifecycleHooks.add(hooks);
  return () => {
    lifecycleHooks.delete(hooks);
  };
}

appLockService.subscribe((state) => {
  $appLocked.set(state.locked);
});

async function refreshSavedServersAtom(): Promise<SavedServerRow[]> {
  const rows = await hermesDb.servers.toArray();
  const sorted = rows.toSorted((a, b) => b.createdAt - a.createdAt);
  $savedServers.set(sorted);
  return sorted;
}

function resetAllFeatureStores(): void {
  for (const hook of lifecycleHooks) {
    hook.reset();
  }
}

async function hydrateAllFeatureStores(
  server: SavedServerRow,
  ctx: ScopedTenantContext,
): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const hook of lifecycleHooks) {
    tasks.push(Promise.resolve(hook.hydrate(server, ctx)));
  }
  await Promise.allSettled(tasks);
}

/**
 * Bootstraps the application: syncs theme DOM attributes, detects local relay
 * capabilities, loads saved servers from Dexie, and activates the active server.
 */
export async function bootstrapApp(): Promise<void> {
  syncPreferencesToDom();

  const caps = await detectRelayCapabilities();
  $relayCapabilities.set(caps);
  $relayAvailable.set(caps.relay);

  const servers = await refreshSavedServersAtom();
  const active = servers.find((s) => s.isActive) ?? null;

  if (active) {
    await activateServer(active.id);
  } else {
    $activeServer.set(null);
    $connectionState.set('idle');
  }

  $bootstrapped.set(true);
}

/**
 * Switches to `serverId`: bumps workspace generation, disconnects previous
 * sockets, clears transient feature stores, activates tenant in `TenantGuard`,
 * and hydrates all stores for the new tenant.
 */
export async function activateServer(serverId: string): Promise<ScopedTenantContext> {
  const prevServerId = $activeServer.get()?.id ?? tenantGuard.getActiveServerId();
  gatewaySocketPool.disconnectAll();
  appQueryClient.clear();
  if (prevServerId) {
    tenantGuard.revokeObjectUrlsForServer(prevServerId);
  }
  resetAllFeatureStores();
  $tofuConflict.set(null);

  const ctx = await tenantGuard.activateServer(serverId);
  $workspaceGeneration.set(ctx.generation);

  const servers = await refreshSavedServersAtom();
  const active = servers.find((s) => s.id === serverId) ?? null;
  $activeServer.set(active);

  if (!active) {
    $connectionState.set('idle');
    return ctx;
  }

  if (active.isDemo) {
    $connectionState.set('connected');
    await hydrateAllFeatureStores(active, ctx);
    return ctx;
  }

  $connectionState.set('connecting');
  try {
    if (active.useRelay && $relayAvailable.get()) {
      const creds = await credentialVault.loadCredentials(active.id);
      await hermesRestClient.registerRelayTarget(
        active.id,
        active.baseUrl,
        creds?.customHeaders ?? {},
      );
    }

    // Phase 2 TOFU install_id check on authenticated status
    const status = await hermesRestClient.fetchAuthenticatedStatus(active);
    const verifiedInstallId = verifyTofuInstallId(active, status.install_id, servers);
    if (verifiedInstallId && verifiedInstallId !== active.pinnedInstallId) {
      await hermesDb.servers.update(active.id, {
        pinnedInstallId: verifiedInstallId,
        lastSeenVersion: status.version ?? active.lastSeenVersion,
        lastConnectedAt: Date.now(),
      });
      await refreshSavedServersAtom();
    }

    await gatewaySocketPool.ensureSocket(active);
    $connectionState.set('connected');
  } catch (err) {
    if (err instanceof TofuIdentityConflictError) {
      $tofuConflict.set({
        serverId: active.id,
        serverName: active.name,
        baseUrl: active.baseUrl,
        expectedInstallId: err.expectedInstallId,
        actualInstallId: err.actualInstallId,
      });
      $connectionState.set('offline');
      return ctx;
    }
    $connectionState.set('offline');
  }

  await hydrateAllFeatureStores(active, ctx);
  return ctx;
}

/**
 * Seeds (if needed) and activates one of the 4 Built-In Demo Worlds.
 */
export async function launchDemoWorld(presetId: DemoServerId = 'demo'): Promise<void> {
  const prevServerId = $activeServer.get()?.id ?? tenantGuard.getActiveServerId();
  gatewaySocketPool.disconnectAll();
  appQueryClient.clear();
  if (prevServerId) {
    tenantGuard.revokeObjectUrlsForServer(prevServerId);
  }
  resetAllFeatureStores();
  const { server, context } = await seedDemoWorld(presetId);
  $workspaceGeneration.set(context.generation);
  await refreshSavedServersAtom();
  $activeServer.set(server);
  $connectionState.set('connected');
  await hydrateAllFeatureStores(server, context);
}

/**
 * Resets the currently active Demo World back to its factory seed data.
 */
export async function resetActiveDemoWorld(): Promise<void> {
  const active = $activeServer.get();
  if (!active?.isDemo) return;
  gatewaySocketPool.disconnectAll();
  appQueryClient.clear();
  tenantGuard.revokeObjectUrlsForServer(active.id);
  demoDialogEngine.resetServer(active.id);
  resetAllFeatureStores();
  const { server, context } = await resetDemoServer(active.id as DemoServerId);
  $workspaceGeneration.set(context.generation);
  await refreshSavedServersAtom();
  $activeServer.set(server);
  $connectionState.set('connected');
  await hydrateAllFeatureStores(server, context);
}

/**
 * Adds a live Hermes server:
 * 1. Normalizes URL and validates custom proxy headers
 * 2. Phase 1 anonymous `/api/status` probe (no auth headers, `credentials: 'omit'`)
 * 3. Creates a local random UUID server record & saves encrypted credentials
 * 4. Registers relay target if local relay is enabled
 * 5. Activates server (which runs Phase 2 TOFU `install_id` verification & connects WS)
 */
export async function addLiveServer(input: AddLiveServerInput): Promise<SavedServerRow> {
  const parsed = normalizeServerUrl(input.rawUrl);
  if (!parsed.ok) {
    throw parsed.error;
  }

  const headerCheck = validateCustomHeaders(input.customHeaders ?? {});
  if (!headerCheck.valid) {
    throw new Error(headerCheck.errors.join(' '));
  }

  const useRelay = input.useRelay ?? $relayAvailable.get();
  const anonStatus = await fetchStatusAnonymously(parsed.url, {
    customHeaders: headerCheck.sanitized,
    useRelay,
  }).catch(() => null);

  const hostname = new URL(parsed.url).hostname;
  const created = await tenantGuard.createServer({
    name: input.name?.trim() || hostname,
    baseUrl: parsed.url,
    isDemo: false,
    authRequired: anonStatus?.auth_required ?? input.authType !== 'none',
    authType: input.authType,
    useRelay,
    lastSeenVersion: anonStatus?.version,
    activate: false,
  });

  if (input.credentials || Object.keys(headerCheck.sanitized).length > 0) {
    await credentialVault.saveCredentials(created.server.id, {
      ...input.credentials,
      customHeaders: headerCheck.sanitized,
    });
  }

  if (useRelay && $relayAvailable.get() && input.relayCookieSourceId) {
    await hermesRestClient.registerRelayTarget(
      created.server.id,
      parsed.url,
      headerCheck.sanitized,
      input.relayCookieSourceId,
    );
  }

  await activateServer(created.server.id);
  const updated = (await hermesDb.servers.get(created.server.id)) ?? created.server;
  return updated;
}

/**
 * Resolves a blocking TOFU `"Server Identity Changed"` modal.
 */
export async function resolveTofuConflict(trustNewIdentity: boolean): Promise<void> {
  const conflict = $tofuConflict.get();
  if (!conflict) return;
  $tofuConflict.set(null);

  if (!trustNewIdentity) {
    gatewaySocketPool.disconnectAll();
    $connectionState.set('offline');
    return;
  }

  await hermesDb.servers.update(conflict.serverId, {
    pinnedInstallId: conflict.actualInstallId,
  });
  await activateServer(conflict.serverId);
}

/**
 * Removes a server and atomically purges all 12 tables, encrypted credentials,
 * object URLs, and scoped localStorage keys via `purgeServerTenant`.
 */
export async function removeServer(serverId: string): Promise<void> {
  const wasActive = $activeServer.get()?.id === serverId;
  appQueryClient.clear();
  tenantGuard.revokeObjectUrlsForServer(serverId);
  if (wasActive) {
    gatewaySocketPool.disconnectAll();
    resetAllFeatureStores();
  }

  await hermesRestClient.unregisterRelayTarget(serverId);
  await tenantGuard.purgeServerTenant(serverId);

  const remaining = await refreshSavedServersAtom();
  if (wasActive) {
    const next = remaining[0];
    if (next) {
      await activateServer(next.id);
    } else {
      $activeServer.set(null);
      $connectionState.set('idle');
    }
  }
}

export async function reconnectActiveServer(): Promise<void> {
  const active = $activeServer.get();
  if (!active) return;
  await activateServer(active.id);
}
