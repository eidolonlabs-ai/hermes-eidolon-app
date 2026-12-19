/**
 * Multi-agent Group Rooms store (`groups.*`):
 * create, open, send, rename, revision-fenced member edit, disband, continue,
 * stop, and room pending-action resolution.
 */

import { atom } from 'nanostores';
import { showToast } from '../components/ui/Toast';
import { hermesDb } from '../lib/db/database';
import type { ConversationRow, MessageRow } from '../lib/db/schema';
import { tenantGuard } from '../lib/db/tenant-guard';
import { demoTransport } from '../lib/demo/demo-transport';
import { gatewaySocketPool } from '../lib/network/gateway-socket-pool';
import {
  isJsonObject,
  readNumber,
  readString,
  type JsonObject,
  type JsonValue,
  type RoomDriverStatusDto,
  type RoomDto,
  type RoomEventDto,
  type RoomMemberDto,
} from '../lib/protocol/dtos';
import { $activeServer, registerTenantLifecycle } from './servers-store';
import { loadConversations } from './sessions-store';

export const $rooms = atom<RoomDto[]>([]);
export const $activeRoomId = atom<string | null>(null);
export const $roomEventsById = atom<Readonly<Record<string, RoomEventDto[]>>>({});
export const $roomStateById = atom<Readonly<Record<string, RoomDriverStatusDto>>>({});

let roomPollTimer: ReturnType<typeof setTimeout> | null = null;
let roomSyncInFlight = false;

function stopRoomPolling(): void {
  if (roomPollTimer !== null) {
    clearTimeout(roomPollTimer);
    roomPollTimer = null;
  }
}

function resetRoomsStore(): void {
  stopRoomPolling();
  $rooms.set([]);
  $activeRoomId.set(null);
  optimisticRoomEventIds.clear();
  $roomEventsById.set({});
  $roomStateById.set({});
}

function conversationToRoomDto(row: ConversationRow): RoomDto {
  let members: RoomMemberDto[] = [];
  if (row.roomMembersJson) {
    try {
      members = JSON.parse(row.roomMembersJson) as RoomMemberDto[];
    } catch {
      members = [];
    }
  }
  return {
    room_id: row.roomId ?? row.sessionKey,
    name: row.title,
    profile: row.profileName,
    members,
    updated_at: row.updatedAt,
    revision: row.roomRevision ?? 1,
  };
}

function messageRowToRoomEvent(row: MessageRow, seq: number): RoomEventDto {
  return {
    room_id: row.conversationKey,
    seq,
    event_id: row.rowId,
    kind: row.role === 'user' ? 'user_message' : 'member_message',
    actor: {
      kind: row.role === 'user' ? 'user' : 'member',
      id: row.actorProfile ?? row.profileName,
      profile: row.actorProfile ?? row.profileName,
      display_name: row.actorDisplayName ?? (row.role === 'user' ? 'You' : row.profileName),
    },
    payload: { text: row.content },
    created_at: row.createdAt,
  };
}

function normalizeRoomTimestampMs(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return raw < 10_000_000_000 ? raw * 1000 : raw;
}

async function syncRoomsIntoConversations(
  serverId: string,
  rooms: readonly RoomDto[],
): Promise<void> {
  const ctx = tenantGuard.getCurrentContext();
  if (!ctx || ctx.serverId !== serverId) return;

  const activeRooms = rooms.filter((r) => !r.disbanded_at && Boolean(r.room_id));
  const activeIds = new Set(activeRooms.map((r) => r.room_id));
  const now = Date.now();

  await tenantGuard.withTenantWrite(ctx, 'conversations', async () => {
    const existing = await hermesDb.conversations.where('serverId').equals(serverId).toArray();
    const staleRoomKeys = existing
      .filter((c) => c.isRoom && !activeIds.has(c.roomId ?? c.sessionKey))
      .map((c) => [c.serverId, c.profileName, c.sessionKey] as [string, string, string]);
    if (staleRoomKeys.length > 0) {
      await hermesDb.conversations.bulkDelete(staleRoomKeys);
    }

    const existingById = new Map(
      existing.filter((c) => c.isRoom).map((c) => [c.roomId ?? c.sessionKey, c]),
    );
    const rows: ConversationRow[] = activeRooms.map((r) => {
      const prev = existingById.get(r.room_id);
      const members = r.members ?? [];
      const memberNames = members
        .map((m) => m.display_name || m.profile)
        .filter((s) => Boolean(s))
        .join(', ');
      return {
        serverId,
        profileName: r.profile ?? prev?.profileName ?? members[0]?.profile ?? 'default',
        sessionKey: r.room_id,
        title: r.name || prev?.title || 'Group Chat',
        preview: memberNames || prev?.preview,
        source: 'group',
        isRoom: true,
        roomId: r.room_id,
        roomMembersJson: JSON.stringify(members),
        roomRevision: r.revision ?? prev?.roomRevision ?? 1,
        pinned: prev?.pinned ?? false,
        archived: false,
        running: prev?.running ?? false,
        unread: prev?.unread ?? false,
        updatedAt: normalizeRoomTimestampMs(r.updated_at, prev?.updatedAt ?? now),
      };
    });

    if (rows.length > 0) {
      await hermesDb.conversations.bulkPut(rows);
    }
  });
  await loadConversations();
}

export async function loadRooms(): Promise<RoomDto[]> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return [];

  if (server.isDemo) {
    const convs = await tenantGuard.listRows<'conversations', ConversationRow>(ctx, 'conversations');
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    const rooms = convs
      .filter((c) => c.isRoom && !c.archived)
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .map(conversationToRoomDto);
    $rooms.set(rooms);
    return rooms;
  }

  try {
    const remoteRooms = await gatewaySocketPool.listRooms(server);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    const activeRooms = remoteRooms.filter((r) => !r.disbanded_at);
    $rooms.set(activeRooms);
    await syncRoomsIntoConversations(server.id, activeRooms);
    return activeRooms;
  } catch {
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    const convs = await tenantGuard.listRows<'conversations', ConversationRow>(ctx, 'conversations');
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return [];
    const fallback = convs.filter((c) => c.isRoom).map(conversationToRoomDto);
    $rooms.set(fallback);
    return fallback;
  }
}

/** Event ids shown before the server has logged them (their `seq` is a placeholder). */
const optimisticRoomEventIds = new Set<string>();

const ROOM_LOG_PAGE_SIZE = 200;
/** Pages pulled per sync; a longer backlog continues on the next poll. */
const ROOM_LOG_MAX_PAGES_PER_SYNC = 25;

/**
 * Pulls the room log forward from the last event already held, page by page,
 * instead of refetching it from the start (which only ever returned the first
 * page of a long room).
 */
export async function pullRoomLog(
  socket: { call(method: string, params: JsonObject): Promise<JsonValue> },
  ownerProfile: string,
  roomId: string,
  stillCurrent: () => boolean,
): Promise<void> {
  for (let page = 0; page < ROOM_LOG_MAX_PAGES_PER_SYNC; page += 1) {
    const all = $roomEventsById.get()[roomId] ?? [];
    const held = all.filter((e) => !optimisticRoomEventIds.has(e.event_id));
    const pending = all.filter((e) => optimisticRoomEventIds.has(e.event_id));
    const sinceSeq = held.reduce((max, e) => (e.seq > max ? e.seq : max), 0);
    const raw = await socket.call('groups.log', {
      profile: ownerProfile,
      room_id: roomId,
      since_seq: sinceSeq,
      limit: ROOM_LOG_PAGE_SIZE,
    });
    if (!stillCurrent() || !isJsonObject(raw) || !Array.isArray(raw['events'])) return;

    const incoming = (raw['events'] as unknown as RoomEventDto[]).filter(
      (e) => typeof e?.seq === 'number',
    );
    const latestSeq = readNumber(raw['latest_seq']);
    // The log restarted below what is held (room reset): start over.
    if (latestSeq !== undefined && latestSeq < sinceSeq) {
      $roomEventsById.set({ ...$roomEventsById.get(), [roomId]: [] });
      continue;
    }
    const fresh = incoming.filter((e) => e.seq > sinceSeq);
    if (fresh.length > 0) {
      const bySeq = new Map<number, RoomEventDto>();
      for (const e of held) bySeq.set(e.seq, e);
      for (const e of fresh) {
        bySeq.set(e.seq, e);
        optimisticRoomEventIds.delete(e.event_id);
      }
      const confirmed = [...bySeq.values()].toSorted((a, b) => a.seq - b.seq);
      const tailSeq = confirmed[confirmed.length - 1]?.seq ?? 0;
      // Messages still waiting for the server stay at the end.
      const stillPending = pending
        .filter((e) => optimisticRoomEventIds.has(e.event_id))
        .map((e, idx) => ({ ...e, seq: tailSeq + idx + 1 }));
      $roomEventsById.set({
        ...$roomEventsById.get(),
        [roomId]: [...confirmed, ...stillPending],
      });
    }
    if (raw['has_more'] !== true || fresh.length === 0) return;
  }
}

async function syncLiveRoom(roomId: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || server.isDemo || !ctx || roomSyncInFlight) return;
  roomSyncInFlight = true;
  try {
    const room = $rooms.get().find((r) => r.room_id === roomId);
    const ownerProfile = room?.profile ?? 'default';
    const socket = await gatewaySocketPool.ensureSocket(server, ownerProfile);
    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;
    const [, stateRaw] = await Promise.all([
      pullRoomLog(socket, ownerProfile, roomId, () =>
        tenantGuard.getCurrentContext()?.generation === ctx.generation,
      ),
      socket.call('groups.state', { profile: ownerProfile, room_id: roomId }),
    ]);

    if (tenantGuard.getCurrentContext()?.generation !== ctx.generation) return;

    if (isJsonObject(stateRaw)) {
      const driverStatus = isJsonObject(stateRaw['driver_status'])
        ? (stateRaw['driver_status'] as unknown as RoomDriverStatusDto)
        : undefined;
      if (driverStatus) {
        $roomStateById.set({
          ...$roomStateById.get(),
          [roomId]: driverStatus,
        });
      }
      if (isJsonObject(stateRaw['room'])) {
        const updatedRoom = stateRaw['room'] as unknown as RoomDto;
        if (updatedRoom.room_id) {
          $rooms.set(
            $rooms.get().map((r) => (r.room_id === updatedRoom.room_id ? { ...r, ...updatedRoom } : r)),
          );
        }
      }
    }
  } catch {
    // Transient poll failure; next tick will retry
  } finally {
    roomSyncInFlight = false;
  }
}

function scheduleRoomPoll(roomId: string): void {
  stopRoomPolling();
  const server = $activeServer.get();
  if (!server || server.isDemo || $activeRoomId.get() !== roomId) return;

  const state = $roomStateById.get()[roomId];
  const isBusy = state?.running === true || state?.working === true;
  const delayMs = isBusy ? 1_500 : 4_000;

  roomPollTimer = setTimeout(() => {
    roomPollTimer = null;
    if ($activeRoomId.get() !== roomId) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      scheduleRoomPoll(roomId);
      return;
    }
    void syncLiveRoom(roomId).finally(() => {
      if ($activeRoomId.get() === roomId) {
        scheduleRoomPoll(roomId);
      }
    });
  }, delayMs);
}

export async function openRoom(roomId: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  stopRoomPolling();
  $activeRoomId.set(roomId);

  if (server.isDemo) {
    const allMsgs = await hermesDb.messages
      .where('serverId')
      .equals(server.id)
      .filter((m) => m.conversationKey === roomId)
      .toArray();
    const events = allMsgs
      .toSorted((a, b) => a.createdAt - b.createdAt)
      .map((m, idx) => messageRowToRoomEvent(m, idx + 1));

    $roomEventsById.set({
      ...$roomEventsById.get(),
      [roomId]: events,
    });
    return;
  }

  await syncLiveRoom(roomId);
  scheduleRoomPoll(roomId);
}

export async function createRoom(
  name: string,
  memberProfiles: readonly string[],
): Promise<RoomDto> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) throw new Error('No active server');
  const unique = Array.from(new Set(memberProfiles));
  if (unique.length < 2 || unique.length > 6) {
    throw new Error('A room requires between 2 and 6 companions.');
  }

  if (server.isDemo) {
    const created = await demoTransport.createRoom(ctx, name, unique);
    await loadRooms();
    await loadConversations();
    const dto = conversationToRoomDto(created);
    await openRoom(dto.room_id);
    return dto;
  }

  const ownerProfile = unique[0] ?? 'default';
  const roomId = `room-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const members: RoomMemberDto[] = unique.map((p) => ({
    member_id: `m-${p}`,
    profile: p,
    handle: p,
    display_name: p.charAt(0).toUpperCase() + p.slice(1),
  }));

  const socket = await gatewaySocketPool.ensureSocket(server, ownerProfile);
  await socket.call('groups.create', {
    profile: ownerProfile,
    room_id: roomId,
    name: name.trim(),
    members: members.map((m) => ({
      member_id: m.member_id,
      profile: m.profile,
      handle: m.handle,
      display_name: m.display_name,
    })),
  });

  const createdDto: RoomDto = {
    room_id: roomId,
    name: name.trim(),
    profile: ownerProfile,
    members,
    updated_at: Date.now(),
    revision: 1,
  };
  await syncRoomsIntoConversations(server.id, [
    createdDto,
    ...$rooms.get().filter((r) => r.room_id !== roomId),
  ]);
  await loadRooms();
  await openRoom(roomId);
  return createdDto;
}

export async function sendRoomMessage(roomId: string, text: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  const trimmed = text.trim();
  if (!server || !ctx || !trimmed) return;

  if (server.isDemo) {
    $roomStateById.set({
      ...$roomStateById.get(),
      [roomId]: {
        running: true,
        working: true,
        blocked: false,
        member_activity: [],
        pending_actions: [],
      },
    });
    try {
      await demoTransport.sendRoomMessage(ctx, roomId, trimmed, () => {
        void openRoom(roomId);
      });
      await openRoom(roomId);
      await loadConversations();
    } finally {
      $roomStateById.set({
        ...$roomStateById.get(),
        [roomId]: {
          running: false,
          working: false,
          blocked: false,
          member_activity: [],
          pending_actions: [],
        },
      });
    }
    return;
  }

  const room = $rooms.get().find((r) => r.room_id === roomId);
  const ownerProfile = room?.profile ?? 'default';
  const eventId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  // Optimistic user event & working indicator while companions reply
  const existingEvents = $roomEventsById.get()[roomId] ?? [];
  const optimisticEvent: RoomEventDto = {
    room_id: roomId,
    seq: (existingEvents[existingEvents.length - 1]?.seq ?? 0) + 1,
    event_id: eventId,
    kind: 'user_message',
    actor: { kind: 'user', id: 'user', display_name: 'You' },
    payload: { thread_id: 'main', text: trimmed },
    created_at: Date.now(),
  };
  optimisticRoomEventIds.add(eventId);
  $roomEventsById.set({
    ...$roomEventsById.get(),
    [roomId]: [...existingEvents, optimisticEvent],
  });
  $roomStateById.set({
    ...$roomStateById.get(),
    [roomId]: {
      running: true,
      working: true,
      blocked: false,
      member_activity: [],
      pending_actions: [],
    },
  });

  try {
    const socket = await gatewaySocketPool.ensureSocket(server, ownerProfile);
    await socket.call('groups.send', {
      profile: ownerProfile,
      room_id: roomId,
      event_id: eventId,
      payload: { thread_id: 'main', text: trimmed },
    });
    await syncLiveRoom(roomId);
    scheduleRoomPoll(roomId);
  } catch (err) {
    showToast({
      title: 'Could not send group message',
      description: err instanceof Error ? err.message : 'Request failed.',
      variant: 'danger',
    });
    // The message never reached the room: take its placeholder back out.
    optimisticRoomEventIds.delete(eventId);
    $roomEventsById.set({
      ...$roomEventsById.get(),
      [roomId]: ($roomEventsById.get()[roomId] ?? []).filter((e) => e.event_id !== eventId),
    });
    await syncLiveRoom(roomId);
    throw err;
  }
}

export async function renameRoom(roomId: string, newName: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx || !newName.trim()) return;

  if (server.isDemo) {
    await demoTransport.renameRoom(ctx, roomId, newName);
    await loadRooms();
    await loadConversations();
    return;
  }

  const room = $rooms.get().find((r) => r.room_id === roomId);
  const ownerProfile = room?.profile ?? 'default';
  await gatewaySocketPool.renameRoom(
    server,
    ownerProfile,
    roomId,
    newName,
    `rename-${Date.now()}`,
  );
  await loadRooms();
}

export async function updateRoomMembers(
  roomId: string,
  memberProfiles: readonly string[],
): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.updateRoomMembers(ctx, roomId, memberProfiles);
    await loadRooms();
    await loadConversations();
    return;
  }

  const room = $rooms.get().find((r) => r.room_id === roomId);
  const ownerProfile = room?.profile ?? 'default';
  // Refresh latest room state so we fence on current revision and preserve existing member IDs/handles.
  await syncLiveRoom(roomId);
  const latestRoom = $rooms.get().find((r) => r.room_id === roomId) ?? room;
  const expectedRevision = latestRoom?.revision ?? 1;
  const existingByProfile = new Map<string, RoomMemberDto>();
  for (const member of latestRoom?.members ?? []) {
    const key = (member.profile || member.handle || '').toLowerCase();
    if (key) existingByProfile.set(key, member);
  }

  const wanted = Array.from(new Set(memberProfiles.map((p) => p.trim()).filter(Boolean)));
  const members: RoomMemberDto[] = wanted.map((p, idx) => {
    const preserved = existingByProfile.get(p.toLowerCase());
    if (preserved) return preserved;
    const sanitized = p.toLowerCase().replace(/[^a-z0-9_-]/g, '') || `member${idx}`;
    const handle = sanitized === 'all' || sanitized === 'everyone' ? `bot_${sanitized}` : sanitized;
    return {
      member_id: `m-${sanitized}`,
      profile: p,
      handle,
      display_name: p.charAt(0).toUpperCase() + p.slice(1),
    };
  });

  await gatewaySocketPool.updateRoomMembers(
    server,
    ownerProfile,
    roomId,
    expectedRevision,
    members,
    `members-${Date.now()}`,
  );
  await loadRooms();
}

export async function disbandRoom(roomId: string): Promise<void> {
  const server = $activeServer.get();
  const ctx = tenantGuard.getCurrentContext();
  if (!server || !ctx) return;

  if (server.isDemo) {
    await demoTransport.disbandRoom(ctx, roomId);
  } else {
    const room = $rooms.get().find((r) => r.room_id === roomId);
    const ownerProfile = room?.profile ?? 'default';
    await gatewaySocketPool.disbandRoom(server, ownerProfile, roomId, `disband-${Date.now()}`);
  }

  if ($activeRoomId.get() === roomId) {
    $activeRoomId.set(null);
  }
  await loadRooms();
  await loadConversations();
}

export async function continueRoom(roomId: string, discussionEventId?: string): Promise<void> {
  const server = $activeServer.get();
  if (!server || server.isDemo) return;
  const room = $rooms.get().find((r) => r.room_id === roomId);
  const ownerProfile = room?.profile ?? 'default';
  const events = $roomEventsById.get()[roomId] ?? [];
  const lastEventId = discussionEventId ?? events[events.length - 1]?.event_id ?? '';
  const socket = await gatewaySocketPool.ensureSocket(server, ownerProfile);
  await socket.call('groups.continue', {
    profile: ownerProfile,
    room_id: roomId,
    discussion_event_id: lastEventId,
  });
}

export async function stopRoom(roomId: string): Promise<void> {
  const server = $activeServer.get();
  if (!server) return;
  if (server.isDemo) {
    $roomStateById.set({
      ...$roomStateById.get(),
      [roomId]: {
        running: false,
        working: false,
        blocked: false,
        member_activity: [],
        pending_actions: [],
      },
    });
    return;
  }
  const room = $rooms.get().find((r) => r.room_id === roomId);
  const ownerProfile = room?.profile ?? 'default';
  const socket = await gatewaySocketPool.ensureSocket(server, ownerProfile);
  await socket.call('groups.stop', {
    profile: ownerProfile,
    room_id: roomId,
    cancel_id: `cancel-${Date.now()}`,
  });
}

/**
 * Resolves a room's pending action (`driver_status.pending_actions[]`).
 * `choice` is the button pressed: `approve`/`once`/`deny` answer an approval,
 * `retry` and `discard` settle a failed attempt. Each method takes an exact
 * param set (`extra="forbid"`), so only the fence fields are forwarded.
 */
export async function resolveRoomAction(
  roomId: string,
  action: JsonObject,
  choice: string,
): Promise<void> {
  const server = $activeServer.get();
  if (!server || server.isDemo) return;
  const room = $rooms.get().find((r) => r.room_id === roomId);
  const ownerProfile = room?.profile ?? 'default';
  const socket = await gatewaySocketPool.ensureSocket(server, ownerProfile);

  const approval = isJsonObject(action['approval']) ? action['approval'] : undefined;
  const memberId = readString(action['member_id']);
  const taskId = readString(action['task_id']);
  const generation = readNumber(action['execution_generation']);
  if (!taskId) throw new Error('This request is no longer pending.');

  const fence: JsonObject = {
    profile: ownerProfile,
    room_id: roomId,
    task_id: taskId,
    ...(memberId ? { member_id: memberId } : {}),
    ...(generation !== undefined ? { execution_generation: generation } : {}),
  };

  const pressed = choice.trim().toLowerCase();
  if (pressed === 'retry') {
    await socket.call('groups.retry', fence);
  } else if (pressed === 'discard') {
    await socket.call('groups.discard', fence);
  } else {
    const requestId = readString(action['request_id']) ?? readString(approval?.['request_id']);
    if (!requestId) throw new Error('This approval is no longer pending.');
    await socket.call('groups.approve', {
      ...fence,
      request_id: requestId,
      // `groups.approve.choice` is `once | deny`.
      choice: pressed === 'deny' || pressed === 'reject' ? 'deny' : 'once',
    });
  }
  await syncLiveRoom(roomId);
  scheduleRoomPoll(roomId);
}

gatewaySocketPool.onEvent((event) => {
  if (!event.name.startsWith('groups.')) return;
  const activeRoom = $activeRoomId.get();
  if (activeRoom) {
    void syncLiveRoom(activeRoom);
  }
  if (event.name === 'groups.changed') {
    void loadRooms();
  }
});

registerTenantLifecycle({
  hydrate: async () => {
    await loadRooms();
  },
  reset: resetRoomsStore,
});
