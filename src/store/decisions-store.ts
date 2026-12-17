/**
 * Pending blocking decisions (approvals, clarify batches, sudo/secret prompts)
 * and connection requests (`connection.request` / `connection.respond`).
 */

import { atom } from 'nanostores';
import { hermesDb } from '../lib/db/database';
import type { PendingDecisionRow } from '../lib/db/schema';
import { tenantGuard } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import {
  gatewaySocketPool,
  type GatewayServerRequest,
} from '../lib/network/gateway-socket-pool';
import {
  readString,
  type JsonObject,
  type PendingConnectionDto,
  type PendingDecisionDto,
} from '../lib/protocol/dtos';
import { $activeServer, registerTenantLifecycle } from './servers-store';

export const $pendingDecisions = atom<PendingDecisionDto[]>([]);
export const $pendingConnections = atom<PendingConnectionDto[]>([]);

function rowToDecisionDto(row: PendingDecisionRow): PendingDecisionDto {
  let parsed: Partial<PendingDecisionDto> = {};
  try {
    parsed = JSON.parse(row.payloadJson) as Partial<PendingDecisionDto>;
  } catch {
    // Fallback to row metadata
  }
  return {
    ...parsed,
    request_id: row.requestId,
    rpc_id: row.rpcId ?? parsed.rpc_id ?? row.requestId,
    profile: row.profileName,
    session_id: row.sessionId ?? parsed.session_id,
    kind: row.kind,
    method: row.method ?? parsed.method,
    title: row.title ?? parsed.title,
    summary: row.summary ?? parsed.summary,
    created_at: row.createdAt,
  };
}

function resetDecisionsStore(): void {
  $pendingDecisions.set([]);
  $pendingConnections.set([]);
}

export async function loadPendingDecisions(): Promise<PendingDecisionDto[]> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return [];
  const rows = await tenantGuard.listRows<'pendingDecisions', PendingDecisionRow>(
    ctx,
    'pendingDecisions',
  );
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  const dtos = rows.toSorted((a, b) => b.createdAt - a.createdAt).map(rowToDecisionDto);
  $pendingDecisions.set(dtos);
  return dtos;
}

async function removeDecisionFromDb(requestId: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;
  await tenantGuard.withTenantWrite(ctx, 'pendingDecisions', async () => {
    await hermesDb.pendingDecisions.delete([server.id, requestId]);
  });
  await loadPendingDecisions();
}

export async function respondToDecision(
  decision: PendingDecisionDto,
  choice: 'allow_once' | 'allow_always' | 'deny',
  reason?: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.resolvePendingDecision(ctx, decision.request_id, choice, reason);
    await loadPendingDecisions();
    return;
  }

  const socket = await gatewaySocketPool.ensureSocket(server, decision.profile);
  const rpcId = decision.rpc_id ?? decision.request_id;
  const method = decision.method ?? 'tool.approval';
  const payload: JsonObject = reason ? { decision: choice, reason } : { decision: choice };
  socket.respondToServerRequest(rpcId, method, payload);
  await removeDecisionFromDb(decision.request_id);
}

export async function respondToClarify(
  decision: PendingDecisionDto,
  answers: JsonObject,
  cancelled = false,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const socket = await gatewaySocketPool.ensureSocket(server, decision.profile);
    const rpcId = decision.rpc_id ?? decision.request_id;
    if (cancelled) {
      socket.declineServerRequest(rpcId, 'User cancelled clarification');
    } else {
      socket.respondToServerRequest(rpcId, 'clarify', { answers });
    }
  }
  await removeDecisionFromDb(decision.request_id);
}

export async function respondToSecret(
  decision: PendingDecisionDto,
  value: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const socket = await gatewaySocketPool.ensureSocket(server, decision.profile);
    const rpcId = decision.rpc_id ?? decision.request_id;
    const method = decision.method ?? decision.kind;
    if (method === 'sudo') {
      socket.respondToServerRequest(rpcId, 'sudo', { password: value });
    } else if (method === 'vault.unlock_prompt') {
      socket.respondToServerRequest(rpcId, 'vault.unlock_prompt', { passphrase: value });
    } else if (method === 'vault.code') {
      socket.respondToServerRequest(rpcId, 'vault.code', { code: value });
    } else {
      socket.respondToServerRequest(rpcId, 'secret', { value });
    }
  }
  await removeDecisionFromDb(decision.request_id);
}

export async function respondToConnection(
  opId: string,
  result: JsonObject,
): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;

  if (!server.isDemo) {
    const socket = await gatewaySocketPool.ensureSocket(server);
    await socket.call('connection.respond', { op_id: opId, ...result });
  }
  $pendingConnections.set($pendingConnections.get().filter((c) => c.op_id !== opId));
}

async function handleIncomingServerRequest(req: GatewayServerRequest): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || server.isDemo || !ctx) return;

  const requestId = String(req.id);
  const kind: PendingDecisionRow['kind'] =
    req.method === 'clarify'
      ? 'clarify'
      : req.method === 'sudo'
        ? 'sudo'
        : req.method === 'secret' ||
            req.method === 'vault.unlock_prompt' ||
            req.method === 'vault.code'
          ? 'secret'
          : 'approval';

  const title =
    readString(req.params['title']) ??
    readString(req.params['prompt']) ??
    readString(req.params['tool_name']) ??
    (kind === 'clarify' ? 'Clarification needed' : 'Approval requested');
  const summary =
    readString(req.params['summary']) ??
    readString(req.params['description']) ??
    readString(req.params['command']);
  const sessionId = readString(req.params['session_id']);
  const profileName = readString(req.params['profile']) ?? req.profile ?? 'default';

  const row: PendingDecisionRow = {
    serverId: server.id,
    requestId,
    rpcId: req.id,
    profileName,
    sessionId,
    kind,
    method: req.method,
    title,
    summary,
    payloadJson: JSON.stringify({
      ...req.params,
      request_id: requestId,
      rpc_id: req.id,
      profile: profileName,
      session_id: sessionId,
      kind,
      method: req.method,
      title,
      summary,
    }),
    createdAt: Date.now(),
  };
  await tenantGuard.putRow(ctx, 'pendingDecisions', row);
  await loadPendingDecisions();
}

gatewaySocketPool.onServerRequest((req) => {
  void handleIncomingServerRequest(req);
});

registerTenantLifecycle({
  hydrate: async () => {
    await loadPendingDecisions();
  },
  reset: resetDecisionsStore,
});
