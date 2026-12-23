/*
 * Offline app shell for Eidolon for Hermes.
 *
 * Caches only this origin's static shell (index.html, hashed /assets, icons,
 * demo media, manifest). It never touches /api/ (the local relay and anything
 * a Hermes server answers), cross-origin requests, or non-GET requests, so no
 * chat content, credential or server response is ever stored here.
 */
const CACHE = 'eidolon-shell-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icons/hermes-icon.png', '/icons/favicon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => Promise.allSettled(SHELL.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isCacheable(response) {
  return response && response.status === 200 && response.type === 'basic';
}

async function networkFirstShell(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (isCacheable(response)) await cache.put('/', response.clone());
    return response;
  } catch (err) {
    const cached = await cache.match('/');
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheable(response)) await cache.put(request, response.clone());
  return response;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const refresh = fetch(request)
    .then(async (response) => {
      if (isCacheable(response)) await cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);
  return cached || (await refresh) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;
  if (request.headers.has('range')) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstShell(request));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(request));
    return;
  }
  if (
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/demo/') ||
    url.pathname === '/manifest.webmanifest'
  ) {
    event.respondWith(staleWhileRevalidate(request));
  }
});

// --- Closed-tab E2EE Web Push (`hermes-preview-v1` AES-256-GCM) ---

const PUSH_KEYS_DB = 'hermes_push_keys_v1';
const PUSH_KEYS_STORE = 'pairings';
const AAD_PREFIX = 'hermes-preview-v1:';

function base64ToBytes(b64) {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function loadPreviewKey(installId) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(PUSH_KEYS_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(PUSH_KEYS_STORE)) {
          req.result.createObjectStore(PUSH_KEYS_STORE, { keyPath: 'installId' });
        }
      };
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(PUSH_KEYS_STORE, 'readonly');
          const getReq = tx.objectStore(PUSH_KEYS_STORE).get(installId);
          getReq.onsuccess = () => {
            db.close();
            resolve(getReq.result ? getReq.result.previewKey : null);
          };
          getReq.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      };
    } catch {
      resolve(null);
    }
  });
}

async function decryptSealedPreview(sealedDataB64, previewKeyB64, installId) {
  try {
    const keyBytes = base64ToBytes(previewKeyB64);
    if (keyBytes.length !== 32) return null;
    const blob = base64ToBytes(sealedDataB64);
    if (blob.length <= 28) return null;
    const nonce = blob.slice(0, 12);
    const ciphertextAndTag = blob.slice(12);
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    const aad = new TextEncoder().encode(AAD_PREFIX + installId.trim().toLowerCase());
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      key,
      ciphertextAndTag,
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let data = {};
      try {
        data = event.data ? event.data.json() : {};
      } catch {
        data = { fallback_body: event.data ? event.data.text() : 'New activity.' };
      }

      let title = data.fallback_title || 'Eidolon for Hermes';
      let body = data.fallback_body || 'Open Eidolon to view.';
      const kind = data.kind || 'delivery';

      if (data.sealed_data && data.install_id) {
        const previewKey = await loadPreviewKey(data.install_id);
        if (previewKey) {
          const decrypted = await decryptSealedPreview(
            data.sealed_data,
            previewKey,
            data.install_id,
          );
          if (decrypted) {
            if (decrypted.title) title = decrypted.title;
            if (decrypted.body) body = decrypted.body;
          }
        }
      }

      const isApproval =
        kind === 'approval' || kind === 'clarify' || kind === 'sudo' || kind === 'secret';
      const targetUrl = isApproval ? '/?action=approvals' : '/?action=ask';

      await self.registration.showNotification(title, {
        body,
        icon: '/icons/hermes-icon-512.png',
        badge: '/icons/favicon.png',
        tag: data.thread_id ? `hermes:${data.thread_id}` : `hermes:${kind}`,
        data: { url: targetUrl },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
