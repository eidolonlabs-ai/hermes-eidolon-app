/**
 * Pending blocking decisions (approvals, clarify, sudo/secret prompts) and
 * account-connection requests.
 *
 * Prompts reach the client over two transports:
 * - `canonical`: `approval.request` / `clarify.request` *events* published by
 *   the session authority, answered with the `approval.respond` /
 *   `clarify.respond` RPCs and retired by `*.settled` / `approval.cancelled`.
 * - `request`: server->client JSON-RPC request frames (`approval`, `clarify`,
 *   `sudo`, `secret`, `vault.*`), answered with a `result` on the same id and
 *   only on the connection that delivered them.
 *
 * Neither survives a reconnect as-is: a `session.resume` snapshot re-issues the
 * still-open ones (`prompts[]`, `open_requests[]`), so live cards are dropped on
 * hydrate/reconnect and re-injected from there.
 */

import { atom } from 'nanostores';
import { showToast } from '../components/ui/Toast';
import { hermesDb } from '../lib/db/database';
import type { PendingDecisionRow } from '../lib/db/schema';
import { tenantGuard } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import {
  gatewaySocketPool,
  isSupportedServerRequest,
  type GatewayServerRequest,
} from '../lib/network/gateway-socket-pool';
import {
  isJsonObject,
  readNumber,
  readString,
  type ClarifyQuestionDto,
  type JsonObject,
  type PendingConnectionDto,
  type PendingConnectionTargetDto,
  type PendingDecisionDto,
} from '../lib/protocol/dtos';
import { $activeServer, registerTenantLifecycle } from './servers-store';

export const $pendingDecisions = atom<PendingDecisionDto[]>([]);
export const $pendingConnections = atom<PendingConnectionDto[]>([]);

/** What the user picked on an approval card. Older spellings are accepted. */
export type ApprovalChoiceInput =
  | 'once'
  | 'session'
  | 'always'
  | 'deny'
  | 'allow_once'
  | 'allow_always';

export type ApprovalWireChoice = 'once' | 'session' | 'always' | 'deny';

/** Maps any accepted spelling onto the wire enum (`ApprovalChoice`). */
export function normalizeApprovalChoice(choice: string): ApprovalWireChoice {
  switch (choice.trim().toLowerCase()) {
    case 'once':
    case 'allow':
    case 'approve':
    case 'allow_once':
    case 'yes':
      return 'once';
    case 'session':
    case 'allow_session':
    case 'for_session':
      return 'session';
    case 'always':
    case 'allow_always':
    case 'always_allow':
    case 'permanent':
      return 'always';
    default:
      return 'deny';
  }
}

const CANONICAL_PREFIX = 'canonical:';
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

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

function clearExpiryTimers(): void {
  for (const timer of expiryTimers.values()) clearTimeout(timer);
  expiryTimers.clear();
}

function resetDecisionsStore(): void {
  clearExpiryTimers();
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

async function removeDecisionsFromDb(requestIds: readonly string[]): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx || requestIds.length === 0) return;
  for (const id of requestIds) {
    const timer = expiryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      expiryTimers.delete(id);
    }
  }
  await tenantGuard.withTenantWrite(ctx, 'pendingDecisions', async () => {
    await hermesDb.pendingDecisions.bulkDelete(
      requestIds.map((id) => [server.id, id] as [string, string]),
    );
  });
  await loadPendingDecisions();
}

/**
 * Retires cards the server settled, cancelled or withdrew. Each raw id is
 * matched as-is, as a canonical prompt (`canonical:<id>`) and as a relayed
 * prompt (`relay-prompt-<id>`).
 */
export async function retireDecisions(rawIds: readonly string[]): Promise<void> {
  const wanted = new Set<string>();
  for (const id of rawIds) {
    if (!id) continue;
    wanted.add(id);
    wanted.add(`${CANONICAL_PREFIX}${id}`);
    wanted.add(`relay-prompt-${id}`);
  }
  const present = $pendingDecisions
    .get()
    .map((d) => d.request_id)
    .filter((id) => wanted.has(id));
  await removeDecisionsFromDb(present);
}

/**
 * Drops live cards that can no longer be answered. With no argument (hydrate)
 * that is every card. After a reconnect it is the reconnected profile's
 * canonical prompts plus any request card whose connection is gone.
 * `session.resume` re-issues the ones that are still open.
 */
export async function dropUnanswerableDecisions(
  reconnected?: { readonly profile: string | undefined },
  createdBefore = Number.POSITIVE_INFINITY,
): Promise<void> {
  const server = $activeServer.get();
  if (!server || server.isDemo) return;
  const stale = $pendingDecisions
    .get()
    .filter((d) => {
      if (!reconnected) return (d.created_at ?? 0) < createdBefore;
      if (d.transport === 'request') return socketForRequestCard(d) === null;
      return d.profile === reconnected.profile;
    })
    .map((d) => d.request_id);
  await removeDecisionsFromDb(stale);
}

function scheduleExpiry(requestId: string, timeoutSeconds: number | undefined): void {
  if (!timeoutSeconds || timeoutSeconds <= 0) return;
  const existing = expiryTimers.get(requestId);
  if (existing) clearTimeout(existing);
  expiryTimers.set(
    requestId,
    setTimeout(() => {
      expiryTimers.delete(requestId);
      void removeDecisionsFromDb([requestId]);
    }, timeoutSeconds * 1000),
  );
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string');
  return out.length > 0 ? out : undefined;
}

function readQuestions(value: unknown): ClarifyQuestionDto[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ClarifyQuestionDto[] = [];
  for (const item of value) {
    if (!isJsonObject(item)) continue;
    const question = readString(item['question']);
    if (!question) continue;
    out.push({
      qid: readString(item['qid']),
      question,
      choices: readStringArray(item['choices']) ?? [],
      multi_select: item['multi_select'] === true,
    });
  }
  return out.length > 0 ? out : undefined;
}

type DecisionKind = PendingDecisionRow['kind'];

interface IncomingPrompt {
  readonly requestId: string;
  readonly transport: 'canonical' | 'request';
  readonly kind: DecisionKind;
  readonly method: string;
  readonly profileName: string;
  /** Conversation key the card is shown under. */
  readonly conversationKey?: string;
  /** Runtime session id the answer must name. */
  readonly runtimeSessionId?: string;
  readonly rpcId?: string | number;
  readonly connectionSerial?: number;
  readonly params: JsonObject;
}

async function storePrompt(prompt: IncomingPrompt): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || server.isDemo || !ctx) return;

  const p = prompt.params;
  const isClarify = prompt.kind === 'clarify';
  const questions = readQuestions(p['questions']);
  const question = readString(p['question']) ?? readString(p['prompt']);
  const command = readString(p['command']) ?? readString(p['path']) ?? readString(p['host']);
  const description =
    readString(p['description']) ?? readString(p['summary']) ?? readString(p['risk']);

  const title =
    readString(p['title']) ??
    readString(p['label']) ??
    readString(p['tool_name']) ??
    readString(p['tool']) ??
    (isClarify
      ? 'Clarification needed'
      : prompt.kind === 'sudo'
        ? 'Sudo password required'
        : prompt.kind === 'secret'
          ? (readString(p['env_var']) ?? 'Secret required')
          : 'Approval requested');
  const summary = isClarify
    ? (questions?.[0]?.question ?? question)
    : (description ?? (prompt.kind === 'approval' ? undefined : question));
  const timeoutSeconds = readNumber(p['timeout_s']);

  const dto: PendingDecisionDto = {
    request_id: prompt.requestId,
    rpc_id: prompt.rpcId,
    prompt_id: readString(p['prompt_id']) ?? readString(p['request_id']),
    session_id: prompt.conversationKey,
    runtime_session_id: prompt.runtimeSessionId,
    transport: prompt.transport,
    connection_serial: prompt.connectionSerial,
    profile: prompt.profileName,
    execution_generation: readNumber(p['execution_generation']),
    kind: prompt.kind,
    method: prompt.method,
    title,
    summary,
    description,
    command,
    tool_name: readString(p['tool_name']) ?? readString(p['tool']),
    path: readString(p['path']),
    access: readString(p['access']),
    host: readString(p['host']),
    label: readString(p['label']),
    risk: readString(p['risk']),
    approval_kind: isClarify ? undefined : readString(p['kind']),
    timeout_s: timeoutSeconds,
    choices: readStringArray(p['choices']) ?? readStringArray(p['options']),
    questions,
    question,
    prompt: readString(p['prompt']),
    multi_select: p['multi_select'] === true,
    answers: isJsonObject(p['answers']) ? p['answers'] : undefined,
    created_at: Date.now(),
  };

  const row: PendingDecisionRow = {
    serverId: server.id,
    requestId: prompt.requestId,
    rpcId: prompt.rpcId,
    profileName: prompt.profileName,
    sessionId: prompt.conversationKey,
    kind: prompt.kind,
    method: prompt.method,
    title,
    summary,
    payloadJson: JSON.stringify(dto),
    createdAt: dto.created_at ?? Date.now(),
  };
  await tenantGuard.putRow(ctx, 'pendingDecisions', row);
  scheduleExpiry(prompt.requestId, timeoutSeconds);
  await loadPendingDecisions();
}

/**
 * Presents an `approval.request` / `clarify.request` event (or the same prompt
 * re-issued by a `session.resume` snapshot's `prompts[]`).
 */
export async function ingestCanonicalPrompt(input: {
  readonly kind: 'approval' | 'clarify';
  readonly profileName: string;
  readonly conversationKey: string;
  readonly runtimeSessionId: string;
  readonly executionGeneration?: number;
  readonly payload: JsonObject;
}): Promise<void> {
  const p = input.payload;
  const questions = Array.isArray(p['questions']) ? p['questions'] : [];
  const firstQuestion = isJsonObject(questions[0]) ? questions[0] : undefined;
  const promptId =
    readString(p['prompt_id']) ??
    readString(p['request_id']) ??
    (firstQuestion ? readString(firstQuestion['qid']) : undefined);
  if (!promptId) return;
  const generation = readNumber(p['execution_generation']) ?? input.executionGeneration;
  await storePrompt({
    requestId: `${CANONICAL_PREFIX}${promptId}`,
    transport: 'canonical',
    kind: input.kind,
    method: input.kind === 'clarify' ? 'clarify.respond' : 'approval.respond',
    profileName: input.profileName,
    conversationKey: input.conversationKey,
    runtimeSessionId: readString(p['session_id']) ?? input.runtimeSessionId,
    params: {
      ...p,
      prompt_id: promptId,
      ...(generation !== undefined ? { execution_generation: generation } : {}),
    },
  });
}

function kindForServerRequest(method: string): DecisionKind {
  if (method === 'clarify') return 'clarify';
  if (method === 'sudo') return 'sudo';
  if (method === 'approval') return 'approval';
  return 'secret';
}

/**
 * Presents a server->client request frame, or one re-issued by a resume
 * snapshot's `open_requests[]`. A method this client cannot present is
 * declined at once (`-32601`), which the gateway treats as a decline and
 * settles immediately instead of waiting out the prompt's deadline.
 */
export async function ingestServerRequest(
  req: GatewayServerRequest,
  resolveConversation?: (runtimeSessionId: string) => string | undefined,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || server.isDemo || !ctx) return;

  if (!isSupportedServerRequest(req.method)) {
    gatewaySocketPool
      .getSocket(req.profile)
      ?.declineServerRequest(req.id, 'Not supported by this client');
    return;
  }

  const runtimeSessionId = readString(req.params['session_id']);
  const profileName = readString(req.params['profile']) ?? req.profile ?? 'default';
  await storePrompt({
    requestId: String(req.id),
    transport: 'request',
    kind: kindForServerRequest(req.method),
    method: req.method,
    profileName,
    conversationKey:
      (runtimeSessionId ? resolveConversation?.(runtimeSessionId) : undefined) ?? runtimeSessionId,
    runtimeSessionId,
    rpcId: req.id,
    connectionSerial: req.connectionSerial,
    params: req.params,
  });
}

function reportResponseFailure(err: unknown): void {
  showToast({
    title: 'Could not send your answer',
    description: err instanceof Error ? err.message : 'Request failed.',
    variant: 'danger',
  });
}

/**
 * Resolves the socket a `request`-transport card must be answered on, or null
 * when that connection is gone (the request id died with it).
 */
function socketForRequestCard(decision: PendingDecisionDto) {
  const socket = gatewaySocketPool.getSocket(decision.profile);
  if (!socket || socket.getStatus() !== 'connected') return null;
  if (
    decision.connection_serial !== undefined &&
    decision.connection_serial !== socket.getConnectionSerial()
  ) {
    return null;
  }
  return socket;
}

function reportExpired(): void {
  showToast({
    title: 'That request expired',
    description: 'The connection it arrived on was replaced. It will reappear if still open.',
    variant: 'warning',
  });
}

export async function respondToDecision(
  decision: PendingDecisionDto,
  choice: ApprovalChoiceInput,
  reason?: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  // Older call sites spelled "allow for this chat" as allow_once + reason "session".
  const wireChoice: ApprovalWireChoice =
    reason === 'session' && normalizeApprovalChoice(choice) === 'once'
      ? 'session'
      : normalizeApprovalChoice(choice);

  if (server.isDemo) {
    await demoTransport.resolvePendingDecision(
      ctx,
      decision.request_id,
      wireChoice === 'deny' ? 'deny' : wireChoice === 'always' ? 'allow_always' : 'allow_once',
      wireChoice === 'deny' ? reason : undefined,
    );
    await loadPendingDecisions();
    return;
  }

  try {
    if (decision.transport === 'canonical') {
      const sessionId = decision.runtime_session_id ?? decision.session_id;
      if (!sessionId || !decision.prompt_id) {
        await removeDecisionsFromDb([decision.request_id]);
        return;
      }
      const socket = await gatewaySocketPool.ensureSocket(server, decision.profile);
      await socket.call('approval.respond', {
        session_id: sessionId,
        execution_generation: decision.execution_generation ?? 1,
        prompt_id: decision.prompt_id,
        choice: wireChoice,
      });
    } else {
      const socket = socketForRequestCard(decision);
      if (!socket) {
        reportExpired();
      } else {
        const deniedReason = wireChoice === 'deny' ? reason?.trim().slice(0, 500) : undefined;
        socket.respondToServerRequest(
          decision.rpc_id ?? decision.request_id,
          'approval',
          deniedReason ? { choice: wireChoice, reason: deniedReason } : { choice: wireChoice },
        );
      }
    }
  } catch (err) {
    reportResponseFailure(err);
    throw err;
  }
  await removeDecisionsFromDb([decision.request_id]);
}

/** A clarify answer on the wire is always a string; multi-select is a JSON array string. */
function encodeClarifyAnswer(value: unknown): string | null {
  if (Array.isArray(value)) {
    const picked = value.filter((item): item is string => typeof item === 'string' && item !== '');
    return picked.length > 0 ? JSON.stringify(picked) : null;
  }
  if (typeof value === 'string') return value.trim() ? value : null;
  return null;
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
    try {
      const encoded: Record<string, string | null> = {};
      for (const [qid, value] of Object.entries(answers)) {
        encoded[qid] = encodeClarifyAnswer(value);
      }
      const anyAnswer = Object.values(encoded).some((v) => v !== null);

      if (decision.transport === 'canonical') {
        const sessionId = decision.runtime_session_id ?? decision.session_id;
        if (sessionId && decision.prompt_id) {
          const socket = await gatewaySocketPool.ensureSocket(server, decision.profile);
          // One question per canonical prompt; an empty answer skips it.
          const first = Object.values(encoded).find((v) => v !== null) ?? '';
          await socket.call('clarify.respond', {
            session_id: sessionId,
            execution_generation: decision.execution_generation ?? 1,
            prompt_id: decision.prompt_id,
            answer: cancelled ? '' : first,
          });
        }
      } else {
        const socket = socketForRequestCard(decision);
        if (!socket) {
          reportExpired();
        } else if (cancelled || !anyAnswer) {
          socket.respondToServerRequest(decision.rpc_id ?? decision.request_id, 'clarify', {
            outcome: 'cancelled',
          });
        } else {
          // Every question the form showed is answered (null = skipped).
          const all: JsonObject = {};
          const questions = decision.questions ?? [];
          questions.forEach((q, idx) => {
            const qid = q.qid ?? `q${idx}`;
            all[qid] = encoded[qid] ?? null;
          });
          if (questions.length === 0) {
            const only = Object.values(encoded)[0] ?? null;
            all[String(decision.rpc_id ?? decision.request_id)] = only;
          }
          socket.respondToServerRequest(decision.rpc_id ?? decision.request_id, 'clarify', {
            answers: all,
            outcome: 'submitted',
          });
        }
      }
    } catch (err) {
      reportResponseFailure(err);
      throw err;
    }
  }
  await removeDecisionsFromDb([decision.request_id]);
}

export async function respondToSecret(
  decision: PendingDecisionDto,
  value: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (!server.isDemo) {
    const socket = socketForRequestCard(decision);
    if (!socket) {
      reportExpired();
    } else {
      // sudo, secret, vault.unlock_prompt and vault.code all answer `ValueResult`.
      const method = decision.method && isSupportedServerRequest(decision.method)
        ? decision.method
        : 'secret';
      socket.respondToServerRequest(decision.rpc_id ?? decision.request_id, method, { value });
    }
  }
  await removeDecisionsFromDb([decision.request_id]);
}

// --- Account connection requests (`connection.request` / `connection.update`) ---

function readConnectionTargets(value: unknown): PendingConnectionTargetDto[] {
  if (!Array.isArray(value)) return [];
  const out: PendingConnectionTargetDto[] = [];
  for (const item of value) {
    if (!isJsonObject(item)) continue;
    const name = readString(item['name']);
    if (!name) continue;
    const connectUrl = readString(item['connect_url']);
    const requiredEnv = Array.isArray(item['required_env']) ? item['required_env'] : [];
    out.push({
      name,
      display: readString(item['display']),
      description: readString(item['description']),
      action: readString(item['action']) ?? 'connect',
      state: readString(item['state']) ?? 'pending',
      detail: readString(item['detail']) ?? readString(item['hint']),
      connect_url: connectUrl && /^https?:\/\//i.test(connectUrl) ? connectUrl : undefined,
      needs_credentials: requiredEnv.length > 0,
    });
  }
  return out;
}

/**
 * Applies a `connection.request` / `connection.update` frame (or a resume
 * snapshot's `pending_connection`). `payload === null` clears the session's card.
 */
export function applyConnectionFrame(
  conversationKey: string,
  runtimeSessionId: string,
  profileName: string,
  payload: JsonObject | null,
): void {
  const current = $pendingConnections.get();
  if (payload === null) {
    $pendingConnections.set(current.filter((c) => c.session_id !== conversationKey));
    return;
  }
  const opId = readString(payload['op_id']);
  if (!opId) return;
  const seq = readNumber(payload['seq']) ?? 0;
  const previous = current.find((c) => c.op_id === opId);
  if (previous && seq < previous.seq) return;

  const rest = current.filter((c) => c.op_id !== opId && c.session_id !== conversationKey);
  if (payload['settled'] === true) {
    $pendingConnections.set(rest);
    return;
  }
  const targets = readConnectionTargets(payload['targets']);
  $pendingConnections.set([
    ...rest,
    {
      session_id: conversationKey,
      runtime_session_id: runtimeSessionId,
      profile: profileName,
      op_id: opId,
      seq,
      deadline_at: readNumber(payload['deadline_at']) ?? 0,
      settled: false,
      // An update without targets keeps the ones already shown.
      targets: targets.length > 0 ? targets : (previous?.targets ?? []),
    },
  ]);
}

/**
 * Answers a connection card: `continue` once the user finished connecting in
 * the browser, or `skip` to decline every still-pending target.
 */
export async function respondToConnection(
  connection: PendingConnectionDto,
  outcome: 'continue' | 'skip',
): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;

  if (!server.isDemo) {
    try {
      const socket = await gatewaySocketPool.ensureSocket(server, connection.profile);
      await socket.call('connection.respond', {
        op_id: connection.op_id,
        owner: {
          type: 'session',
          session_id: connection.runtime_session_id ?? connection.session_id,
        },
        result:
          outcome === 'continue'
            ? { settled_by: 'continue' }
            : { targets: connection.targets.map((t) => ({ name: t.name, status: 'skipped' })) },
      });
    } catch (err) {
      reportResponseFailure(err);
      throw err;
    }
  }
  $pendingConnections.set($pendingConnections.get().filter((c) => c.op_id !== connection.op_id));
}

// Requests whose session is unknown to the chat store still need a card (or a
// decline); the chat store registers the resolver that maps runtime ids.
let conversationResolver: ((runtimeSessionId: string) => string | undefined) | undefined;

export function setDecisionConversationResolver(
  resolver: (runtimeSessionId: string) => string | undefined,
): void {
  conversationResolver = resolver;
}

gatewaySocketPool.onServerRequest((req) => {
  void ingestServerRequest(req, conversationResolver);
});

gatewaySocketPool.onReconnect((profile) => {
  // Request ids and subscriptions died with the old connection.
  void dropUnanswerableDecisions({ profile });
});

registerTenantLifecycle({
  hydrate: async () => {
    // Cards persisted by an earlier page load cannot be answered any more;
    // ones that arrive while this runs are live and must stay.
    const hydrateStartedAt = Date.now();
    await loadPendingDecisions();
    await dropUnanswerableDecisions(undefined, hydrateStartedAt);
  },
  reset: resetDecisionsStore,
});
