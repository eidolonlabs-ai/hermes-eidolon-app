import crypto from 'node:crypto';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  RelayValidationError,
  readJsonBody,
  sendJson,
  validateTargetUrl,
  type RelayMiddleware,
  type RelayNextFn,
} from './relay.js';

const DEFAULT_PKCE_TTL_MS = 5 * 60 * 1000;
const CALLBACK_PATH = '/auth/callback';

export interface StartPkceFlowInput {
  readonly baseUrl: string;
  readonly codeChallenge: string;
  readonly state: string;
  /**
   * When the relay itself is reachable on `127.0.0.1:<callbackPort>` (e.g. Docker Compose
   * `127.0.0.1:4173:4173` or Vite dev `127.0.0.1:5173`), reuse that published port for
   * `/auth/callback` instead of binding an unexposed ephemeral container port.
   */
  readonly callbackPort?: number;
}

export interface StartPkceFlowResult {
  readonly flowId: string;
  readonly authorizeUrl: string;
  readonly redirectUri: string;
}

export type PkceFlowStatus = 'pending' | 'complete' | 'expired';

export interface PkcePollResult {
  readonly status: PkceFlowStatus;
  readonly code?: string;
  readonly state?: string;
  readonly error?: string;
}

interface PkceFlowRecord {
  status: PkceFlowStatus;
  expectedState: string;
  code?: string;
  state?: string;
  error?: string;
  server: http.Server | null;
  timer: ReturnType<typeof setTimeout> | null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackHtml(success: boolean, detail?: string): string {
  const title = success ? 'Signed in — Eidolon for Hermes' : 'Sign-in cancelled — Eidolon for Hermes';
  const heading = success ? 'Signed in' : 'Sign-in did not complete';
  const subtitle = success
    ? 'Returning to Eidolon for Hermes. You can close this window if it does not close automatically.'
    : escapeHtml(detail ?? 'You can close this window and try again.');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b0b0d;
      color: #fafaf9;
    }
    .card {
      max-width: 400px;
      padding: 28px 32px;
      border-radius: 16px;
      background: #141416;
      border: 1px solid #2c2c2e;
      text-align: center;
    }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: #a8a29e; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${heading}</h1>
    <p>${subtitle}</p>
  </main>
  <script>
    try { window.close(); } catch (_) {}
  </script>
</body>
</html>`;
}

function closeServerQuietly(server: http.Server | null): Promise<void> {
  if (!server) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    } catch {
      resolve();
    }
  });
}

export class PkceLoopbackBroker {
  private readonly flows = new Map<string, PkceFlowRecord>();
  private readonly ttlMs: number;

  constructor(options?: { ttlMs?: number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_PKCE_TTL_MS;
  }

  async startFlow(input: StartPkceFlowInput): Promise<StartPkceFlowResult> {
    const parsedBase = validateTargetUrl(typeof input.baseUrl === 'string' ? input.baseUrl : '');
    const codeChallenge =
      typeof input.codeChallenge === 'string' ? input.codeChallenge.trim() : '';
    const state = typeof input.state === 'string' ? input.state.trim() : '';

    if (!codeChallenge) {
      throw new RelayValidationError('codeChallenge is required');
    }
    if (!state) {
      throw new RelayValidationError('state is required');
    }

    const flowId = crypto.randomUUID();
    const record: PkceFlowRecord = {
      status: 'pending',
      expectedState: state,
      server: null,
      timer: null,
    };

    const sharedPort =
      typeof input.callbackPort === 'number' &&
      Number.isInteger(input.callbackPort) &&
      input.callbackPort >= 1 &&
      input.callbackPort <= 65535
        ? input.callbackPort
        : null;

    let redirectUri: string;

    if (sharedPort !== null) {
      redirectUri = `http://127.0.0.1:${sharedPort}${CALLBACK_PATH}`;
    } else {
      const callbackServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== CALLBACK_PATH) {
          res.writeHead(404, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end('Not found');
          return;
        }
        this.completeFlowFromUrl(record, reqUrl, res);
      });

      await new Promise<void>((resolve, reject) => {
        callbackServer.once('error', reject);
        callbackServer.listen(0, '127.0.0.1', () => {
          callbackServer.off('error', reject);
          resolve();
        });
      });

      const address = callbackServer.address() as AddressInfo | null;
      if (!address || typeof address.port !== 'number') {
        await closeServerQuietly(callbackServer);
        throw new Error('Failed to bind ephemeral loopback PKCE listener');
      }

      redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`;
      record.server = callbackServer;
    }

    const normalizedPath = parsedBase.pathname.replace(/\/+$/, '');
    const authorizeUrlObj = new URL(`${parsedBase.origin}${normalizedPath}/auth/native/authorize`);
    authorizeUrlObj.searchParams.set('response_type', 'code');
    authorizeUrlObj.searchParams.set('code_challenge', codeChallenge);
    authorizeUrlObj.searchParams.set('code_challenge_method', 'S256');
    authorizeUrlObj.searchParams.set('redirect_uri', redirectUri);
    authorizeUrlObj.searchParams.set('state', state);

    record.timer = setTimeout(() => {
      record.status = 'expired';
      const serverToClose = record.server;
      record.server = null;
      record.timer = null;
      this.flows.delete(flowId);
      void closeServerQuietly(serverToClose);
    }, this.ttlMs);
    record.timer.unref();

    this.flows.set(flowId, record);

    return {
      flowId,
      authorizeUrl: authorizeUrlObj.toString(),
      redirectUri,
    };
  }

  private completeFlowFromUrl(record: PkceFlowRecord, reqUrl: URL, res: ServerResponse): void {
    const code = reqUrl.searchParams.get('code') ?? undefined;
    const returnedState = reqUrl.searchParams.get('state') ?? undefined;
    const oauthError = reqUrl.searchParams.get('error') ?? undefined;
    const oauthErrorDesc = reqUrl.searchParams.get('error_description') ?? undefined;

    if (record.status === 'pending') {
      record.status = 'complete';
      if (code !== undefined) {
        record.code = code;
      }
      if (returnedState !== undefined) {
        record.state = returnedState;
      }
      if (oauthError !== undefined) {
        record.error = oauthErrorDesc ? `${oauthError}: ${oauthErrorDesc}` : oauthError;
      }
    }

    const succeeded = Boolean(code) && !oauthError;
    const html = renderCallbackHtml(succeeded, record.error);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(html)),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(html);

    const serverToClose = record.server;
    record.server = null;
    void closeServerQuietly(serverToClose);
  }

  handleSharedCallback(req: IncomingMessage, res: ServerResponse): boolean {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const returnedState = reqUrl.searchParams.get('state') ?? undefined;
    let matched: PkceFlowRecord | undefined;

    if (returnedState) {
      for (const record of this.flows.values()) {
        if (record.status === 'pending' && record.expectedState === returnedState) {
          matched = record;
          break;
        }
      }
    } else {
      const pending = Array.from(this.flows.values()).filter((r) => r.status === 'pending');
      if (pending.length === 1) {
        matched = pending[0];
      }
    }

    if (!matched) {
      const html = renderCallbackHtml(
        false,
        'No active sign-in flow matched this callback. Return to Eidolon for Hermes and try again.',
      );
      res.writeHead(400, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(html)),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return true;
    }

    this.completeFlowFromUrl(matched, reqUrl, res);
    return true;
  }

  pollFlow(flowId: string): PkcePollResult {
    const record = this.flows.get(flowId);
    if (!record || record.status === 'expired') {
      return { status: 'expired' };
    }
    if (record.status === 'pending') {
      return { status: 'pending' };
    }
    const result: {
      status: PkceFlowStatus;
      code?: string;
      state?: string;
      error?: string;
    } = { status: 'complete' };
    if (record.code !== undefined) {
      result.code = record.code;
    }
    if (record.state !== undefined) {
      result.state = record.state;
    }
    if (record.error !== undefined) {
      result.error = record.error;
    }
    return result;
  }

  cancelFlow(flowId: string): boolean {
    const record = this.flows.get(flowId);
    if (!record) {
      return false;
    }
    this.flows.delete(flowId);
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = null;
    }
    const serverToClose = record.server;
    record.server = null;
    void closeServerQuietly(serverToClose);
    return true;
  }

  async closeAll(): Promise<void> {
    const servers: Array<Promise<void>> = [];
    for (const record of this.flows.values()) {
      if (record.timer) {
        clearTimeout(record.timer);
        record.timer = null;
      }
      if (record.server) {
        servers.push(closeServerQuietly(record.server));
        record.server = null;
      }
    }
    this.flows.clear();
    await Promise.all(servers);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLoopbackHostPort(hostHeader: string | undefined): number | undefined {
  if (!hostHeader) return undefined;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return undefined;
    }
    const portNum = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : undefined;
  } catch {
    return undefined;
  }
}

export function createPkceLoopbackMiddleware(broker: PkceLoopbackBroker): RelayMiddleware {
  return (req: IncomingMessage, res: ServerResponse, next: RelayNextFn): void => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?', 1)[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (pathname === CALLBACK_PATH && method === 'GET') {
      broker.handleSharedCallback(req, res);
      return;
    }

    if (pathname === '/api/relay/pkce/start' && method === 'POST') {
      void (async () => {
        try {
          const body = await readJsonBody(req);
          if (!isPlainRecord(body)) {
            throw new RelayValidationError('Request body must be a JSON object');
          }
          const callbackPort = parseLoopbackHostPort(req.headers.host);
          const result = await broker.startFlow({
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
            codeChallenge: typeof body.codeChallenge === 'string' ? body.codeChallenge : '',
            state: typeof body.state === 'string' ? body.state : '',
            callbackPort,
          });
          sendJson(res, 200, result);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to start PKCE flow';
          const status = err instanceof RelayValidationError ? 400 : 500;
          sendJson(res, status, { error: 'pkce_start_failed', detail: message });
        }
      })();
      return;
    }

    if (pathname.startsWith('/api/relay/pkce/poll/') && method === 'GET') {
      const encodedId = pathname.slice('/api/relay/pkce/poll/'.length);
      let flowId: string;
      try {
        flowId = decodeURIComponent(encodedId);
      } catch {
        sendJson(res, 400, { error: 'invalid_flow_id', detail: 'Malformed flowId' });
        return;
      }
      if (!flowId || flowId.includes('/')) {
        sendJson(res, 400, { error: 'invalid_flow_id', detail: 'Invalid flowId' });
        return;
      }
      sendJson(res, 200, broker.pollFlow(flowId));
      return;
    }

    if (pathname.startsWith('/api/relay/pkce/') && method === 'DELETE') {
      const encodedId = pathname.slice('/api/relay/pkce/'.length);
      let flowId: string;
      try {
        flowId = decodeURIComponent(encodedId);
      } catch {
        sendJson(res, 400, { error: 'invalid_flow_id', detail: 'Malformed flowId' });
        return;
      }
      if (!flowId || flowId.includes('/')) {
        sendJson(res, 400, { error: 'invalid_flow_id', detail: 'Invalid flowId' });
        return;
      }
      const deleted = broker.cancelFlow(flowId);
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    next();
  };
}
