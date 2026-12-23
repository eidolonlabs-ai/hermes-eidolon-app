/**
 * Conversations, messages, streaming buffers, queued prompts, drafts,
 * archive + Undo banner, and unified Recent feed store.
 */

import { atom, computed } from 'nanostores';
import { showToast } from '../components/ui/Toast';
import { hermesDb } from '../lib/db/database';
import type { ConversationRow, DraftRow, MessageRow } from '../lib/db/schema';
import { tenantGuard } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import {
  gatewaySocketPool,
  isGatewayRpcError,
  type GatewayInboundEvent,
  type GatewayProfileSocket,
} from '../lib/network/gateway-socket-pool';
import { hermesRestClient, type ServerConnectionTarget } from '../lib/network/rest-client';
import {
  extractWireTextContent,
  isJsonObject,
  readNumber,
  readString,
  resolveSessionKey,
  resolveSessionTitle,
  resolveSessionUpdatedAtMs,
  type JsonObject,
  type JsonValue,
  type QueuedPrompt,
  type SessionMessageDto,
  type SessionSearchHitDto,
  type SessionSummaryDto,
} from '../lib/protocol/dtos';
import {
  applyConnectionFrame,
  loadPendingDecisions,
  ingestCanonicalPrompt,
  ingestServerRequest,
  retireDecisions,
  setDecisionConversationResolver,
} from './decisions-store';
import { $activeServer, registerTenantLifecycle } from './servers-store';
import { $companions, registerSessionSettingsBridge } from './companions-store';

export interface UndoArchiveBanner {
  readonly serverId: string;
  readonly profileName: string;
  readonly sessionKey: string;
  readonly title: string;
  readonly archivedAt: number;
}

export interface StagedAttachment {
  /** Gateway-visible path returned by the upload route. */
  readonly path: string;
  readonly mime?: string;
  readonly name?: string;
  /**
   * `media` (image/audio/video) rides in `prompt.submit.attachments`; `file`
   * is referenced through the `file.attach` RPC before the prompt is sent.
   */
  readonly kind?: 'media' | 'file';
}

/** How long a submit may take to be admitted (a busy gateway can hold it). */
const SUBMIT_TIMEOUT_MS = 30 * 60 * 1000;

export function conversationMapKey(profileName: string, sessionKey: string): string {
  return `${profileName}::${sessionKey}`;
}

export const $conversations = atom<ConversationRow[]>([]);
export const $archivedConversations = atom<ConversationRow[]>([]);
export const $activeConversationKey = atom<{
  readonly profileName: string;
  readonly sessionKey: string;
} | null>(null);
export const $messagesByConversation = atom<Readonly<Record<string, MessageRow[]>>>({});
export const $streamingTextByConversation = atom<Readonly<Record<string, string>>>({});
export const $streamingPhaseByConversation = atom<Readonly<Record<string, string>>>({});
export const $queuedPromptsByConversation = atom<Readonly<Record<string, QueuedPrompt[]>>>({});
export const $queueHeldByConversation = atom<Readonly<Record<string, boolean>>>({});
export const $draftsByConversation = atom<Readonly<Record<string, string>>>({});
export const $undoArchiveBanner = atom<UndoArchiveBanner | null>(null);

/**
 * Unified Recent feed (`RecentChatsModel.merge`):
 * Pinned conversations first (newest first), then unpinned chronological
 * across Main threads, Side chats, and Group Rooms.
 */
export const $recentFeed = computed($conversations, (conversations): ConversationRow[] =>
  conversations
    .filter((c) => !c.archived)
    .toSorted((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    }),
);

const storedToRuntimeSession = new Map<string, string>();
const runtimeToConversation = new Map<
  string,
  { readonly profileName: string; readonly sessionKey: string }
>();

/**
 * Per-conversation fences. `serial` is the socket connection the session is
 * attached on: subscriptions die with a connection, so a different serial
 * means `session.resume` must run again before any session-scoped call.
 */
const attachedSerialByConversation = new Map<string, number>();
const generationByConversation = new Map<string, number>();
const revisionByConversation = new Map<string, number>();
/** `submission_id` of an unconfirmed send, reused if the same text is retried. */
const unconfirmedSubmissions = new Map<string, { readonly text: string; readonly id: string }>();

function recordSessionMapping(profileName: string, sessionKey: string, runtimeId: string): void {
  const mapKey = conversationMapKey(profileName, sessionKey);
  storedToRuntimeSession.set(mapKey, runtimeId);
  runtimeToConversation.set(runtimeId, { profileName, sessionKey });
  runtimeToConversation.set(sessionKey, { profileName, sessionKey });
}

function noteGeneration(mapKey: string, generation: number | undefined): void {
  if (generation === undefined) return;
  const known = generationByConversation.get(mapKey);
  if (known === undefined || generation > known) generationByConversation.set(mapKey, generation);
}

function setStreamingPhase(mapKey: string, phase: string | null): void {
  const next = { ...$streamingPhaseByConversation.get() };
  if (phase === null) delete next[mapKey];
  else next[mapKey] = phase;
  $streamingPhaseByConversation.set(next);
}

function setStreamingText(mapKey: string, text: string | null): void {
  const next = { ...$streamingTextByConversation.get() };
  if (text === null) delete next[mapKey];
  else next[mapKey] = text;
  $streamingTextByConversation.set(next);
}

function resetSessionsStore(): void {
  storedToRuntimeSession.clear();
  runtimeToConversation.clear();
  attachedSerialByConversation.clear();
  generationByConversation.clear();
  revisionByConversation.clear();
  unconfirmedSubmissions.clear();
  $conversations.set([]);
  $archivedConversations.set([]);
  $activeConversationKey.set(null);
  $messagesByConversation.set({});
  $streamingTextByConversation.set({});
  $streamingPhaseByConversation.set({});
  $queuedPromptsByConversation.set({});
  $queueHeldByConversation.set({});
  $draftsByConversation.set({});
  $undoArchiveBanner.set(null);
}

async function refreshConversationsFromDb(): Promise<ConversationRow[]> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return [];
  const all = await tenantGuard.listRows<'conversations', ConversationRow>(ctx, 'conversations');
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  $conversations.set(all.filter((c) => !c.archived));
  $archivedConversations.set(
    all.filter((c) => c.archived).toSorted((a, b) => b.updatedAt - a.updatedAt),
  );
  return all;
}

async function refreshDraftsFromDb(): Promise<void> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return;
  const rows = await tenantGuard.listRows<'drafts', DraftRow>(ctx, 'drafts');
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[conversationMapKey(row.profileName, row.conversationKey)] = row.text;
  }
  $draftsByConversation.set(map);
}

async function loadMessagesForConversation(
  profileName: string,
  sessionKey: string,
): Promise<MessageRow[]> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx) return [];
  const rows = await hermesDb.messages
    .where('[serverId+profileName+conversationKey]')
    .equals([ctx.serverId, profileName, sessionKey])
    .toArray();
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  const sorted = rows.toSorted((a, b) => a.createdAt - b.createdAt);
  const key = conversationMapKey(profileName, sessionKey);
  $messagesByConversation.set({
    ...$messagesByConversation.get(),
    [key]: sorted,
  });
  return sorted;
}

/**
 * Chats across every companion, archived included. Prefers the cross-profile
 * aggregate and falls back to one `/api/sessions` call per profile on hosts
 * that do not serve it.
 */
async function fetchRemoteSessions(server: ServerConnectionTarget): Promise<SessionSummaryDto[]> {
  const aggregate = await hermesRestClient.listAllProfileSessions(server, {
    archived: 'include',
    limit: 200,
  });
  if (aggregate) return aggregate;

  const profiles = $companions.get().map((c) => c.profileName);
  const targets: (string | undefined)[] = profiles.length > 0 ? profiles : [undefined];
  const pages = await Promise.all(
    targets.map(async (profile) => {
      const rows = await hermesRestClient
        .listSessions(server, profile, { archived: 'include', limit: 100 })
        .catch(() => [] as SessionSummaryDto[]);
      return rows.map((row) => (row.profile || !profile ? row : { ...row, profile }));
    }),
  );
  return pages.flat();
}

export async function loadConversations(): Promise<ConversationRow[]> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return [];

  await refreshConversationsFromDb();
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  await refreshDraftsFromDb();
  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];

  if (server.isDemo) {
    return $conversations.get();
  }

  try {
    const remote = await fetchRemoteSessions(server);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    const rows: ConversationRow[] = [];
    for (const s of remote) {
      const key = resolveSessionKey(s);
      if (!key) continue;
      rows.push({
        serverId: server.id,
        profileName: s.profile || 'default',
        sessionKey: key,
        title: resolveSessionTitle(s),
        preview: s.preview,
        source: s.source,
        isRoom: false,
        pinned: s.pinned === true,
        archived: s.archived === true,
        running: s.running === true || s.is_active === true,
        unread: false,
        lineageRootId: s._lineage_root_id,
        revision: s.revision,
        executionGeneration: s.execution_generation,
        updatedAt: resolveSessionUpdatedAtMs(s),
      });
    }

    if (rows.length > 0) {
      await tenantGuard.bulkPutRows(ctx, 'conversations', rows);
      if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
      await refreshConversationsFromDb();
    }
  } catch {
    // Keep cached conversations when offline
  }

  if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
  return $conversations.get();
}

export async function openCompanionMainChat(profileName: string): Promise<string | null> {
  const companions = $companions.get();
  const companion = companions.find((c) => c.profileName === profileName);
  const conversations = $conversations.get();

  const main =
    (companion?.canonicalSessionId
      ? conversations.find(
          (c) => c.profileName === profileName && c.sessionKey === companion.canonicalSessionId,
        )
      : undefined) ??
    conversations.find(
      (c) => !c.isRoom && c.profileName === profileName && c.title.toLowerCase() === 'bot chat',
    ) ??
    conversations.find((c) => !c.isRoom && c.profileName === profileName);

  if (main) {
    await openConversation(profileName, main.sessionKey);
    return main.sessionKey;
  }
  return createSideChat(profileName, 'Bot Chat');
}

function parseTimestampMs(raw: string | number | undefined, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) {
      return asNum < 10_000_000_000 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

async function syncRemoteMessages(
  server: ServerConnectionTarget,
  profileName: string,
  sessionKey: string,
): Promise<void> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx || ctx.serverId !== server.id) return;
  try {
    const fetched: SessionMessageDto[] = await hermesRestClient.getSessionMessages(
      server,
      sessionKey,
      profileName,
      150,
    );
    const remote = fetched.filter(
      (m) => m.hidden !== true && m.display_kind !== 'hidden' && m.row_kind !== 'compaction',
    );
    if (remote.length === 0) return;
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;

    const baseNow = Date.now() - remote.length * 1000;
    const rows: MessageRow[] = remote.map((m, idx) => {
      const role: MessageRow['role'] =
        m.role === 'user' || m.role === 'assistant' || m.role === 'tool' || m.role === 'system'
          ? m.role
          : 'assistant';
      const content = extractWireTextContent(m.content) ?? '';
      // REST transcript rows carry `timestamp`; `created_at` is the older spelling.
      const createdAt = parseTimestampMs(m.timestamp ?? m.created_at, baseNow + idx * 1000);
      const serverRowId = m.id ?? m.row_id;
      return {
        serverId: server.id,
        profileName,
        conversationKey: sessionKey,
        rowId:
          serverRowId !== undefined && serverRowId !== ''
            ? String(serverRowId)
            : `srv-${idx}-${createdAt}`,
        role,
        content,
        reasoning: m.reasoning,
        toolName: m.tool_name ?? (role === 'tool' ? m.name : undefined),
        createdAt,
      };
    });

    await tenantGuard.withTenantWrite(ctx, 'messages', async () => {
      // Clear stale local optimistic placeholders before storing server-canonical transcript
      const existing = await hermesDb.messages
        .where('[serverId+profileName+conversationKey]')
        .equals([server.id, profileName, sessionKey])
        .toArray();
      const localKeys = existing
        .filter(
          (r) =>
            r.rowId.startsWith('local-') ||
            r.rowId.startsWith('stream-') ||
            r.rowId.startsWith('srv-'),
        )
        .map((r) => [r.serverId, r.profileName, r.conversationKey, r.rowId] as [string, string, string, string]);
      if (localKeys.length > 0) {
        await hermesDb.messages.bulkDelete(localKeys);
      }
      await hermesDb.messages.bulkPut(rows);
    });
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    await loadMessagesForConversation(profileName, sessionKey);
  } catch {
    // Keep local cached messages when offline or endpoint unavailable
  }
}

function readQueuedPrompts(value: unknown): QueuedPrompt[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: QueuedPrompt[] = [];
  for (const item of value) {
    if (!isJsonObject(item)) continue;
    const admissionId = readString(item['admission_id']);
    if (!admissionId) continue;
    const status = readString(item['status']) ?? 'queued';
    if (status !== 'queued' || item['display_kind'] === 'hidden') continue;
    out.push({
      admission_id: admissionId,
      status,
      text: readString(item['text']) ?? '',
      input_id: readString(item['input_id']) ?? readString(item['submission_id']) ?? admissionId,
      automation: item['automation'] === true,
    });
  }
  return out;
}

/** True when `pending[]` still holds a turn that is running or about to. */
function hasActiveAdmission(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((item) => isJsonObject(item) && readString(item['status']) === 'started')
  );
}

/**
 * Applies the queue / run state carried by a resume snapshot or a
 * `session.info` event. The server's `pending[]` is authoritative: it is the
 * only source of real `admission_id`s.
 */
function applyQueueState(mapKey: string, state: JsonObject): void {
  const queued = readQueuedPrompts(state['pending']);
  if (queued) {
    $queuedPromptsByConversation.set({
      ...$queuedPromptsByConversation.get(),
      [mapKey]: queued,
    });
  }
  if (typeof state['queue_held'] === 'boolean') {
    $queueHeldByConversation.set({
      ...$queueHeldByConversation.get(),
      [mapKey]: state['queue_held'],
    });
  }
  noteGeneration(mapKey, readNumber(state['execution_generation']));

  if (state['running'] === true) {
    if (!$streamingPhaseByConversation.get()[mapKey]) setStreamingPhase(mapKey, 'Thinking...');
  } else if (state['running'] === false && !hasActiveAdmission(state['pending'])) {
    const held = $queueHeldByConversation.get()[mapKey] === true;
    const waiting = (queued ?? []).length > 0 && !held;
    if (!waiting && !$streamingTextByConversation.get()[mapKey]) setStreamingPhase(mapKey, null);
  }
}

/** Re-issues the prompts a resume snapshot says are still open. */
async function applySnapshotPrompts(
  profileName: string,
  sessionKey: string,
  runtimeId: string,
  snapshot: JsonObject,
  socket: GatewayProfileSocket,
): Promise<void> {
  const prompts = Array.isArray(snapshot['prompts']) ? snapshot['prompts'] : [];
  for (const item of prompts) {
    if (!isJsonObject(item)) continue;
    await ingestCanonicalPrompt({
      kind: readString(item['kind']) === 'clarify' ? 'clarify' : 'approval',
      profileName,
      conversationKey: sessionKey,
      runtimeSessionId: runtimeId,
      payload: item,
    });
  }
  const openRequests = Array.isArray(snapshot['open_requests']) ? snapshot['open_requests'] : [];
  for (const item of openRequests) {
    if (!isJsonObject(item)) continue;
    const id = item['id'];
    const method = readString(item['method']);
    if ((typeof id !== 'string' && typeof id !== 'number') || !method) continue;
    await ingestServerRequest(
      {
        profile: socket.profile,
        id,
        method,
        params: isJsonObject(item['params'])
          ? { session_id: runtimeId, ...item['params'] }
          : { session_id: runtimeId },
        connectionSerial: socket.getConnectionSerial(),
      },
      () => sessionKey,
    );
  }
  if ('pending_connection' in snapshot) {
    const pending = snapshot['pending_connection'];
    applyConnectionFrame(sessionKey, runtimeId, profileName, isJsonObject(pending) ? pending : null);
  }
}

/**
 * Attaches the conversation on the profile's current socket connection and
 * answers its runtime session id. Cached while the connection lives; a
 * reconnect (or `force`) runs `session.resume` again, because subscriptions,
 * and with them events and the right to submit, are per connection.
 */
async function ensureRuntimeSession(
  server: ServerConnectionTarget,
  profileName: string,
  sessionKey: string,
  options: { readonly force?: boolean } = {},
): Promise<string> {
  const mapKey = conversationMapKey(profileName, sessionKey);
  const socket = await gatewaySocketPool.ensureSocket(server, profileName);
  const serial = socket.getConnectionSerial();
  const cachedRuntime = storedToRuntimeSession.get(mapKey);
  if (cachedRuntime && !options.force && attachedSerialByConversation.get(mapKey) === serial) {
    return cachedRuntime;
  }

  try {
    const resumed = await socket.call('session.resume', {
      session_id: sessionKey,
      profile: profileName,
      source: 'gui',
      omit_messages: true,
    });
    const snapshot = isJsonObject(resumed) ? resumed : {};
    const runtimeId = readString(snapshot['session_id']) ?? sessionKey;
    recordSessionMapping(profileName, sessionKey, runtimeId);
    attachedSerialByConversation.set(mapKey, serial);
    const generation = readNumber(snapshot['execution_generation']);
    if (generation !== undefined) generationByConversation.set(mapKey, generation);
    const revision = readNumber(snapshot['revision']);
    if (revision !== undefined) revisionByConversation.set(mapKey, revision);
    applyQueueState(mapKey, snapshot);
    await applySnapshotPrompts(profileName, sessionKey, runtimeId, snapshot, socket);
    return runtimeId;
  } catch (err) {
    // A transport failure must surface; an RPC refusal (older gateway, or a
    // chat that only exists locally) falls back to addressing the stored key.
    if (!isGatewayRpcError(err)) throw err;
    recordSessionMapping(profileName, sessionKey, sessionKey);
    attachedSerialByConversation.set(mapKey, serial);
    return sessionKey;
  }
}

/**
 * Runs a session-scoped call against the attached runtime session. If the
 * gateway answers that the session is not attached on this connection, it
 * re-attaches and retries once.
 */
async function withAttachedSession<T>(
  server: ServerConnectionTarget,
  profileName: string,
  sessionKey: string,
  run: (runtimeId: string, socket: GatewayProfileSocket) => Promise<T>,
): Promise<T> {
  const runtimeId = await ensureRuntimeSession(server, profileName, sessionKey);
  const socket = await gatewaySocketPool.ensureSocket(server, profileName);
  try {
    return await run(runtimeId, socket);
  } catch (err) {
    if (!isGatewayRpcError(err) || !err.needsResume) throw err;
    const fresh = await ensureRuntimeSession(server, profileName, sessionKey, { force: true });
    return run(fresh, await gatewaySocketPool.ensureSocket(server, profileName));
  }
}

/**
 * Calls a generation-fenced turn control. On `stale_generation` it adopts the
 * generation the gateway reports (or re-attaches to learn it) and retries once.
 * Gateways without the session authority take the same call without a fence.
 */
async function callTurnControl(
  server: ServerConnectionTarget,
  profileName: string,
  sessionKey: string,
  method: string,
  extra: JsonObject = {},
): Promise<JsonValue> {
  const mapKey = conversationMapKey(profileName, sessionKey);
  return withAttachedSession(server, profileName, sessionKey, async (runtimeId, socket) => {
    if (!socket.supportsSessionAuthority()) {
      return socket.call(method, { session_id: runtimeId, ...extra });
    }
    const send = (generation: number): Promise<JsonValue> =>
      socket.call(method, { session_id: runtimeId, execution_generation: generation, ...extra });
    try {
      return await send(generationByConversation.get(mapKey) ?? 1);
    } catch (err) {
      if (!isGatewayRpcError(err) || err.reason !== 'stale_generation') throw err;
      const reported = readNumber(err.data['execution_generation']);
      if (reported !== undefined) {
        generationByConversation.set(mapKey, reported);
      } else {
        await ensureRuntimeSession(server, profileName, sessionKey, { force: true });
      }
      return send(generationByConversation.get(mapKey) ?? 1);
    }
  });
}

/**
 * `session.mutate` with the revision/generation fences. A fence refusal adopts
 * the values the gateway reports (or re-attaches) and retries.
 */
async function runSessionMutation(
  server: ServerConnectionTarget,
  profileName: string,
  sessionKey: string,
  operation: string,
  payload: JsonObject,
): Promise<JsonObject> {
  const mapKey = conversationMapKey(profileName, sessionKey);
  const requestId = crypto.randomUUID();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const runtimeId = await ensureRuntimeSession(server, profileName, sessionKey, {
      force: attempt > 0 && !isFenceRefusalWithData(lastError),
    });
    const socket = await gatewaySocketPool.ensureSocket(server, profileName);
    try {
      const raw = await socket.call('session.mutate', {
        session_id: runtimeId,
        request_id: requestId,
        expected_revision: revisionByConversation.get(mapKey) ?? 0,
        expected_generation: generationByConversation.get(mapKey) ?? 0,
        operation,
        payload,
      });
      const result = isJsonObject(raw) ? raw : {};
      const revision = readNumber(result['revision']);
      if (revision !== undefined) revisionByConversation.set(mapKey, revision);
      noteGeneration(mapKey, readNumber(result['execution_generation']));
      return result;
    } catch (err) {
      lastError = err;
      if (!isGatewayRpcError(err)) throw err;
      const fence = err.reason === 'revision_conflict' || err.reason === 'stale_generation';
      if (!fence && !err.needsResume) throw err;
      const revision = readNumber(err.data['revision']);
      if (revision !== undefined) revisionByConversation.set(mapKey, revision);
      const generation = readNumber(err.data['execution_generation']);
      if (generation !== undefined) generationByConversation.set(mapKey, generation);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Session update failed.');
}

function isFenceRefusalWithData(err: unknown): boolean {
  return (
    isGatewayRpcError(err) &&
    (readNumber(err.data['revision']) !== undefined ||
      readNumber(err.data['execution_generation']) !== undefined)
  );
}

/** Applies a session-scoped setting (`model`, `reasoning`) to an open chat. */
export async function mutateConversationSetting(
  profileName: string,
  sessionKey: string,
  operation: 'model' | 'reasoning',
  payload: JsonObject,
): Promise<JsonObject> {
  const server = $activeServer.get();
  if (!server || server.isDemo) return {};
  return runSessionMutation(server, profileName, sessionKey, operation, payload);
}

/** Whether the profile's gateway serves canonical `session.mutate`. */
export function profileSupportsSessionAuthority(profileName: string): boolean {
  return gatewaySocketPool.getSocket(profileName)?.supportsSessionAuthority() === true;
}

/** Runtime session id of an attached conversation, when it has one. */
export function getRuntimeSessionId(profileName: string, sessionKey: string): string | undefined {
  return storedToRuntimeSession.get(conversationMapKey(profileName, sessionKey));
}

export async function openConversation(profileName: string, sessionKey: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  $activeConversationKey.set({ profileName, sessionKey });
  await loadMessagesForConversation(profileName, sessionKey);

  // Clear unread indicator
  const existing = await hermesDb.conversations.get([server.id, profileName, sessionKey]);
  if (existing?.unread) {
    await tenantGuard.putRow(ctx, 'conversations', { ...existing, unread: false });
    await refreshConversationsFromDb();
  }

  if (!server.isDemo) {
    void syncRemoteMessages(server, profileName, sessionKey);
    try {
      await ensureRuntimeSession(server, profileName, sessionKey);
    } catch {
      // Offline / reconnect handled by socket pool
    }
  }
}

const MAIN_THREAD_TITLE = 'Bot Chat';

export async function createSideChat(profileName: string, title = 'New Chat'): Promise<string> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) throw new Error('No active server');

  let sessionKey = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  if (!server.isDemo) {
    const socket = await gatewaySocketPool.ensureSocket(server, profileName);
    const authority = socket.supportsSessionAuthority();
    const params: JsonObject = { profile: profileName, source: 'gui' };
    if (authority) params['request_id'] = crypto.randomUUID();
    // A titled create is "resume that title, or create it": right for the one
    // main thread, wrong for side chats (a second "New Chat" would land in the
    // first), so only the main thread names itself.
    if (title === MAIN_THREAD_TITLE) {
      params['title'] = MAIN_THREAD_TITLE;
      if (authority) {
        params['hidden'] = true;
        params['follow_profile_config'] = true;
      }
    }
    const created = await socket.call('session.create', params);
    if (isJsonObject(created)) {
      const runtimeId = readString(created['session_id']);
      const storedId =
        readString(created['stored_session_id']) ?? readString(created['session_key']) ?? runtimeId;
      if (storedId) {
        sessionKey = storedId;
        const mapKey = conversationMapKey(profileName, sessionKey);
        recordSessionMapping(profileName, sessionKey, runtimeId ?? storedId);
        attachedSerialByConversation.set(mapKey, socket.getConnectionSerial());
        const generation = readNumber(created['execution_generation']);
        if (generation !== undefined) generationByConversation.set(mapKey, generation);
        const revision = readNumber(created['revision']);
        if (revision !== undefined) revisionByConversation.set(mapKey, revision);
      }
    }
  }

  const row: ConversationRow = {
    serverId: server.id,
    profileName,
    sessionKey,
    title,
    source: 'gui',
    isRoom: false,
    pinned: false,
    archived: false,
    running: false,
    unread: false,
    updatedAt: Date.now(),
  };
  await tenantGuard.putRow(ctx, 'conversations', row);
  await refreshConversationsFromDb();
  await openConversation(profileName, sessionKey);
  return sessionKey;
}

async function appendCommandOutput(
  profileName: string,
  sessionKey: string,
  commandText: string,
  output: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;
  // Render gateway slash command output as Markdown under the command that produced it
  const markdown = `\`${commandText}\`\n\n${output.trimEnd()}`;
  await tenantGuard.putRow(ctx, 'messages', {
    serverId: server.id,
    profileName,
    conversationKey: sessionKey,
    rowId: `slash-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    role: 'assistant',
    content: markdown,
    createdAt: Date.now(),
  });
  await loadMessagesForConversation(profileName, sessionKey);
}

/**
 * Runs `/command` on the gateway. The answer is a directive (`type`): plain
 * output is printed, `alias` re-runs its target, `send`/`skill` submit their
 * message as a normal prompt, and `prefill` puts text back in the composer.
 */
async function executeSlashCommand(
  server: ServerConnectionTarget,
  profileName: string,
  sessionKey: string,
  commandText: string,
  isDemo: boolean,
  depth = 0,
): Promise<void> {
  const normalized = commandText.trim();
  const [rawName = '', ...argParts] = normalized.slice(1).split(/\s+/);
  const cmdName = rawName.toLowerCase();
  const cmdArg = argParts.join(' ').trim();

  if (isDemo) {
    let output: string;
    if (cmdName === 'help') {
      output =
        '**Available Demo Commands**\n- `/help` — Show available commands\n- `/status` — Show current companion & workspace status\n- `/model` — Show active companion model\n- `/clear` — Clear local messages in this thread';
    } else if (cmdName === 'status') {
      output = `**Workspace:** Demo Mode (\`${server.id}\`)\n**Companion:** \`${profileName}\`\n**Session:** \`${sessionKey}\``;
    } else if (cmdName === 'model') {
      const comp = $companions.get().find((c) => c.profileName === profileName);
      output = `**Active Model:** \`${comp?.model ?? 'anthropic/claude-sonnet-4'}\``;
    } else {
      output = `Ran \`${normalized}\` in offline Demo Mode.`;
    }
    await appendCommandOutput(profileName, sessionKey, normalized, output);
    return;
  }

  const raw = await withAttachedSession(
    server,
    profileName,
    sessionKey,
    async (runtimeId, socket): Promise<JsonValue> => {
      try {
        return await socket.call('slash.exec', {
          session_id: runtimeId,
          // The gateway takes the command without its leading slash.
          command: cmdArg ? `${rawName} ${cmdArg}` : rawName,
          profile: profileName,
        });
      } catch (err) {
        if (!isGatewayRpcError(err)) throw err;
        // These refusals are the final answer; anything else may be a skill
        // or plugin command only `command.dispatch` knows.
        if (
          err.needsResume ||
          err.reason === 'unsupported_command' ||
          err.reason === 'command_unavailable'
        ) {
          throw err;
        }
        return socket.call('command.dispatch', {
          session_id: runtimeId,
          name: cmdName,
          ...(cmdArg ? { arg: cmdArg } : {}),
          profile: profileName,
        });
      }
    },
  );

  if (typeof raw === 'string') {
    await appendCommandOutput(profileName, sessionKey, normalized, raw || 'Done.');
    return;
  }
  const result = isJsonObject(raw) ? raw : {};
  const type = readString(result['type']);
  const message = readString(result['message']);
  const notice = readString(result['notice']);

  if (type === 'alias') {
    const target = readString(result['target']);
    if (target && depth < 3) {
      const next = `/${target.replace(/^\//, '')}${cmdArg ? ` ${cmdArg}` : ''}`;
      await executeSlashCommand(server, profileName, sessionKey, next, false, depth + 1);
      return;
    }
  }
  if ((type === 'send' || type === 'skill') && message) {
    if (notice) showToast({ title: notice, variant: 'default' });
    await sendMessage(profileName, sessionKey, message, undefined, {
      displayText: readString(result['display']) ?? normalized,
      skipSlash: true,
    });
    return;
  }
  if (type === 'prefill' && message) {
    await saveDraft(profileName, sessionKey, message);
    if (notice) showToast({ title: notice, variant: 'default' });
    return;
  }

  const output =
    readString(result['output']) ??
    message ??
    readString(result['text']) ??
    readString(result['result']) ??
    'Done.';
  const warning = readString(result['warning']);
  await appendCommandOutput(
    profileName,
    sessionKey,
    normalized,
    warning ? `${output}\n\n> ${warning}` : output,
  );
}

async function drainNextDemoQueuedPrompt(profileName: string, sessionKey: string): Promise<void> {
  const mapKey = conversationMapKey(profileName, sessionKey);
  if ($queueHeldByConversation.get()[mapKey]) return;
  const queued = $queuedPromptsByConversation.get()[mapKey] ?? [];
  const next = queued[0];
  if (!next) return;

  $queuedPromptsByConversation.set({
    ...$queuedPromptsByConversation.get(),
    [mapKey]: queued.slice(1),
  });
  await sendMessage(profileName, sessionKey, next.text);
}

export async function sendMessage(
  profileName: string,
  sessionKey: string,
  text: string,
  attachments?: readonly StagedAttachment[],
  options: {
    /** Shown in the transcript instead of `text` (a slash command's expansion). */
    readonly displayText?: string;
    /** `text` is already a command's expansion: never re-run it as a command. */
    readonly skipSlash?: boolean;
  } = {},
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const trimmed = text.trim();
  if (!trimmed && (!attachments || attachments.length === 0)) return;

  const mapKey = conversationMapKey(profileName, sessionKey);
  await saveDraft(profileName, sessionKey, '');

  // Execute `/slash` commands via `slash.exec` / `command.dispatch` and render output as Markdown
  if (
    !options.skipSlash &&
    trimmed.startsWith('/') &&
    (!attachments || attachments.length === 0)
  ) {
    try {
      await executeSlashCommand(server, profileName, sessionKey, trimmed, server.isDemo);
    } catch (err) {
      showToast({
        title: 'Command failed',
        description: err instanceof Error ? err.message : 'Unable to run slash command.',
        variant: 'danger',
      });
    }
    return;
  }

  if (server.isDemo) {
    // Queue behind an already-running demo turn instead of overlapping streams
    if ($streamingPhaseByConversation.get()[mapKey]) {
      await queuePrompt(profileName, sessionKey, trimmed);
      return;
    }

    $streamingPhaseByConversation.set({
      ...$streamingPhaseByConversation.get(),
      [mapKey]: 'Thinking...',
    });

    try {
      await demoTransport.streamDirectMessage(ctx, profileName, sessionKey, trimmed, {
        onToolStart: (toolName, toolCtx) => {
          $streamingPhaseByConversation.set({
            ...$streamingPhaseByConversation.get(),
            [mapKey]: `${toolName}: ${toolCtx}`,
          });
        },
        onDelta: (_delta, accumulated) => {
          $streamingTextByConversation.set({
            ...$streamingTextByConversation.get(),
            [mapKey]: accumulated,
          });
        },
        onComplete: () => {
          const nextText = { ...$streamingTextByConversation.get() };
          delete nextText[mapKey];
          $streamingTextByConversation.set(nextText);

          const nextPhase = { ...$streamingPhaseByConversation.get() };
          delete nextPhase[mapKey];
          $streamingPhaseByConversation.set(nextPhase);
        },
      });
      await loadMessagesForConversation(profileName, sessionKey);
      await refreshConversationsFromDb();
      await loadPendingDecisions();
      void drainNextDemoQueuedPrompt(profileName, sessionKey);
    } catch (err) {
      const nextPhase = { ...$streamingPhaseByConversation.get() };
      delete nextPhase[mapKey];
      $streamingPhaseByConversation.set(nextPhase);
      throw err;
    }
    return;
  }

  // Live server submit
  const pending = unconfirmedSubmissions.get(mapKey);
  // Re-sending text whose first attempt may have been delivered reuses its
  // submission id, so the gateway deduplicates instead of running it twice.
  const submissionId = pending?.text === trimmed ? pending.id : crypto.randomUUID();
  const localRowId = `local-${submissionId}`;
  const userRow: MessageRow = {
    serverId: server.id,
    profileName,
    conversationKey: sessionKey,
    rowId: localRowId,
    role: 'user',
    content: options.displayText ?? trimmed,
    createdAt: Date.now(),
  };
  await tenantGuard.putRow(ctx, 'messages', userRow);
  await loadMessagesForConversation(profileName, sessionKey);

  setStreamingPhase(mapKey, 'Sending...');

  try {
    const result = await withAttachedSession(
      server,
      profileName,
      sessionKey,
      async (runtimeId, socket) => {
        const authority = socket.supportsSessionAuthority();
        let promptText = trimmed;
        const media: JsonObject[] = [];
        for (const item of attachments ?? []) {
          const isMedia = item.kind
            ? item.kind === 'media'
            : /^(image|audio|video)\//.test(item.mime ?? '');
          if (isMedia && authority && item.mime) {
            media.push({ path: item.path, mime: item.mime });
            continue;
          }
          // Documents (and media on gateways without explicit attachments)
          // are referenced in the prompt text through `file.attach`.
          const attached = await socket.call('file.attach', {
            session_id: runtimeId,
            profile: profileName,
            path: item.path,
            ...(item.name ? { name: item.name } : {}),
          });
          const ref = isJsonObject(attached)
            ? (readString(attached['ref_text']) ??
              (readString(attached['ref_path'])
                ? `@file:${readString(attached['ref_path'])}`
                : undefined))
            : undefined;
          if (ref) promptText = promptText ? `${promptText}\n${ref}` : ref;
        }
        if (!promptText) promptText = 'See attached file(s).';

        const params: JsonObject = {
          session_id: runtimeId,
          profile: profileName,
          text: promptText,
        };
        // `submission_id` and `attachments` exist only on the canonical submit.
        if (authority) {
          params['submission_id'] = submissionId;
          if (media.length > 0) params['attachments'] = media;
        }
        unconfirmedSubmissions.set(mapKey, { text: trimmed, id: submissionId });
        return socket.call('prompt.submit', params, SUBMIT_TIMEOUT_MS);
      },
    );
    unconfirmedSubmissions.delete(mapKey);
    if (isJsonObject(result)) {
      noteGeneration(mapKey, readNumber(result['execution_generation']));
    }
    // Once admitted, move indicator from Sending... to Thinking... if still on Sending...
    if ($streamingPhaseByConversation.get()[mapKey] === 'Sending...') {
      setStreamingPhase(mapKey, 'Thinking...');
    }
  } catch (err) {
    // A refusal means the prompt was not taken; a timeout or dropped socket
    // leaves it unconfirmed so an identical retry stays idempotent.
    if (isGatewayRpcError(err)) unconfirmedSubmissions.delete(mapKey);
    if ($streamingPhaseByConversation.get()[mapKey] === 'Sending...') {
      setStreamingPhase(mapKey, null);
    }
    await tenantGuard.withTenantWrite(ctx, 'messages', async () => {
      await hermesDb.messages.delete([server.id, profileName, sessionKey, localRowId]);
    });
    await loadMessagesForConversation(profileName, sessionKey);
    showToast({
      title: 'Could not send message',
      description: err instanceof Error ? err.message : 'Request failed.',
      variant: 'danger',
    });
    throw err;
  }
}

export async function stopActiveTurn(profileName: string, sessionKey: string): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;
  const mapKey = conversationMapKey(profileName, sessionKey);

  if (server.isDemo) {
    setStreamingPhase(mapKey, null);
    return;
  }

  try {
    await callTurnControl(server, profileName, sessionKey, 'session.interrupt');
    // The turn's own `message.complete` (status interrupted) seals the text.
    if (!$streamingTextByConversation.get()[mapKey]) setStreamingPhase(mapKey, null);
  } catch (err) {
    showToast({
      title: 'Could not stop the reply',
      description: err instanceof Error ? err.message : 'Request failed.',
      variant: 'danger',
    });
    throw err;
  }
}

/**
 * Steers or redirects the running turn. When the gateway reports nothing was
 * delivered (the turn just ended, or the fence is stale beyond repair) the
 * text is sent as an ordinary prompt instead of being dropped.
 */
async function correctActiveTurn(
  method: 'session.steer' | 'session.redirect',
  profileName: string,
  sessionKey: string,
  text: string,
): Promise<void> {
  const server = $activeServer.get();
  const trimmed = text.trim();
  if (!server || !trimmed) return;
  if (server.isDemo) {
    await sendMessage(profileName, sessionKey, trimmed);
    return;
  }
  let delivered = true;
  try {
    const result = await callTurnControl(server, profileName, sessionKey, method, {
      text: trimmed,
    });
    if (isJsonObject(result)) {
      noteGeneration(
        conversationMapKey(profileName, sessionKey),
        readNumber(result['execution_generation']),
      );
      delivered = !(readString(result['status']) === 'rejected' || result['delivered'] === false);
    }
  } catch (err) {
    if (!isGatewayRpcError(err) || err.reason !== 'stale_generation') throw err;
    delivered = false;
  }
  if (!delivered) await sendMessage(profileName, sessionKey, trimmed);
}

export async function steerActiveTurn(
  profileName: string,
  sessionKey: string,
  text: string,
): Promise<void> {
  await correctActiveTurn('session.steer', profileName, sessionKey, text);
}

export async function redirectActiveTurn(
  profileName: string,
  sessionKey: string,
  text: string,
): Promise<void> {
  await correctActiveTurn('session.redirect', profileName, sessionKey, text);
}

function replaceQueuedLocally(
  mapKey: string,
  update: (current: QueuedPrompt[]) => QueuedPrompt[],
): void {
  $queuedPromptsByConversation.set({
    ...$queuedPromptsByConversation.get(),
    [mapKey]: update($queuedPromptsByConversation.get()[mapKey] ?? []),
  });
}

export async function queuePrompt(
  profileName: string,
  sessionKey: string,
  text: string,
): Promise<void> {
  const server = $activeServer.get();
  const trimmed = text.trim();
  if (!server || !trimmed) return;
  const mapKey = conversationMapKey(profileName, sessionKey);

  if (server.isDemo) {
    const localId = `adm-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    replaceQueuedLocally(mapKey, (current) => [
      ...current,
      { admission_id: localId, status: 'queued', text: trimmed, input_id: localId },
    ]);
    return;
  }

  const submissionId = crypto.randomUUID();
  try {
    const result = await withAttachedSession(
      server,
      profileName,
      sessionKey,
      async (runtimeId, socket) => {
        const params: JsonObject = {
          session_id: runtimeId,
          profile: profileName,
          text: trimmed,
          queued: true,
        };
        if (socket.supportsSessionAuthority()) params['submission_id'] = submissionId;
        return socket.call('prompt.submit', params, SUBMIT_TIMEOUT_MS);
      },
    );
    // Only the gateway issues admission ids; the queue controls need the real one.
    const admissionId = isJsonObject(result) ? readString(result['admission_id']) : undefined;
    const status = isJsonObject(result) ? readString(result['status']) : undefined;
    if (admissionId && status !== 'started') {
      replaceQueuedLocally(mapKey, (current) =>
        current.some((item) => item.admission_id === admissionId)
          ? current
          : [
              ...current,
              { admission_id: admissionId, status: 'queued', text: trimmed, input_id: submissionId },
            ],
      );
    }
  } catch (err) {
    showToast({
      title: 'Could not queue message',
      description: err instanceof Error ? err.message : 'Request failed.',
      variant: 'danger',
    });
    throw err;
  }
}

export async function editQueuedPrompt(
  profileName: string,
  sessionKey: string,
  prompt: QueuedPrompt,
  newText: string,
): Promise<void> {
  const server = $activeServer.get();
  const trimmed = newText.trim();
  if (!server || !trimmed) return;
  const mapKey = conversationMapKey(profileName, sessionKey);

  let admissionId = prompt.admission_id;
  if (!server.isDemo) {
    admissionId = await withAttachedSession(server, profileName, sessionKey, (runtimeId) =>
      gatewaySocketPool.replaceQueuedPrompt(
        server,
        profileName,
        runtimeId,
        prompt.admission_id,
        trimmed,
      ),
    );
  }

  replaceQueuedLocally(mapKey, (current) =>
    current.map((item) =>
      item.admission_id === prompt.admission_id
        ? { ...item, admission_id: admissionId, text: trimmed }
        : item,
    ),
  );
}

export async function steerQueuedPrompt(
  profileName: string,
  sessionKey: string,
  prompt: QueuedPrompt,
): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;
  const mapKey = conversationMapKey(profileName, sessionKey);

  if (server.isDemo) {
    replaceQueuedLocally(mapKey, (current) =>
      current.filter((item) => item.admission_id !== prompt.admission_id),
    );
    setStreamingPhase(mapKey, null);
    await sendMessage(profileName, sessionKey, prompt.text);
    return;
  }

  await withAttachedSession(server, profileName, sessionKey, (runtimeId) =>
    gatewaySocketPool.steerQueuedPrompt(server, profileName, runtimeId, prompt.admission_id),
  );
  replaceQueuedLocally(mapKey, (current) =>
    current.filter((item) => item.admission_id !== prompt.admission_id),
  );
}

export async function cancelQueuedPrompt(
  profileName: string,
  sessionKey: string,
  prompt: QueuedPrompt,
): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;
  const mapKey = conversationMapKey(profileName, sessionKey);

  if (!server.isDemo) {
    await withAttachedSession(server, profileName, sessionKey, (runtimeId) =>
      gatewaySocketPool.cancelQueuedPrompt(server, profileName, runtimeId, prompt.admission_id),
    );
  }

  replaceQueuedLocally(mapKey, (current) =>
    current.filter((item) => item.admission_id !== prompt.admission_id),
  );
}

export async function resumeQueue(profileName: string, sessionKey: string): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;
  const mapKey = conversationMapKey(profileName, sessionKey);
  $queueHeldByConversation.set({
    ...$queueHeldByConversation.get(),
    [mapKey]: false,
  });

  if (!server.isDemo) {
    await withAttachedSession(server, profileName, sessionKey, (runtimeId, socket) =>
      socket.call('prompt.resume_queue', { session_id: runtimeId, profile: profileName }),
    );
  } else if (!$streamingPhaseByConversation.get()[mapKey]) {
    void drainNextDemoQueuedPrompt(profileName, sessionKey);
  }
}

export async function pinConversation(
  profileName: string,
  sessionKey: string,
  pinned: boolean,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const existing = await hermesDb.conversations.get([server.id, profileName, sessionKey]);
  if (!existing) return;

  if (!server.isDemo && !existing.isRoom) {
    await hermesRestClient.patchSession(
      server,
      sessionKey,
      { pinned },
      profileName,
    );
  }

  await tenantGuard.putRow(ctx, 'conversations', { ...existing, pinned });
  await refreshConversationsFromDb();
}

export async function renameConversation(
  profileName: string,
  sessionKey: string,
  title: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx || !title.trim()) return;

  const existing = await hermesDb.conversations.get([server.id, profileName, sessionKey]);
  if (!existing) return;

  if (!server.isDemo && !existing.isRoom) {
    await hermesRestClient.patchSession(
      server,
      sessionKey,
      { title: title.trim() },
      profileName,
    );
  }

  await tenantGuard.putRow(ctx, 'conversations', { ...existing, title: title.trim() });
  await refreshConversationsFromDb();
}

export async function archiveConversation(
  profileName: string,
  sessionKey: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const existing = await hermesDb.conversations.get([server.id, profileName, sessionKey]);
  if (!existing) return;

  if (!server.isDemo && !existing.isRoom) {
    await hermesRestClient.patchSession(
      server,
      sessionKey,
      { archived: true },
      profileName,
    );
  }

  await tenantGuard.putRow(ctx, 'conversations', { ...existing, archived: true });
  $undoArchiveBanner.set({
    serverId: server.id,
    profileName,
    sessionKey,
    title: existing.title,
    archivedAt: Date.now(),
  });
  await refreshConversationsFromDb();
}

export async function undoArchive(): Promise<void> {
  const banner = $undoArchiveBanner.get();
  if (!banner) return;
  $undoArchiveBanner.set(null);
  await unarchiveConversation(banner.profileName, banner.sessionKey);
}

export async function unarchiveConversation(
  profileName: string,
  sessionKey: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const existing = await hermesDb.conversations.get([server.id, profileName, sessionKey]);
  if (!existing) return;

  if (!server.isDemo && !existing.isRoom) {
    await hermesRestClient.patchSession(
      server,
      sessionKey,
      { archived: false },
      profileName,
    );
  }

  await tenantGuard.putRow(ctx, 'conversations', { ...existing, archived: false });
  await refreshConversationsFromDb();
}

export async function deleteConversation(
  profileName: string,
  sessionKey: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const existing = await hermesDb.conversations.get([server.id, profileName, sessionKey]);
  if (!server.isDemo && !existing?.isRoom) {
    await hermesRestClient.deleteSession(server, sessionKey, { profile: profileName });
  }

  await tenantGuard.withTenantWrite(ctx, 'conversations', async () => {
    await hermesDb.conversations.delete([server.id, profileName, sessionKey]);
  });
  await refreshConversationsFromDb();
}

export async function saveDraft(
  profileName: string,
  sessionKey: string,
  text: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  const mapKey = conversationMapKey(profileName, sessionKey);
  $draftsByConversation.set({
    ...$draftsByConversation.get(),
    [mapKey]: text,
  });

  await tenantGuard.putRow(ctx, 'drafts', {
    serverId: server.id,
    profileName,
    conversationKey: sessionKey,
    text,
    updatedAt: Date.now(),
  });
}

/**
 * Regenerates the last reply. On a gateway with the session authority the
 * last user turn is rewound on the server first (`session.mutate` `rewind`),
 * so the retry replaces the old answer instead of stacking a duplicate turn.
 */
export async function regenerateLastReply(
  profileName: string,
  sessionKey: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  const mapKey = conversationMapKey(profileName, sessionKey);
  const messages = $messagesByConversation.get()[mapKey] ?? [];
  const lastUserIndex = messages.findLastIndex((m) => m.role === 'user');
  const lastUser = messages[lastUserIndex];
  if (!server || !ctx || !lastUser) return;

  const targetRowId = /^\d+$/.test(lastUser.rowId) ? Number(lastUser.rowId) : undefined;
  if (!server.isDemo && targetRowId !== undefined) {
    try {
      await ensureRuntimeSession(server, profileName, sessionKey);
      if (profileSupportsSessionAuthority(profileName)) {
        await runSessionMutation(server, profileName, sessionKey, 'rewind', {
          target_message_id: targetRowId,
        });
        const stale = messages
          .slice(lastUserIndex)
          .map((m) => [m.serverId, m.profileName, m.conversationKey, m.rowId] as [
            string,
            string,
            string,
            string,
          ]);
        await tenantGuard.withTenantWrite(ctx, 'messages', async () => {
          await hermesDb.messages.bulkDelete(stale);
        });
        await loadMessagesForConversation(profileName, sessionKey);
      }
    } catch (err) {
      showToast({
        title: 'Could not regenerate',
        description: err instanceof Error ? err.message : 'Request failed.',
        variant: 'danger',
      });
      return;
    }
  }
  await sendMessage(profileName, sessionKey, lastUser.content, undefined, { skipSlash: true });
}

export async function searchConversations(
  query: string,
  includeAutomated = false,
): Promise<SessionSearchHitDto[]> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  const trimmed = query.trim().toLowerCase();
  if (!server || !ctx || !trimmed) return [];

  if (!server.isDemo) {
    try {
      const hits = await hermesRestClient.searchSessions(server, query.trim());
      return includeAutomated
        ? hits
        : hits.filter((h) => h.source !== 'cron' && h.source !== 'automation');
    } catch {
      // Fall back to local IndexedDB search
    }
  }

  const allMessages = await tenantGuard.listRows<'messages', MessageRow>(ctx, 'messages');
  const conversations = $conversations.get();
  const convByKey = new Map(
    conversations.map((c) => [conversationMapKey(c.profileName, c.sessionKey), c]),
  );

  const hits: SessionSearchHitDto[] = [];
  for (const msg of allMessages) {
    if (!msg.content.toLowerCase().includes(trimmed)) continue;
    const conv = convByKey.get(conversationMapKey(msg.profileName, msg.conversationKey));
    if (!includeAutomated && (conv?.source === 'cron' || msg.conversationKey.startsWith('cron-'))) {
      continue;
    }
    hits.push({
      id: msg.conversationKey,
      session_id: msg.conversationKey,
      profile: msg.profileName,
      title: conv?.title ?? msg.conversationKey,
      snippet: msg.content.slice(0, 160),
      role: msg.role,
      source: conv?.source,
      last_active: msg.createdAt,
    });
  }
  return hits.slice(0, 40);
}

function resolveConversationForEvent(
  event: GatewayInboundEvent,
): { readonly profileName: string; readonly sessionKey: string } | null {
  const sid = event.sessionId ?? readString(event.payload['session_id']);
  if (sid) {
    const mapped = runtimeToConversation.get(sid);
    if (mapped) return mapped;
    const matched = $conversations.get().find((c) => c.sessionKey === sid);
    if (matched) return { profileName: matched.profileName, sessionKey: matched.sessionKey };
    return { profileName: event.profile ?? 'default', sessionKey: sid };
  }
  // Only older gateways omit the session id; they stream one chat per socket.
  const active = $activeConversationKey.get();
  if (active && (!event.profile || active.profileName === event.profile)) {
    return active;
  }
  return null;
}

function stringifyToolResult(payload: JsonObject): string {
  const direct =
    readString(payload['result_text']) ??
    (typeof payload['result'] === 'string' ? payload['result'] : undefined) ??
    readString(payload['output']) ??
    readString(payload['summary']) ??
    readString(payload['context']) ??
    readString(payload['content']);
  if (direct !== undefined) return direct;
  const result = payload['result'];
  if (result === null || result === undefined) return '';
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return '';
  }
}

async function appendAssistantRow(
  profileName: string,
  sessionKey: string,
  rowId: string,
  content: string,
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx || !content.trim()) return;
  await tenantGuard.putRow(ctx, 'messages', {
    serverId: server.id,
    profileName,
    conversationKey: sessionKey,
    rowId,
    role: 'assistant',
    content,
    createdAt: Date.now(),
  });
  await loadMessagesForConversation(profileName, sessionKey);
}

function streamRowId(kind: string): string {
  return `stream-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

let sessionsChangedTimer: ReturnType<typeof setTimeout> | null = null;

/** Events that are not about one open chat. Returns true when consumed. */
function handleGlobalEvent(event: GatewayInboundEvent): boolean {
  switch (event.name) {
    case 'gateway.ready':
      return true;
    case 'sessions.changed': {
      if (sessionsChangedTimer === null) {
        sessionsChangedTimer = setTimeout(() => {
          sessionsChangedTimer = null;
          void loadConversations();
        }, 400);
      }
      return true;
    }
    case 'notification.show':
    case 'notice': {
      const text = readString(event.payload['text']) ?? readString(event.payload['message']);
      if (text) showToast({ title: text, variant: 'default' });
      return true;
    }
    case 'request.cancel': {
      const id = event.payload['id'];
      if (typeof id === 'string' || typeof id === 'number') void retireDecisions([String(id)]);
      return true;
    }
    case 'approval.cancelled': {
      const ids = Array.isArray(event.payload['request_ids'])
        ? event.payload['request_ids'].filter((v): v is string => typeof v === 'string')
        : [];
      void retireDecisions(ids);
      return true;
    }
    case 'approval.settled':
    case 'clarify.settled': {
      const promptId = readString(event.payload['prompt_id']);
      if (promptId) void retireDecisions([promptId]);
      return true;
    }
    default:
      return false;
  }
}

export interface SlashCompletionItem {
  /** Text to insert (a command with its slash, or an argument). */
  readonly text: string;
  readonly display: string;
  readonly meta: string;
}

export interface SlashCompletions {
  readonly items: readonly SlashCompletionItem[];
  /** Offset in the queried text the inserted item replaces from. */
  readonly replaceFrom: number;
}

/**
 * Asks the gateway which slash commands (built-in, skill, plugin) match `text`.
 * Returns null when there is no live server to ask or the call fails.
 */
export async function fetchSlashCompletions(
  profileName: string,
  text: string,
): Promise<SlashCompletions | null> {
  const server = $activeServer.get();
  if (!server || server.isDemo) return null;
  if (!text.startsWith('/') || text.includes('\n')) return null;
  try {
    const socket = await gatewaySocketPool.ensureSocket(server, profileName);
    // `complete.slash` refuses any key but these.
    const raw = await socket.call('complete.slash', { text, profile: profileName });
    if (!isJsonObject(raw) || !Array.isArray(raw['items'])) return null;
    const items: SlashCompletionItem[] = [];
    for (const entry of raw['items']) {
      if (!isJsonObject(entry)) continue;
      const itemText = readString(entry['text']);
      if (!itemText) continue;
      items.push({
        text: itemText,
        display: readString(entry['display']) ?? itemText,
        meta: readString(entry['meta']) ?? '',
      });
    }
    return { items, replaceFrom: readNumber(raw['replace_from']) ?? 0 };
  } catch {
    return null;
  }
}

/** Ends the live turn for a chat and clears its streaming buffers. */
function endStream(mapKey: string): string {
  const accumulated = $streamingTextByConversation.get()[mapKey] ?? '';
  setStreamingText(mapKey, null);
  setStreamingPhase(mapKey, null);
  return accumulated;
}

async function handleGatewayEvent(event: GatewayInboundEvent): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || server.isDemo || !ctx) return;
  // Room traffic is the rooms store's.
  if (event.name.startsWith('groups.')) return;
  if (handleGlobalEvent(event)) return;

  const target = resolveConversationForEvent(event);
  if (!target) return;
  const { profileName, sessionKey } = target;
  const mapKey = conversationMapKey(profileName, sessionKey);
  const runtimeId = event.sessionId ?? storedToRuntimeSession.get(mapKey) ?? sessionKey;
  noteGeneration(mapKey, event.executionGeneration);

  switch (event.name) {
    case 'approval.request':
    case 'clarify.request': {
      await ingestCanonicalPrompt({
        kind: event.name === 'clarify.request' ? 'clarify' : 'approval',
        profileName,
        conversationKey: sessionKey,
        runtimeSessionId: runtimeId,
        executionGeneration: event.executionGeneration ?? generationByConversation.get(mapKey),
        payload: event.payload,
      });
      return;
    }

    case 'connection.request':
    case 'connection.update': {
      applyConnectionFrame(sessionKey, runtimeId, profileName, event.payload);
      return;
    }

    case 'session.info': {
      applyQueueState(mapKey, event.payload);
      return;
    }

    case 'session.updated': {
      const revision = readNumber(event.payload['revision']);
      if (revision !== undefined) revisionByConversation.set(mapKey, revision);
      const operation = readString(event.payload['operation']);
      // Another client rewrote the transcript: refetch it.
      if (operation && ['rewind', 'reset', 'compress', 'undo', 'import'].includes(operation)) {
        void syncRemoteMessages(server, profileName, sessionKey);
      }
      return;
    }

    case 'session.replay_gap': {
      // Events were lost: re-attach for a fresh snapshot and refetch the transcript.
      endStream(mapKey);
      void ensureRuntimeSession(server, profileName, sessionKey, { force: true }).catch(
        () => undefined,
      );
      void syncRemoteMessages(server, profileName, sessionKey);
      return;
    }

    case 'message.start': {
      setStreamingText(mapKey, '');
      setStreamingPhase(mapKey, 'Thinking...');
      return;
    }

    case 'thinking.delta':
    case 'reasoning.delta': {
      setStreamingPhase(mapKey, 'Thinking...');
      return;
    }

    case 'tool.generating': {
      const toolName = readString(event.payload['name']);
      setStreamingPhase(mapKey, toolName ? `Preparing ${toolName}...` : 'Preparing tool...');
      return;
    }

    case 'tool.start': {
      const toolName =
        readString(event.payload['name']) ??
        readString(event.payload['tool_name']) ??
        readString(event.payload['tool']);
      setStreamingPhase(mapKey, toolName ? `Using ${toolName}...` : 'Using tool...');
      const toolId = readString(event.payload['tool_id']);
      if (!toolId) return;
      // Show the call while it runs; `tool.complete` replaces this row with the result.
      const startedRow: MessageRow = {
        serverId: server.id,
        profileName,
        conversationKey: sessionKey,
        rowId: `stream-tool-${toolId}`,
        role: 'tool',
        content:
          readString(event.payload['preview']) ?? readString(event.payload['args_text']) ?? '',
        toolName: toolName ?? 'tool',
        context: readString(event.payload['context']) ?? 'Running…',
        createdAt: Date.now(),
      };
      await tenantGuard.putRow(ctx, 'messages', startedRow);
      await loadMessagesForConversation(profileName, sessionKey);
      return;
    }

    case 'tool.progress': {
      const toolName = readString(event.payload['name']) ?? 'tool';
      const message = readString(event.payload['message']);
      const percent = readNumber(event.payload['percent']);
      const detail = message ?? (percent !== undefined ? `${percent}%` : undefined);
      setStreamingPhase(mapKey, detail ? `${toolName}: ${detail}` : `Using ${toolName}...`);
      return;
    }

    case 'tool.complete': {
      const toolName =
        readString(event.payload['name']) ?? readString(event.payload['tool_name']) ?? 'tool';
      const toolId = readString(event.payload['tool_id']);
      const toolRow: MessageRow = {
        serverId: server.id,
        profileName,
        conversationKey: sessionKey,
        // Keyed by the tool call so a replayed event updates its row.
        rowId: toolId ? `stream-tool-${toolId}` : streamRowId('tool'),
        role: 'tool',
        content: stringifyToolResult(event.payload),
        toolName,
        createdAt: Date.now(),
      };
      await tenantGuard.putRow(ctx, 'messages', toolRow);
      await loadMessagesForConversation(profileName, sessionKey);
      return;
    }

    case 'message.delta': {
      const rawText = event.payload['delta'] ?? event.payload['text'];
      if (rawText === null) return;
      const chunk = typeof rawText === 'string' ? rawText : '';
      if (!chunk) return;
      const prev = $streamingTextByConversation.get()[mapKey] ?? '';
      setStreamingText(mapKey, prev + chunk);
      setStreamingPhase(mapKey, 'Writing...');
      return;
    }

    case 'message.interim': {
      const interimText =
        readString(event.payload['text']) ??
        readString(event.payload['content']) ??
        $streamingTextByConversation.get()[mapKey] ??
        '';
      await appendAssistantRow(profileName, sessionKey, streamRowId('interim'), interimText);
      setStreamingText(mapKey, null);
      return;
    }

    case 'message.complete': {
      const status = readString(event.payload['status']);
      const text = extractWireTextContent(event.payload['text'] ?? event.payload['content']);
      // A queued prompt that was dropped reports completion without a turn.
      if (!status && readString(event.payload['outcome']) === 'cancelled') return;
      if (!status && readString(event.payload['admission_id']) && !text?.trim()) return;

      const accumulated = endStream(mapKey);
      if (status === 'error') {
        const reason =
          text?.trim() ||
          readString(event.payload['error']) ||
          readString(event.payload['failure_reason']) ||
          'The turn failed.';
        // Keep what was streamed, then say why it stopped.
        await appendAssistantRow(profileName, sessionKey, streamRowId('partial'), accumulated);
        await appendAssistantRow(profileName, sessionKey, streamRowId('error'), `⚠️ ${reason}`);
      } else {
        await appendAssistantRow(
          profileName,
          sessionKey,
          streamRowId('asst'),
          text?.trim() ? text : accumulated,
        );
      }
      const warning = readString(event.payload['warning']);
      if (warning) showToast({ title: warning, variant: 'warning' });
      notifyTurnFinished(profileName, sessionKey);
      // The stored transcript is canonical (real row ids, tool rows, timestamps).
      void syncRemoteMessages(server, profileName, sessionKey);
      return;
    }

    // Older gateways end a failed or stopped turn with their own events.
    case 'turn.interrupted': {
      const accumulated = endStream(mapKey);
      await appendAssistantRow(profileName, sessionKey, streamRowId('asst'), accumulated);
      return;
    }

    case 'error': {
      const accumulated = endStream(mapKey);
      await appendAssistantRow(profileName, sessionKey, streamRowId('partial'), accumulated);
      const message =
        readString(event.payload['message']) ?? readString(event.payload['error']) ?? 'Turn failed.';
      await appendAssistantRow(profileName, sessionKey, streamRowId('error'), `⚠️ ${message}`);
      return;
    }

    case 'status.update': {
      // `StatusUpdatePayload` is `{ kind, text }`.
      const phase =
        readString(event.payload['text']) ??
        readString(event.payload['phase']) ??
        readString(event.payload['message']);
      if (phase && $streamingPhaseByConversation.get()[mapKey]) setStreamingPhase(mapKey, phase);
      return;
    }

    default:
      // Unknown event types are skipped: new ones land upstream all the time.
      return;
  }
}

type TurnFinishedListener = (profileName: string, sessionKey: string) => void;
const turnFinishedListeners = new Set<TurnFinishedListener>();

/** Fires when a companion finishes a reply on a live server. */
export function onTurnFinished(listener: TurnFinishedListener): () => void {
  turnFinishedListeners.add(listener);
  return () => {
    turnFinishedListeners.delete(listener);
  };
}

function notifyTurnFinished(profileName: string, sessionKey: string): void {
  for (const listener of turnFinishedListeners) listener(profileName, sessionKey);
}

gatewaySocketPool.onEvent((event) => {
  void handleGatewayEvent(event).catch(() => undefined);
});

// After a socket comes back, the open chat on that profile must attach again
// (subscriptions are per connection) and refetch what it missed meanwhile.
gatewaySocketPool.onReconnect((profile) => {
  const server = $activeServer.get();
  const active = $activeConversationKey.get();
  if (!server || server.isDemo) return;
  if (profile === undefined) {
    void loadConversations();
    return;
  }
  if (!active || active.profileName !== profile) return;
  void ensureRuntimeSession(server, active.profileName, active.sessionKey, { force: true })
    .then(() => syncRemoteMessages(server, active.profileName, active.sessionKey))
    .catch(() => undefined);
});

registerSessionSettingsBridge({
  resolveConversation: (profile) => {
    const active = $activeConversationKey.get();
    if (active && active.profileName === profile) return active.sessionKey;
    return $companions.get().find((c) => c.profileName === profile)?.canonicalSessionId;
  },
  supportsSessionAuthority: profileSupportsSessionAuthority,
  mutate: mutateConversationSetting,
  runtimeSessionId: getRuntimeSessionId,
});

setDecisionConversationResolver((runtimeSessionId) =>
  runtimeToConversation.get(runtimeSessionId)?.sessionKey,
);

registerTenantLifecycle({
  hydrate: async () => {
    await loadConversations();
  },
  reset: resetSessionsStore,
});
