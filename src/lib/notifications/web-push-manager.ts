/**
 * Closed-tab Web Push pairing and preference sync against the zero-knowledge
 * Eidolon Push Relay (`https://hermes.eidolonlabs.ai/push`).
 *
 * Stores `{ installId, previewKey }` in IndexedDB (`hermes_push_keys_v1`) so the
 * Service Worker (`public/sw.js`) can decrypt sealed `hermes-preview-v1` payloads
 * even when no browser tab is open.
 */

import type { SavedServerRow } from '@/lib/db/schema';
import { HttpStatusError, hermesRestClient } from '@/lib/network/rest-client';
import type { UserPreferences } from '@/store/preferences-store';

export const DEFAULT_PUSH_RELAY_URL = 'https://hermes.eidolonlabs.ai/push';

const PUSH_KEYS_DB = 'hermes_push_keys_v1';
const PUSH_KEYS_STORE = 'pairings';
const DEVICE_ID_STORAGE_KEY = 'hermes.webpush.deviceId.v1';

export interface WebPushPairingRecord {
  readonly installId: string;
  readonly serverId: string;
  readonly profile: string;
  readonly installKey: string;
  readonly previewKey: string;
  readonly relayUrl: string;
  readonly updatedAt: number;
}

export interface RelayDevicePreferences {
  readonly approvals: boolean;
  readonly replies: boolean;
  readonly deliveries: boolean;
  readonly desktop_messages: boolean;
  readonly subagents: boolean;
}

export type WebPushEnableResult =
  | { readonly ok: true; readonly profileCount: number; readonly partialError?: string }
  | { readonly ok: false; readonly message: string };

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof Notification !== 'undefined'
  );
}

export function toRelayPreferences(
  prefs: Pick<
    UserPreferences,
    'notifyApprovals' | 'notifyReplies' | 'notifyRoutines' | 'notifyQuietOnDesktop' | 'notifySubagents'
  >,
): RelayDevicePreferences {
  return {
    approvals: prefs.notifyApprovals,
    replies: prefs.notifyReplies,
    deliveries: prefs.notifyRoutines,
    desktop_messages: !prefs.notifyQuietOnDesktop,
    subagents: prefs.notifySubagents,
  };
}

function getOrCreateDeviceId(): string {
  if (typeof localStorage !== 'undefined') {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.length >= 8) return existing;
    const created = `web-${crypto.randomUUID()}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, created);
    return created;
  }
  return `web-${crypto.randomUUID()}`;
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replaceAll('-', '+').replaceAll('_', '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function openPushKeysDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PUSH_KEYS_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PUSH_KEYS_STORE)) {
        req.result.createObjectStore(PUSH_KEYS_STORE, { keyPath: 'installId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open push keys DB'));
  });
}

async function savePairingRecord(record: WebPushPairingRecord): Promise<void> {
  const db = await openPushKeysDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PUSH_KEYS_STORE, 'readwrite');
      tx.objectStore(PUSH_KEYS_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save push pairing'));
    });
  } finally {
    db.close();
  }
}

export async function listWebPushPairings(serverId: string): Promise<WebPushPairingRecord[]> {
  if (typeof indexedDB === 'undefined') return [];
  try {
    const db = await openPushKeysDb();
    try {
      const all = await new Promise<WebPushPairingRecord[]>((resolve, reject) => {
        const tx = db.transaction(PUSH_KEYS_STORE, 'readonly');
        const req = tx.objectStore(PUSH_KEYS_STORE).getAll();
        req.onsuccess = () => resolve((req.result as WebPushPairingRecord[]) ?? []);
        req.onerror = () => reject(req.error ?? new Error('Failed to list push pairings'));
      });
      return all.filter((r) => r.serverId === serverId);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

async function deletePairingsForServer(serverId: string): Promise<WebPushPairingRecord[]> {
  const existing = await listWebPushPairings(serverId);
  if (existing.length === 0) return [];
  const db = await openPushKeysDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(PUSH_KEYS_STORE, 'readwrite');
      const store = tx.objectStore(PUSH_KEYS_STORE);
      for (const rec of existing) {
        store.delete(rec.installId);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete push pairings'));
    });
  } finally {
    db.close();
  }
  return existing;
}

async function fetchVapidPublicKey(relayUrl: string): Promise<string> {
  const res = await fetch(`${relayUrl.replace(/\/+$/, '')}/v1/vapid-public-key`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(
      res.status === 503
        ? 'The push relay does not have Web Push VAPID keys configured yet.'
        : `Push relay VAPID lookup failed (HTTP ${res.status}).`,
    );
  }
  const data = (await res.json()) as { vapid_public_key?: string };
  if (!data.vapid_public_key) {
    throw new Error('Push relay returned an empty VAPID public key.');
  }
  return data.vapid_public_key;
}

export async function enableWebPushForServer(
  server: SavedServerRow,
  knownProfiles: readonly string[],
  prefs: UserPreferences,
  relayUrl: string = DEFAULT_PUSH_RELAY_URL,
): Promise<WebPushEnableResult> {
  if (server.isDemo) {
    return { ok: false, message: 'Background push is unavailable in Demo Mode.' };
  }
  if (!isWebPushSupported()) {
    return { ok: false, message: 'This browser does not support Web Push notifications.' };
  }

  const perm =
    Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();
  if (perm !== 'granted') {
    return { ok: false, message: 'Notification permission was not granted.' };
  }

  try {
    const vapidKey = await fetchVapidPublicKey(relayUrl);
    const registration = await navigator.serviceWorker.ready;
    const existingSub = await registration.pushManager.getSubscription();
    const subscription =
      existingSub ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      }));

    const subJson = subscription.toJSON();
    const endpoint = subJson.endpoint;
    const p256dh = subJson.keys?.['p256dh'];
    const auth = subJson.keys?.['auth'];
    if (!endpoint || !p256dh || !auth) {
      return { ok: false, message: 'Browser returned an incomplete push subscription.' };
    }

    const deviceId = getOrCreateDeviceId();
    const liveProfiles = await hermesRestClient.fetchPushSetupProfiles(server);
    const targetProfiles = Array.from(
      new Set([...liveProfiles, ...knownProfiles].map((p) => p.trim()).filter(Boolean)),
    );
    if (targetProfiles.length === 0) targetProfiles.push('default');

    const relayPrefs = toRelayPreferences(prefs);
    let pairedCount = 0;
    let lastError: string | undefined;

    for (const profile of targetProfiles) {
      try {
        const pairResult = await hermesRestClient.pairPushNotifications(server, profile, relayUrl);
        const effectiveRelay = (pairResult.relay_url?.trim() || relayUrl).replace(/\/+$/, '');
        const regRes = await fetch(`${effectiveRelay}/v1/devices/register`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${pairResult.install_key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            device_id: deviceId,
            platform: 'web',
            web_push_subscription: {
              endpoint,
              keys: { p256dh, auth },
            },
            enabled: true,
            preferences: relayPrefs,
          }),
        });
        if (!regRes.ok) {
          throw new Error(`Push relay registration failed (HTTP ${regRes.status}).`);
        }

        await savePairingRecord({
          installId: pairResult.install_id,
          serverId: server.id,
          profile,
          installKey: pairResult.install_key,
          previewKey: pairResult.preview_key,
          relayUrl: effectiveRelay,
          updatedAt: Date.now(),
        });
        pairedCount += 1;
      } catch (err: unknown) {
        if (err instanceof HttpStatusError && err.status === 404) {
          lastError =
            'This Hermes server does not have the hermes-mobile-app-connector plugin enabled (Hermes >= 0.23.6).';
        } else {
          lastError = err instanceof Error ? err.message : 'Push pairing failed.';
        }
      }
    }

    if (pairedCount > 0) {
      return { ok: true, profileCount: pairedCount, partialError: lastError };
    }
    return { ok: false, message: lastError ?? 'Could not pair background push.' };
  } catch (err: unknown) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Could not enable background push.',
    };
  }
}

export async function disableWebPushForServer(
  server: SavedServerRow,
  unpairOnHost = false,
): Promise<void> {
  const deviceId = getOrCreateDeviceId();
  const removed = await deletePairingsForServer(server.id);
  for (const record of removed) {
    await fetch(
      `${record.relayUrl.replace(/\/+$/, '')}/v1/devices/${encodeURIComponent(deviceId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${record.installKey}` },
      },
    ).catch(() => undefined);
    if (unpairOnHost && !server.isDemo) {
      await hermesRestClient.unpairPushNotifications(server, record.profile).catch(() => undefined);
    }
  }
}

export async function syncWebPushPreferences(
  serverId: string,
  prefs: UserPreferences,
): Promise<void> {
  const pairings = await listWebPushPairings(serverId);
  if (pairings.length === 0) return;
  const deviceId = getOrCreateDeviceId();
  const relayPrefs = toRelayPreferences(prefs);
  await Promise.allSettled(
    pairings.map((record) =>
      fetch(
        `${record.relayUrl.replace(/\/+$/, '')}/v1/devices/${encodeURIComponent(deviceId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${record.installKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            enabled: prefs.notificationsEnabled,
            preferences: relayPrefs,
          }),
        },
      ),
    ),
  );
}
