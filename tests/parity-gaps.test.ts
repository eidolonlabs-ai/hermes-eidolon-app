import { beforeEach, describe, expect, it } from 'vitest';

import type { JsonObject, JsonValue, RoomEventDto } from '../src/lib/protocol/dtos';
import { decryptSealedPushPreview } from '../src/lib/notifications/push-preview-decryptor';
import { toRelayPreferences } from '../src/lib/notifications/web-push-manager';
import { parseDeepLink } from '../src/lib/utils/deep-link';
import { shouldFireBrowserNotification } from '../src/store/attention-store';
import { DEFAULT_PREFERENCES } from '../src/store/preferences-store';
import { $roomEventsById, pullRoomLog } from '../src/store/rooms-store';

function roomEvent(seq: number, eventId = `e${seq}`): RoomEventDto {
  return {
    room_id: 'r1',
    seq,
    event_id: eventId,
    kind: 'user_message',
    actor: { kind: 'user', id: 'user', display_name: 'You' },
    payload: { text: `m${seq}` },
    created_at: seq,
  };
}

/** A fake gateway holding `total` events that serves `groups.log` pages. */
function fakeRoomSocket(total: number) {
  const calls: JsonObject[] = [];
  return {
    calls,
    call(method: string, params: JsonObject): Promise<JsonValue> {
      expect(method).toBe('groups.log');
      calls.push(params);
      const since = Number(params['since_seq'] ?? 0);
      const limit = Number(params['limit'] ?? 200);
      const events: RoomEventDto[] = [];
      for (let seq = since + 1; seq <= total && events.length < limit; seq += 1) {
        events.push(roomEvent(seq));
      }
      const cursor = events[events.length - 1]?.seq ?? since;
      return Promise.resolve({
        events: events as unknown as JsonValue,
        cursor,
        latest_seq: total,
        has_more: cursor < total,
      });
    },
  };
}

describe('room log paging', () => {
  beforeEach(() => {
    $roomEventsById.set({});
  });

  it('pages forward until the whole log is held', async () => {
    const socket = fakeRoomSocket(450);
    await pullRoomLog(socket, 'default', 'r1', () => true);
    const held = $roomEventsById.get()['r1'] ?? [];
    expect(held).toHaveLength(450);
    expect(held[449]?.seq).toBe(450);
    expect(socket.calls.map((c) => c['since_seq'])).toEqual([0, 200, 400]);
    // Exactly the keys GroupsLogParams allows.
    expect(Object.keys(socket.calls[0] ?? {}).toSorted()).toEqual([
      'limit',
      'profile',
      'room_id',
      'since_seq',
    ]);
  });

  it('asks only for events after the last one held', async () => {
    $roomEventsById.set({ r1: [roomEvent(1), roomEvent(2), roomEvent(3)] });
    const socket = fakeRoomSocket(5);
    await pullRoomLog(socket, 'default', 'r1', () => true);
    expect(socket.calls[0]?.['since_seq']).toBe(3);
    expect(($roomEventsById.get()['r1'] ?? []).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('starts over when the log restarted below what is held', async () => {
    $roomEventsById.set({ r1: [roomEvent(8), roomEvent(9)] });
    const socket = fakeRoomSocket(2);
    await pullRoomLog(socket, 'default', 'r1', () => true);
    expect(($roomEventsById.get()['r1'] ?? []).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('stops when the workspace changed mid-pull', async () => {
    const socket = fakeRoomSocket(450);
    await pullRoomLog(socket, 'default', 'r1', () => false);
    expect($roomEventsById.get()['r1']).toBeUndefined();
    expect(socket.calls).toHaveLength(1);
  });
});

describe('launch deep links', () => {
  it('parses the routes the mobile apps use', () => {
    expect(parseDeepLink('?action=ask')).toEqual({ kind: 'ask' });
    expect(parseDeepLink('?action=chat&prompt=%20hello%20')).toEqual({
      kind: 'ask',
      prompt: 'hello',
    });
    expect(parseDeepLink('?action=VOICE')).toEqual({ kind: 'voice' });
    expect(parseDeepLink('?action=attention')).toEqual({ kind: 'approvals' });
  });

  it('ignores anything else, including server or credential params', () => {
    expect(parseDeepLink('')).toBeNull();
    expect(parseDeepLink('?action=connect&url=https://evil.example&token=x')).toBeNull();
    expect(parseDeepLink('?prompt=hi')).toBeNull();
  });

  it('caps the prompt length', () => {
    const link = parseDeepLink(`?action=ask&prompt=${'a'.repeat(10_000)}`);
    expect(link?.kind === 'ask' ? link.prompt?.length : 0).toBe(4_000);
  });

  it('parses PWA share_target payloads and deduplicates repeated URLs', () => {
    expect(
      parseDeepLink('?action=share&title=Note&text=Check%20this&url=https://example.com'),
    ).toEqual({
      kind: 'ask',
      prompt: 'Note\nCheck this\nhttps://example.com',
    });
    expect(
      parseDeepLink('?action=share&text=See%20https://example.com&url=https://example.com'),
    ).toEqual({
      kind: 'ask',
      prompt: 'See https://example.com',
    });
  });
});

describe('browser notification category gating', () => {
  const enabledPrefs = {
    ...DEFAULT_PREFERENCES,
    notificationsEnabled: true,
    notifyReplies: true,
    notifyApprovals: true,
    notifyRoutines: true,
    notifyQuietOnDesktop: true,
    notifySubagents: false,
  };

  it('respects quiet-while-active-in-tab for replies and routines', () => {
    expect(shouldFireBrowserNotification('reply', enabledPrefs, 'visible', true)).toBe(false);
    expect(shouldFireBrowserNotification('routine', enabledPrefs, 'visible', true)).toBe(false);
    expect(shouldFireBrowserNotification('reply', enabledPrefs, 'hidden', false)).toBe(true);
    expect(shouldFireBrowserNotification('routine', enabledPrefs, 'hidden', false)).toBe(true);
    expect(
      shouldFireBrowserNotification(
        'reply',
        { ...enabledPrefs, notifyQuietOnDesktop: false },
        'visible',
        true,
      ),
    ).toBe(true);
  });

  it('gates subagent updates and master toggle cleanly', () => {
    expect(shouldFireBrowserNotification('subagent', enabledPrefs, 'hidden', false)).toBe(false);
    expect(
      shouldFireBrowserNotification(
        'subagent',
        { ...enabledPrefs, notifySubagents: true },
        'hidden',
        false,
      ),
    ).toBe(true);
    expect(
      shouldFireBrowserNotification(
        'approval',
        { ...enabledPrefs, notificationsEnabled: false },
        'hidden',
        false,
      ),
    ).toBe(false);
  });
});

describe('E2EE Web Push preview decryption & relay preference mapping', () => {
  it('decrypts a hermes-preview-v1 AES-256-GCM envelope and rejects wrong install_id AAD', async () => {
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const installId = 'a'.repeat(64);
    const payload = JSON.stringify({
      title: 'Atlas needs approval',
      body: 'zfs snapshot tank/media',
      thread_id: 'thread-1',
    });

    const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
      'encrypt',
    ]);
    const aad = new TextEncoder().encode(`hermes-preview-v1:${installId}`);
    const ciphertextAndTag = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
        key,
        new TextEncoder().encode(payload),
      ),
    );
    const combined = new Uint8Array(nonce.length + ciphertextAndTag.length);
    combined.set(nonce, 0);
    combined.set(ciphertextAndTag, nonce.length);

    const keyB64 = btoa(String.fromCharCode(...rawKey));
    const sealedB64 = btoa(String.fromCharCode(...combined));

    const decrypted = await decryptSealedPushPreview(sealedB64, keyB64, installId);
    expect(decrypted).toEqual({
      title: 'Atlas needs approval',
      body: 'zfs snapshot tank/media',
      thread_id: 'thread-1',
    });

    // Wrong installId AAD must fail authentication and return null.
    const tampered = await decryptSealedPushPreview(sealedB64, keyB64, 'b'.repeat(64));
    expect(tampered).toBeNull();
  });

  it('maps Web notification prefs to relay DevicePreferences', () => {
    expect(
      toRelayPreferences({
        notifyApprovals: true,
        notifyReplies: false,
        notifyRoutines: true,
        notifyQuietOnDesktop: true,
        notifySubagents: true,
      }),
    ).toEqual({
      approvals: true,
      replies: false,
      deliveries: true,
      desktop_messages: false,
      subagents: true,
    });
  });
});
