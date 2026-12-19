import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

const RELAY_PREFIX = '/api/relay/';
const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_WS_PAYLOAD_BYTES = 384 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000;

const SERVER_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const BLOCKED_METADATA_HOSTS = new Set<string>([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '[::ffff:169.254.169.254]',
  '[::ffff:a9fe:a9fe]',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  '[fd00:ec2::254]',
  'fd00:ec2::254',
]);

const RESERVED_CUSTOM_HEADERS = new Set<string>([
  'authorization',
  'cookie',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'x-hermes-session-token',
]);

const HOP_BY_HOP_HEADERS = new Set<string>([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const DROP_REQUEST_HEADERS = new Set<string>([
  ...HOP_BY_HOP_HEADERS,
  'origin',
  'referer',
  'cookie',
  'host',
  'forwarded',
  'x-real-ip',
]);

const KEEP_RESPONSE_HEADERS = new Set<string>([
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'vary',
  'retry-after',
]);

const RESPONSE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': 'sandbox',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

export interface RelayTargetInput {
  readonly serverId: string;
  readonly baseUrl: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
  readonly inheritCookiesFrom?: string;
}

export interface RegisteredRelayTarget {
  readonly serverId: string;
  readonly baseUrl: string;
  readonly origin: string;
  readonly customHeaders: Readonly<Record<string, string>>;
  /** Isolated server-side upstream cookie jar (never forwarded to browser or other targets). */
  readonly upstreamCookies: Map<string, string>;
}

export class RelayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayValidationError';
  }
}

export function validateTargetUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new RelayValidationError('Target baseUrl must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RelayValidationError('Target baseUrl is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RelayValidationError(`Unsupported target scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new RelayValidationError('Target baseUrl must not embed credentials');
  }
  const host = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new RelayValidationError(`Target host is blocked: ${host}`);
  }
  return parsed;
}

export function validateCustomHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key || !HEADER_NAME_PATTERN.test(key)) {
      throw new RelayValidationError(`Invalid header name: ${rawKey}`);
    }
    const lower = key.toLowerCase();
    if (RESERVED_CUSTOM_HEADERS.has(lower) || lower.startsWith('sec-websocket-')) {
      throw new RelayValidationError(`Reserved header is not allowed: ${key}`);
    }
    if (typeof rawValue !== 'string' || /[\r\n]/.test(rawValue)) {
      throw new RelayValidationError(`Invalid header value for ${key}`);
    }
    result[key] = rawValue.trim();
  }
  return result;
}

export class RelayTargetRegistry {
  private readonly targets = new Map<string, RegisteredRelayTarget>();
  private readonly onRemoveListeners = new Set<(serverId: string) => void>();

  register(input: RelayTargetInput): RegisteredRelayTarget {
    const serverId = typeof input.serverId === 'string' ? input.serverId.trim() : '';
    if (!SERVER_ID_PATTERN.test(serverId)) {
      throw new RelayValidationError('Invalid serverId');
    }
    const parsed = validateTargetUrl(typeof input.baseUrl === 'string' ? input.baseUrl : '');
    const customHeaders = validateCustomHeaders(input.customHeaders);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    const baseUrl = `${parsed.origin}${normalizedPath}`;

    const previous = this.targets.get(serverId);
    const upstreamCookies = new Map<string, string>();
    if (previous && previous.baseUrl === baseUrl) {
      for (const [k, v] of previous.upstreamCookies) {
        upstreamCookies.set(k, v);
      }
    }
    if (typeof input.inheritCookiesFrom === 'string' && input.inheritCookiesFrom.trim()) {
      const source = this.targets.get(input.inheritCookiesFrom.trim());
      if (source && source.baseUrl === baseUrl) {
        for (const [k, v] of source.upstreamCookies) {
          upstreamCookies.set(k, v);
        }
      }
    }

    const entry: RegisteredRelayTarget = {
      serverId,
      baseUrl,
      origin: parsed.origin,
      customHeaders,
      upstreamCookies,
    };
    this.targets.set(serverId, entry);
    if (previous && previous.baseUrl !== entry.baseUrl) {
      this.notifyRemoved(serverId);
    }
    return entry;
  }

  get(serverId: string): RegisteredRelayTarget | undefined {
    return this.targets.get(serverId);
  }

  delete(serverId: string): boolean {
    const deleted = this.targets.delete(serverId);
    if (deleted) {
      this.notifyRemoved(serverId);
    }
    return deleted;
  }

  list(): RegisteredRelayTarget[] {
    return Array.from(this.targets.values());
  }

  clear(): void {
    const ids = Array.from(this.targets.keys());
    this.targets.clear();
    for (const id of ids) {
      this.notifyRemoved(id);
    }
  }

  onRemove(listener: (serverId: string) => void): () => void {
    this.onRemoveListeners.add(listener);
    return () => {
      this.onRemoveListeners.delete(listener);
    };
  }

  private notifyRemoved(serverId: string): void {
    for (const listener of this.onRemoveListeners) {
      listener(serverId);
    }
  }
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new RelayValidationError('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new RelayValidationError('Malformed JSON body');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainRecord(value)) {
    throw new RelayValidationError('customHeaders must be an object of string values');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') {
      throw new RelayValidationError(`Header value for ${k} must be a string`);
    }
    out[k] = v;
  }
  return out;
}

function sanitizeCloseCode(code: number | undefined): number {
  if (code === undefined) {
    return 1011;
  }
  if (
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return 1011;
}

function normalizeDotSegments(pathname: string): string {
  const segments = pathname.split('/').slice(1);
  const kept: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? '';
    const lower = seg.toLowerCase();
    if (lower === '..' || lower === '.%2e' || lower === '%2e.' || lower === '%2e%2e') {
      kept.pop();
    } else if (lower !== '.' && lower !== '%2e') {
      kept.push(seg);
      continue;
    }
    if (i === segments.length - 1) {
      kept.push('');
    }
  }
  return `/${kept.join('/')}`;
}

function hasUnsafeLocationChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(value);
}

function rewriteRedirectLocation(
  rawLocation: string,
  target: RegisteredRelayTarget,
): string | null {
  let relative = rawLocation;
  if (relative === target.baseUrl || relative.startsWith(`${target.baseUrl}/`)) {
    relative = relative.slice(target.baseUrl.length) || '/';
  } else if (relative === target.origin || relative.startsWith(`${target.origin}/`)) {
    relative = relative.slice(target.origin.length) || '/';
  }
  if (
    !relative.startsWith('/') ||
    relative.startsWith('//') ||
    relative.includes('\\') ||
    hasUnsafeLocationChar(relative)
  ) {
    return null;
  }
  const queryIdx = relative.indexOf('?');
  const hashIdx = relative.indexOf('#');
  const cut =
    queryIdx >= 0 && hashIdx >= 0
      ? Math.min(queryIdx, hashIdx)
      : Math.max(queryIdx, hashIdx);
  const pathPart = cut >= 0 ? relative.slice(0, cut) : relative;
  const suffix = cut >= 0 ? relative.slice(cut) : '';
  return `${RELAY_PREFIX}${encodeURIComponent(target.serverId)}${normalizeDotSegments(pathPart)}${suffix}`;
}

function parseConnectionHeaderTokens(headers: IncomingHttpHeaders): Set<string> {
  const tokens = new Set<string>();
  const raw = headers.connection;
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of values) {
    for (const part of entry.split(',')) {
      const token = part.trim().toLowerCase();
      if (token) {
        tokens.add(token);
      }
    }
  }
  return tokens;
}

function buildUpstreamHttpHeaders(
  incoming: IncomingHttpHeaders,
  target: RegisteredRelayTarget,
): Record<string, string | string[]> {
  const connectionTokens = parseConnectionHeaderTokens(incoming);
  const out: Record<string, string | string[]> = {};

  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) {
      continue;
    }
    const lower = rawKey.toLowerCase();
    if (
      DROP_REQUEST_HEADERS.has(lower) ||
      connectionTokens.has(lower) ||
      lower.startsWith('x-forwarded-') ||
      lower.startsWith('sec-fetch-')
    ) {
      continue;
    }
    out[lower] = value;
  }

  for (const [key, value] of Object.entries(target.customHeaders)) {
    out[key.toLowerCase()] = value;
  }

  if (target.upstreamCookies.size > 0) {
    const cookiePairs: string[] = [];
    for (const [name, val] of target.upstreamCookies) {
      cookiePairs.push(`${name}=${val}`);
    }
    out.cookie = cookiePairs.join('; ');
  }

  return out;
}

function absorbUpstreamSetCookies(
  upstreamHeaders: IncomingHttpHeaders,
  target: RegisteredRelayTarget,
): void {
  const raw = upstreamHeaders['set-cookie'];
  if (!raw) return;
  const list = Array.isArray(raw) ? raw : [raw];
  for (const header of list) {
    const parts = header.split(';').map((p) => p.trim());
    const first = parts[0];
    if (!first) continue;
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    const val = first.slice(eqIdx + 1).trim();
    const maxAgeZero = parts.some((p) => /^max-age\s*=\s*0$/i.test(p));
    if (!val || maxAgeZero) {
      target.upstreamCookies.delete(name);
    } else {
      target.upstreamCookies.set(name, val);
    }
  }
}

function buildSanitizedResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  target: RegisteredRelayTarget,
): { headers: Record<string, string | string[]>; redirectInvalid: boolean } {
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) {
      continue;
    }
    const lower = rawKey.toLowerCase();
    if (KEEP_RESPONSE_HEADERS.has(lower)) {
      out[lower] = value;
    }
  }

  const rawLocation = upstreamHeaders.location;
  const locationValue = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
  if (locationValue !== undefined) {
    const rewritten = rewriteRedirectLocation(locationValue, target);
    if (rewritten === null) {
      return { headers: out, redirectInvalid: true };
    }
    out.location = rewritten;
  }

  for (const [key, value] of Object.entries(RESPONSE_SECURITY_HEADERS)) {
    out[key] = value;
  }
  return { headers: out, redirectInvalid: false };
}

interface ParsedRelayRoute {
  readonly serverId: string;
  readonly upstreamPathAndQuery: string;
}

function parseRelayRoute(rawUrl: string): ParsedRelayRoute | null {
  if (!rawUrl.startsWith(RELAY_PREFIX)) {
    return null;
  }
  const withoutPrefix = rawUrl.slice(RELAY_PREFIX.length);
  const queryIndex = withoutPrefix.indexOf('?');
  const pathPart = queryIndex >= 0 ? withoutPrefix.slice(0, queryIndex) : withoutPrefix;
  const queryPart = queryIndex >= 0 ? withoutPrefix.slice(queryIndex) : '';

  const slashIndex = pathPart.indexOf('/');
  const encodedServerId = slashIndex >= 0 ? pathPart.slice(0, slashIndex) : pathPart;
  const restPath = slashIndex >= 0 ? pathPart.slice(slashIndex) : '/';

  let serverId: string;
  try {
    serverId = decodeURIComponent(encodedServerId);
  } catch {
    return null;
  }
  if (!serverId || serverId === 'targets' || serverId === 'pkce') {
    return null;
  }
  if (!restPath.startsWith('/') || restPath.startsWith('//') || restPath.startsWith(RELAY_PREFIX)) {
    return null;
  }

  return {
    serverId,
    upstreamPathAndQuery: `${restPath}${queryPart}`,
  };
}

function proxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: RegisteredRelayTarget,
  upstreamPathAndQuery: string,
): void {
  const upstreamUrl = new URL(`${target.baseUrl}${upstreamPathAndQuery}`);
  const transport = upstreamUrl.protocol === 'https:' ? https : http;
  const headers = buildUpstreamHttpHeaders(req.headers, target);
  const method = (req.method ?? 'GET').toUpperCase();

  const upstreamReq = transport.request(
    upstreamUrl,
    {
      method,
      headers,
      timeout: UPSTREAM_CONNECT_TIMEOUT_MS,
    },
    (upstreamRes) => {
      absorbUpstreamSetCookies(upstreamRes.headers, target);
      const { headers: outHeaders, redirectInvalid } = buildSanitizedResponseHeaders(
        upstreamRes.headers,
        target,
      );
      if (redirectInvalid) {
        upstreamRes.resume();
        sendJson(
          res,
          502,
          { error: 'relay_redirect', detail: 'Upstream redirected outside its origin' },
          RESPONSE_SECURITY_HEADERS,
        );
        return;
      }
      res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('Upstream request timed out'));
  });

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(
        res,
        502,
        { error: 'relay_unreachable', detail: err.message || 'Upstream unreachable' },
        RESPONSE_SECURITY_HEADERS,
      );
    } else {
      res.destroy(err);
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });

  const hasBody =
    (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') ||
    req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');

  if (hasBody) {
    req.pipe(upstreamReq);
  } else {
    upstreamReq.end();
  }
}

export type RelayNextFn = (err?: unknown) => void;

export type RelayMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: RelayNextFn,
) => void;

export function createRelayMiddleware(registry: RelayTargetRegistry): RelayMiddleware {
  return (req: IncomingMessage, res: ServerResponse, next: RelayNextFn): void => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?', 1)[0] ?? '/';
    const method = (req.method ?? 'GET').toUpperCase();

    if (pathname === '/api/relay-capabilities' && method === 'GET') {
      sendJson(res, 200, { ok: true, relay: true, pkceLoopback: true });
      return;
    }

    if (pathname === '/api/relay/targets' && method === 'POST') {
      void (async () => {
        try {
          const body = await readJsonBody(req);
          if (!isPlainRecord(body)) {
            throw new RelayValidationError('Request body must be a JSON object');
          }
          const serverId = typeof body.serverId === 'string' ? body.serverId : '';
          const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl : '';
          const customHeaders = extractStringRecord(body.customHeaders);
          const inheritCookiesFrom =
            typeof body.inheritCookiesFrom === 'string' ? body.inheritCookiesFrom : undefined;
          const registered = registry.register({
            serverId,
            baseUrl,
            customHeaders,
            inheritCookiesFrom,
          });
          sendJson(res, 200, {
            ok: true,
            serverId: registered.serverId,
            baseUrl: registered.baseUrl,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid relay target';
          sendJson(res, 400, { error: 'invalid_target', detail: message });
        }
      })();
      return;
    }

    if (pathname.startsWith('/api/relay/targets/') && method === 'DELETE') {
      const encodedId = pathname.slice('/api/relay/targets/'.length);
      let serverId: string;
      try {
        serverId = decodeURIComponent(encodedId);
      } catch {
        sendJson(res, 400, { error: 'invalid_target', detail: 'Malformed serverId' });
        return;
      }
      if (!serverId || serverId.includes('/')) {
        sendJson(res, 400, { error: 'invalid_target', detail: 'Invalid serverId' });
        return;
      }
      const deleted = registry.delete(serverId);
      sendJson(res, 200, { ok: true, deleted });
      return;
    }

    const parsedRoute = parseRelayRoute(rawUrl);
    if (!parsedRoute) {
      next();
      return;
    }

    const target = registry.get(parsedRoute.serverId);
    if (!target) {
      sendJson(
        res,
        404,
        { error: 'unknown_target', detail: `Relay target "${parsedRoute.serverId}" is not registered` },
        RESPONSE_SECURITY_HEADERS,
      );
      return;
    }

    proxyHttpRequest(req, res, target, parsedRoute.upstreamPathAndQuery);
  };
}

function parseOfferedProtocols(rawHeader: string | string[] | undefined): string[] {
  const joined = Array.isArray(rawHeader) ? rawHeader.join(',') : (rawHeader ?? '');
  return joined
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function writeRawUpgradeError(socket: Duplex, statusCode: number, statusText: string): void {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.destroy();
  }
}

export function attachRelayUpgradeHandler(
  server: http.Server | https.Server,
  registry: RelayTargetRegistry,
): () => void {
  const negotiatedProtocols = new WeakMap<IncomingMessage, string>();
  const activeSocketsByServer = new Map<string, Set<WebSocket>>();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (_protocols, request) => {
      const selected = negotiatedProtocols.get(request);
      return selected !== undefined && selected.length > 0 ? selected : false;
    },
  });

  const trackSocket = (serverId: string, ws: WebSocket): void => {
    let bucket = activeSocketsByServer.get(serverId);
    if (!bucket) {
      bucket = new Set<WebSocket>();
      activeSocketsByServer.set(serverId, bucket);
    }
    bucket.add(ws);
    ws.once('close', () => {
      bucket?.delete(ws);
      if (bucket && bucket.size === 0) {
        activeSocketsByServer.delete(serverId);
      }
    });
  };

  const unsubscribeRemove = registry.onRemove((serverId) => {
    const bucket = activeSocketsByServer.get(serverId);
    if (!bucket) {
      return;
    }
    for (const ws of bucket) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(4404, 'Relay target removed');
      }
    }
    activeSocketsByServer.delete(serverId);
  });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const rawUrl = req.url ?? '';
    const parsedRoute = parseRelayRoute(rawUrl);
    if (!parsedRoute) {
      return;
    }
    const upstreamPathOnly = parsedRoute.upstreamPathAndQuery.split('?', 1)[0] ?? '';
    if (!upstreamPathOnly.startsWith('/api/ws')) {
      writeRawUpgradeError(socket, 404, 'Not Found');
      return;
    }

    const target = registry.get(parsedRoute.serverId);
    if (!target) {
      writeRawUpgradeError(socket, 404, 'Not Found');
      return;
    }

    const targetHttpUrl = new URL(`${target.baseUrl}${parsedRoute.upstreamPathAndQuery}`);
    targetHttpUrl.protocol = targetHttpUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    const offeredProtocols = parseOfferedProtocols(req.headers['sec-websocket-protocol']);
    const upstreamHeaders: Record<string, string> = {
      ...target.customHeaders,
      Origin: target.origin,
    };

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.length > 0) {
      upstreamHeaders.Authorization = authHeader;
    }
    const sessionTokenHeader = req.headers['x-hermes-session-token'];
    if (typeof sessionTokenHeader === 'string' && sessionTokenHeader.length > 0) {
      upstreamHeaders['X-Hermes-Session-Token'] = sessionTokenHeader;
    }

    const upstreamWs = new WebSocket(targetHttpUrl.toString(), offeredProtocols, {
      headers: upstreamHeaders,
      handshakeTimeout: UPSTREAM_CONNECT_TIMEOUT_MS,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      perMessageDeflate: false,
    });

    // Buffer any early frames (such as `gateway.ready`) that arrive between
    // `upstreamWs` opening and `wss.handleUpgrade` completing so they are never dropped.
    let activeClientWs: WebSocket | null = null;
    const earlyUpstreamFrames: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
    upstreamWs.on('message', (data, isBinary) => {
      if (activeClientWs && activeClientWs.readyState === WebSocket.OPEN) {
        activeClientWs.send(data, { binary: isBinary });
      } else {
        earlyUpstreamFrames.push({ data, isBinary });
      }
    });

    let upgraded = false;

    const abortBeforeUpgrade = (statusCode: number, statusText: string): void => {
      if (upgraded) {
        return;
      }
      upgraded = true;
      writeRawUpgradeError(socket, statusCode, statusText);
      if (
        upstreamWs.readyState === WebSocket.CONNECTING ||
        upstreamWs.readyState === WebSocket.OPEN
      ) {
        upstreamWs.terminate();
      }
    };

    socket.once('close', () => {
      if (!upgraded) {
        upstreamWs.terminate();
      }
    });

    upstreamWs.once('unexpected-response', (_upstreamReq, upstreamRes) => {
      const code = upstreamRes.statusCode ?? 502;
      upstreamRes.resume();
      abortBeforeUpgrade(code, upstreamRes.statusMessage ?? 'Bad Gateway');
    });

    upstreamWs.once('error', () => {
      if (!upgraded) {
        abortBeforeUpgrade(502, 'Bad Gateway');
      }
    });

    upstreamWs.once('open', () => {
      if (upgraded || socket.destroyed) {
        upstreamWs.close(1000);
        return;
      }
      upgraded = true;
      if (upstreamWs.protocol) {
        negotiatedProtocols.set(req, upstreamWs.protocol);
      }

      wss.handleUpgrade(req, socket, head, (clientWs) => {
        trackSocket(target.serverId, clientWs);
        activeClientWs = clientWs;

        // Flush any early frames (e.g. `gateway.ready`) received before client upgrade completed
        for (const frame of earlyUpstreamFrames) {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(frame.data, { binary: frame.isBinary });
          }
        }
        earlyUpstreamFrames.length = 0;

        clientWs.on('message', (data, isBinary) => {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(data, { binary: isBinary });
          }
        });

        clientWs.on('close', (code, reason) => {
          if (
            upstreamWs.readyState === WebSocket.OPEN ||
            upstreamWs.readyState === WebSocket.CONNECTING
          ) {
            const sendCode = code === 1005 || code === 1006 ? 1000 : sanitizeCloseCode(code);
            upstreamWs.close(sendCode, reason.toString('utf8').slice(0, 123));
          }
        });

        upstreamWs.on('close', (code, reason) => {
          if (
            clientWs.readyState === WebSocket.OPEN ||
            clientWs.readyState === WebSocket.CONNECTING
          ) {
            clientWs.close(sanitizeCloseCode(code), reason.toString('utf8').slice(0, 123));
          }
        });

        clientWs.on('error', () => {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.close(1011);
          }
        });

        upstreamWs.on('error', () => {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.close(1011);
          }
        });
      });
    });
  };

  server.on('upgrade', onUpgrade);

  return () => {
    server.off('upgrade', onUpgrade);
    unsubscribeRemove();
    for (const bucket of activeSocketsByServer.values()) {
      for (const ws of bucket) {
        ws.terminate();
      }
    }
    activeSocketsByServer.clear();
    wss.close();
  };
}
