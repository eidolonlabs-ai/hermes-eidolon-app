/**
 * Companion profiles, Soul/Mind/Skills/Curator, Usage Analytics,
 * MCP Connectors, Hosted Connected Apps, and Model selection store.
 */

import { atom } from 'nanostores';
import { hermesDb } from '../lib/db/database';
import type { CompanionRow, CompanionSkillRow, LearningNodeRow } from '../lib/db/schema';
import { tenantGuard, type DemoServerId } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import { gatewaySocketPool } from '../lib/network/gateway-socket-pool';
import { hermesRestClient } from '../lib/network/rest-client';
import {
  isJsonObject,
  readString,
  type ConnectedAppsState,
  type JsonObject,
  type CuratorStatusDto,
  type LearningGraphResponse,
  type McpOAuthFlowSnapshot,
  type McpServerDto,
  type McpTestResult,
  type ProfileDto,
  type UsageAnalyticsResponse,
} from '../lib/protocol/dtos';
import { $activeServer, registerTenantLifecycle } from './servers-store';

export interface ModelProviderOption {
  readonly slug: string;
  readonly name: string;
  readonly models: readonly string[];
  readonly featured_models: readonly string[];
  readonly authenticated?: boolean;
  readonly is_current?: boolean;
}

export interface ModelOptionsState {
  readonly providers: readonly ModelProviderOption[];
  readonly model?: string;
  readonly provider?: string;
}

export const $companions = atom<CompanionRow[]>([]);
export const $selectedProfileName = atom<string>('default');
export const $activeSoulMarkdown = atom<string>('');
export const $learningGraph = atom<LearningGraphResponse | null>(null);
export const $companionSkills = atom<CompanionSkillRow[]>([]);
export const $curatorStatus = atom<CuratorStatusDto | null>(null);
export const $usageAnalytics = atom<UsageAnalyticsResponse | null>(null);
export const $mcpServers = atom<McpServerDto[]>([]);
export const $connectedApps = atom<ConnectedAppsState>({
  loaded: false,
  available: false,
  apps: [],
});
/** Offline catalogue for Demo Mode; live servers answer `model.options`. */
const DEMO_MODEL_OPTIONS: ModelOptionsState = {
  providers: [
    {
      slug: 'anthropic',
      name: 'Anthropic',
      models: ['anthropic/claude-sonnet-4', 'anthropic/claude-opus-5.5', 'anthropic/claude-haiku-4.5'],
      featured_models: ['anthropic/claude-sonnet-4'],
      authenticated: true,
    },
    {
      slug: 'openai',
      name: 'OpenAI',
      models: ['openai/gpt-5', 'openai/gpt-5-mini'],
      featured_models: ['openai/gpt-5'],
      authenticated: true,
    },
    {
      slug: 'google',
      name: 'Google',
      models: ['google/gemini-2.5-pro', 'google/gemma-4-31b'],
      featured_models: ['google/gemini-2.5-pro'],
      authenticated: true,
    },
  ],
};

export const $modelOptions = atom<ModelOptionsState>(DEMO_MODEL_OPTIONS);

/**
 * Session-scoped settings (`session.mutate`) live in the chat store; it
 * registers this bridge so the two stores do not import each other.
 */
export interface SessionSettingsBridge {
  /** The chat a profile-level change should apply to (open chat, else main thread). */
  resolveConversation(profile: string): string | undefined;
  supportsSessionAuthority(profile: string): boolean;
  mutate(
    profile: string,
    sessionKey: string,
    operation: 'model' | 'reasoning',
    payload: JsonObject,
  ): Promise<JsonObject>;
  runtimeSessionId(profile: string, sessionKey: string): string | undefined;
}

let sessionSettingsBridge: SessionSettingsBridge | null = null;

export function registerSessionSettingsBridge(bridge: SessionSettingsBridge): void {
  sessionSettingsBridge = bridge;
}

function resetCompanionsStore(): void {
  $companions.set([]);
  $selectedProfileName.set('default');
  $activeSoulMarkdown.set('');
  $learningGraph.set(null);
  $companionSkills.set([]);
  $curatorStatus.set(null);
  $usageAnalytics.set(null);
  $mcpServers.set([]);
  $connectedApps.set({ loaded: false, available: false, apps: [] });
  $modelOptions.set(DEMO_MODEL_OPTIONS);
}

export async function loadCompanions(): Promise<CompanionRow[]> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return [];

  if (server.isDemo) {
    const rows = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    $companions.set(rows);
    const active = rows.find((c) => c.active) ?? rows[0];
    if (active) $selectedProfileName.set(active.profileName);
    return rows;
  }

  // Load cached first
  const cached = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  if (cached.length > 0) $companions.set(cached);

  try {
    const socket = await gatewaySocketPool.ensureSocket(server);
    const raw = await socket.call('profiles.list', {});
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    if (isJsonObject(raw) && Array.isArray(raw['profiles'])) {
      const profiles = raw['profiles'] as unknown as ProfileDto[];
      // `is_default` is the server's flag; `active` is the older/demo spelling.
      const activeName =
        readString(raw['active']) ??
        profiles.find((p) => p.active === true || p.is_default === true)?.name;
      const now = Date.now();
      const cachedByName = new Map(cached.map((c) => [c.profileName, c]));
      const rows: CompanionRow[] = profiles.map((p) => {
        const prev = cachedByName.get(p.name);
        const canonical = isJsonObject(p.canonical_session)
          ? readString(p.canonical_session['resolved_id']) ?? readString(p.canonical_session['id'])
          : undefined;
        const hasAvatar = p.has_avatar === true;
        return {
          serverId: server.id,
          profileName: p.name,
          displayName: p.display_name || p.name,
          active: p.active === true || p.is_default === true || p.name === activeName,
          model: p.model || prev?.model,
          provider: p.provider || prev?.provider,
          reasoningEffort: p.reasoning_effort ?? prev?.reasoningEffort,
          description: p.description || prev?.description,
          hasAvatar,
          avatarDataUrl: hasAvatar ? prev?.avatarDataUrl : undefined,
          skillCount: p.skill_count ?? 0,
          canonicalSessionId: canonical ?? prev?.canonicalSessionId,
          updatedAt: now,
        };
      });
      await tenantGuard.bulkPutRows(ctx, 'companions', rows);
      if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
      $companions.set(rows);
      if (activeName) $selectedProfileName.set(activeName);

      // Fetch companion avatar photos asynchronously via `profiles.get_asset` (tenant-fenced)
      const avatarProfiles = rows.filter((r) => r.hasAvatar);
      if (avatarProfiles.length > 0) {
        void Promise.allSettled(
          avatarProfiles.map(async (row) => {
            const assetRaw = await socket.call('profiles.get_asset', {
              name: row.profileName,
              asset: 'avatar',
            });
            if (!isJsonObject(assetRaw)) return;
            const found = assetRaw['found'] !== false;
            const dataUrl = found
              ? readString(assetRaw['data']) ?? readString(assetRaw['data_url'])
              : undefined;
            if (!dataUrl || tenantGuard.getCurrentContext()?.generation !== ctx.generation) {
              return;
            }
            const current = $companions.get();
            const existing = current.find((c) => c.profileName === row.profileName) ?? row;
            const updated: CompanionRow = {
              ...existing,
              hasAvatar: true,
              avatarDataUrl: dataUrl,
              updatedAt: Date.now(),
            };
            await tenantGuard.putRow(ctx, 'companions', updated);
            if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
            $companions.set(
              $companions.get().map((c) => (c.profileName === row.profileName ? updated : c)),
            );
          }),
        );
      }

      return rows;
    }
  } catch {
    // Keep cached companions if offline
  }

  return $companions.get();
}

export async function loadCompanionSoul(profile: string): Promise<string> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return '';

  if (server.isDemo) {
    const md = await demoTransport.getSoulMarkdown(ctx, profile);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return '';
    $activeSoulMarkdown.set(md);
    return md;
  }

  const resp = await hermesRestClient.getProfileSoul(server, profile);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return '';
  $activeSoulMarkdown.set(resp.content);
  return resp.content;
}

export async function saveCompanionSoul(profile: string, md: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.updateSoulMarkdown(ctx, profile, md);
  } else {
    await hermesRestClient.updateProfileSoul(server, profile, md);
  }
  $activeSoulMarkdown.set(md);
}

export async function saveCompanionDescription(
  profile: string,
  description: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    await hermesRestClient.updateProfileDescription(server, profile, description);
  }

  const existing = await hermesDb.companions.get([server.id, profile]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'companions', {
      ...existing,
      description: description.trim(),
      updatedAt: Date.now(),
    });
    const rows = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
    $companions.set(rows);
  }
}

export async function uploadCompanionAvatar(profile: string, dataUrl: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const socket = await gatewaySocketPool.ensureSocket(server, profile);
    // `ProfilesSetAssetParams` is `{ name, asset, data | clear }`.
    const raw = await socket.call('profiles.set_asset', {
      name: profile,
      asset: 'avatar',
      data: dataUrl,
    });
    if (isJsonObject(raw) && raw['ok'] === false) {
      throw new Error('The server did not accept that photo.');
    }
  }

  const existing = await hermesDb.companions.get([server.id, profile]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'companions', {
      ...existing,
      hasAvatar: true,
      avatarDataUrl: dataUrl,
      updatedAt: Date.now(),
    });
    const rows = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
    $companions.set(rows);
  }
}

export async function removeCompanionAvatar(profile: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const socket = await gatewaySocketPool.ensureSocket(server, profile);
    const raw = await socket.call('profiles.set_asset', {
      name: profile,
      asset: 'avatar',
      clear: true,
    });
    if (isJsonObject(raw) && raw['ok'] === false) {
      throw new Error('The server could not remove that photo.');
    }
  }

  const existing = await hermesDb.companions.get([server.id, profile]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'companions', {
      ...existing,
      hasAvatar: false,
      avatarDataUrl: undefined,
      updatedAt: Date.now(),
    });
    const rows = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
    $companions.set(rows);
  }
}

export async function loadCompanionMind(profile: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    const allNodes = await tenantGuard.listRows<'learningNodes', LearningNodeRow>(
      ctx,
      'learningNodes',
    );
    const profileNodes = allNodes.filter((n) => n.profileName === profile);
    const allSkills = await tenantGuard.listRows<'companionSkills', CompanionSkillRow>(
      ctx,
      'companionSkills',
    );
    const profileSkills = allSkills.filter((s) => s.profileName === profile);
    const curator = await demoTransport.getCuratorStatus(ctx);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;

    $companionSkills.set(profileSkills);
    $curatorStatus.set(curator);
    $learningGraph.set({
      nodes: profileNodes.map((n) => ({
        id: n.nodeId,
        label: n.label,
        kind: n.kind,
        memorySource: n.memorySource,
        timestamp: n.timestamp,
        category: n.category,
        useCount: n.useCount,
        state: n.state,
        createdBy: n.createdBy,
        pinned: n.pinned,
      })),
      edges: [],
      clusters: [],
      memory: profileNodes.map((n) => ({
        source: n.memorySource ?? 'memory',
        title: n.label,
        body: n.content ?? n.label,
        fingerprint: n.nodeId,
        timestamp: n.timestamp,
      })),
      stats: {
        nodes: profileNodes.length,
        learned_skills: profileSkills.length,
        memory_nodes: profileNodes.length,
        memory_skill_edges: 0,
        used: profileNodes.reduce((sum, n) => sum + n.useCount, 0),
        agent_created: 0,
      },
    });
    return;
  }

  // The three surfaces are independent: one missing route must not blank the rest.
  const [graphResult, skillsResult, curatorResult] = await Promise.allSettled([
    hermesRestClient.getLearningGraph(server, profile),
    hermesRestClient.listSkills(server, profile),
    hermesRestClient.getCuratorStatus(server, profile),
  ]);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
  if (
    graphResult.status === 'rejected' &&
    skillsResult.status === 'rejected' &&
    curatorResult.status === 'rejected'
  ) {
    throw graphResult.reason instanceof Error
      ? graphResult.reason
      : new Error('Could not load this companion\'s mind.');
  }

  if (graphResult.status === 'fulfilled') $learningGraph.set(graphResult.value);
  if (curatorResult.status === 'fulfilled') $curatorStatus.set(curatorResult.value);
  if (skillsResult.status === 'rejected') return;
  const skills = skillsResult.value;

  const now = Date.now();
  const skillRows: CompanionSkillRow[] = skills.map((s) => ({
    serverId: server.id,
    profileName: profile,
    skillName: s.name,
    description: s.description,
    category: s.category,
    enabled: s.enabled,
    locked: s.locked,
    usage: s.usage,
    provenance: s.provenance,
    updatedAt: now,
  }));
  await tenantGuard.bulkPutRows(ctx, 'companionSkills', skillRows);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
  $companionSkills.set(skillRows);
}

export async function editLearningNode(
  profile: string,
  id: string,
  content: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.upsertMemoryNode(ctx, profile, id, content);
  } else {
    await hermesRestClient.editLearningNode(server, id, content, profile);
  }
  await loadCompanionMind(profile);
}

export async function deleteLearningNode(profile: string, id: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.deleteMemoryNode(ctx, profile, id);
  } else {
    await hermesRestClient.deleteLearningNode(server, id, profile);
  }
  await loadCompanionMind(profile);
}

export async function toggleSkill(
  profile: string,
  name: string,
  enabled: boolean,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.toggleSkill(ctx, profile, name, enabled);
  } else {
    await hermesRestClient.toggleSkill(server, name, enabled, profile);
  }
  await loadCompanionMind(profile);
}

export async function toggleCuratorPaused(profile: string, paused: boolean): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    const current = await demoTransport.getCuratorStatus(ctx);
    const updated: CuratorStatusDto = { ...current, paused };
    await tenantGuard.putRow(ctx, 'companionBlobs', {
      serverId: server.id,
      profileName: 'default',
      blobKey: 'curator-status',
      mimeType: 'application/json',
      jsonPayload: JSON.stringify(updated),
      updatedAt: Date.now(),
    });
    $curatorStatus.set(updated);
    return;
  }

  await hermesRestClient.setCuratorPaused(server, paused, profile);
  await loadCompanionMind(profile);
}

export async function runCuratorNow(profile: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    const next = await demoTransport.triggerCuratorRun(ctx);
    $curatorStatus.set(next);
    return;
  }

  await hermesRestClient.triggerCuratorRun(server, profile);
  await loadCompanionMind(profile);
}

export async function loadUsageAnalytics(
  days: 7 | 30 | 90 = 30,
  profile?: string,
): Promise<UsageAnalyticsResponse | null> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return null;

  if (server.isDemo) {
    const usage = demoTransport.getUsageAnalytics(server.id as DemoServerId, days, profile);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return null;
    $usageAnalytics.set(usage);
    return usage;
  }

  const usage = await hermesRestClient.getUsageAnalytics(server, days, profile);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return null;
  $usageAnalytics.set(usage);
  return usage;
}

export async function loadMcpServers(profile?: string): Promise<McpServerDto[]> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return [];

  if (server.isDemo) {
    const list = demoTransport.getDemoMcpServers();
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    $mcpServers.set(list);
    return list;
  }

  const list = await hermesRestClient.listMcpServers(server, profile);
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  $mcpServers.set(list);
  return list;
}

export async function testMcpServer(profile: string, name: string): Promise<McpTestResult> {
  const server = $activeServer.get();
  if (!server) return { ok: false, toolCount: 0, error: 'No active server' };
  if (server.isDemo) return demoTransport.testDemoMcpServer(name);
  return hermesRestClient.testMcpServer(server, name, profile);
}

export async function startMcpOAuth(
  profile: string,
  name: string,
): Promise<McpOAuthFlowSnapshot> {
  const server = $activeServer.get();
  if (!server) return { status: 'error', error: 'No active server' };
  if (server.isDemo) {
    return { flow_id: `demo-oauth-${name}`, status: 'complete' };
  }
  return hermesRestClient.startMcpOAuth(server, name, profile);
}

export async function loadConnectedApps(profile = 'default'): Promise<ConnectedAppsState> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return { loaded: true, available: false, apps: [] };

  if (server.isDemo) {
    const state = demoTransport.getDemoConnectedApps();
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) {
      return { loaded: false, available: false, apps: [] };
    }
    $connectedApps.set(state);
    return state;
  }

  try {
    const state = await gatewaySocketPool.fetchConnectedApps(server, profile);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) {
      return { loaded: false, available: false, apps: [] };
    }
    $connectedApps.set(state);
    return state;
  } catch (err) {
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) {
      return { loaded: false, available: false, apps: [] };
    }
    const fallback: ConnectedAppsState = {
      loaded: true,
      available: false,
      apps: [],
      error: err instanceof Error ? err.message : String(err),
    };
    $connectedApps.set(fallback);
    return fallback;
  }
}

export async function connectApp(profile: string, slug: string): Promise<string> {
  const server = $activeServer.get();
  if (!server) return 'failed';
  if (server.isDemo) {
    const current = $connectedApps.get();
    $connectedApps.set({
      ...current,
      apps: current.apps.map((app) =>
        app.slug === slug
          ? { ...app, connected: true, status: 'active', connectionId: `demo-conn-${slug}` }
          : app,
      ),
    });
    return 'connected';
  }

  const started = await gatewaySocketPool.startConnectorOperation(server, profile, [slug]);
  const opId = readString(started['op_id']);
  const firstTarget = (op: JsonObject): JsonObject | undefined => {
    const targets = Array.isArray(op['targets']) ? op['targets'] : [];
    return targets.find((t): t is JsonObject => isJsonObject(t));
  };
  // The operation hands back a URL where the user authorizes the account.
  const connectUrl = readString(firstTarget(started)?.['connect_url']);
  if (connectUrl && /^https?:\/\//i.test(connectUrl) && typeof window !== 'undefined') {
    window.open(connectUrl, '_blank', 'noopener,noreferrer');
  }
  if (!opId) return 'pending';

  // `ConnectionOperationStatus` has no `status`: it settles, and each target has a `state`.
  const terminal = new Set(['connected', 'failed', 'expired', 'skipped']);
  let state = readString(firstTarget(started)?.['state']) ?? 'pending';
  let settled = started['settled'] === true;
  for (let attempt = 0; attempt < 150 && !settled && !terminal.has(state); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    if ($activeServer.get()?.id !== server.id) return 'pending';
    const status = await gatewaySocketPool.getConnectorOperationStatus(server, profile, opId);
    settled = status['settled'] === true;
    state = readString(firstTarget(status)?.['state']) ?? state;
  }
  await loadConnectedApps(profile);
  return terminal.has(state) ? state : settled ? 'connected' : 'pending';
}

export async function disconnectApp(profile: string, connectionId: string): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;
  if (server.isDemo) {
    const current = $connectedApps.get();
    $connectedApps.set({
      ...current,
      apps: current.apps.map((app) =>
        app.connectionId === connectionId
          ? { ...app, connected: false, status: undefined, connectionId: undefined }
          : app,
      ),
    });
    return;
  }

  await gatewaySocketPool.removeConnectedAccount(server, profile, connectionId);
  await loadConnectedApps(profile);
}

/**
 * Loads the model catalogue the server can actually route to
 * (`model.options`). Keeps the previous catalogue if the call fails.
 */
export async function loadModelOptions(profile: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;
  if (server.isDemo) {
    $modelOptions.set(DEMO_MODEL_OPTIONS);
    return;
  }
  try {
    const socket = await gatewaySocketPool.ensureSocket(server, profile);
    const sessionKey = sessionSettingsBridge?.resolveConversation(profile);
    const runtimeId = sessionKey
      ? sessionSettingsBridge?.runtimeSessionId(profile, sessionKey)
      : undefined;
    const raw = await socket.call('model.options', {
      profile,
      ...(runtimeId ? { session_id: runtimeId } : {}),
    });
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    if (!isJsonObject(raw) || !Array.isArray(raw['providers'])) return;
    const readList = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    const providers: ModelProviderOption[] = [];
    for (const item of raw['providers']) {
      if (!isJsonObject(item)) continue;
      const slug = readString(item['slug']);
      if (!slug) continue;
      providers.push({
        slug,
        name: readString(item['name']) ?? slug,
        models: readList(item['models']),
        featured_models: readList(item['featured_models']),
        authenticated: item['authenticated'] === true,
        is_current: item['is_current'] === true,
      });
    }
    if (providers.length === 0) return;
    $modelOptions.set({
      providers,
      model: readString(raw['model']),
      provider: readString(raw['provider']),
    });
  } catch {
    // Older gateways may not serve model.options; keep what is shown.
  }
}

export async function setCompanionModel(
  profile: string,
  model: string,
  provider: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const bridge = sessionSettingsBridge;
    const sessionKey = bridge?.resolveConversation(profile);
    if (bridge && sessionKey && bridge.supportsSessionAuthority(profile)) {
      // A live chat switches through the session authority, which may ask
      // for confirmation (e.g. the switch drops context) before applying.
      let result = await bridge.mutate(profile, sessionKey, 'model', { model, provider });
      if (readString(result['status']) === 'confirmation_required') {
        const token = readString(result['confirm']);
        const question =
          readString(result['confirm_message']) ?? `Switch this chat to ${model}?`;
        const agreed =
          typeof window === 'undefined' || !token ? false : window.confirm(question);
        if (!agreed || !token) throw new Error('Model switch cancelled.');
        result = await bridge.mutate(profile, sessionKey, 'model', {
          model,
          provider,
          confirm: token,
        });
      }
    } else {
      // No attached chat: set the companion's default model on its profile.
      await hermesRestClient.updateProfileModel(server, profile, provider, model);
    }
  }

  const existing = await hermesDb.companions.get([server.id, profile]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'companions', {
      ...existing,
      model,
      provider,
      updatedAt: Date.now(),
    });
    const rows = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
    $companions.set(rows);
  }
}

export async function setReasoningEffort(profile: string, effort: string | null): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const bridge = sessionSettingsBridge;
    const sessionKey = bridge?.resolveConversation(profile);
    if (!bridge || !sessionKey || !bridge.supportsSessionAuthority(profile)) {
      throw new Error('Open a chat with this companion to change its thinking effort.');
    }
    // `effort: null` turns extended thinking off.
    await bridge.mutate(profile, sessionKey, 'reasoning', { effort });
  }

  const existing = await hermesDb.companions.get([server.id, profile]);
  if (existing) {
    await tenantGuard.putRow(ctx, 'companions', {
      ...existing,
      reasoningEffort: effort ?? undefined,
      updatedAt: Date.now(),
    });
    const rows = await tenantGuard.listRows<'companions', CompanionRow>(ctx, 'companions');
    $companions.set(rows);
  }
}

registerTenantLifecycle({
  hydrate: async () => {
    await loadCompanions();
  },
  reset: resetCompanionsStore,
});
