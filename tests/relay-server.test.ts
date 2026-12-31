// @vitest-environment node
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createRelayServer, type RelayServerInstance } from '../server/index.js';

interface RecordedUpstreamRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface RecordedWsHandshake {
  url: string;
  origin: string | undefined;
  cookie: string | undefined;
  protocol: string | undefined;
  customHeader: string | string[] | undefined;
}

function listenOnLoopback(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Failed to get bound port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

function httpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('Hermes local relay & loopback PKCE server', () => {
  let upstreamServer: http.Server;
  let upstreamWss: WebSocketServer;
  let upstreamPort: number;
  let relayInstance: RelayServerInstance;
  let relayPort: number;

  let lastUpstreamReq: RecordedUpstreamRequest | null = null;
  let lastWsHandshake: RecordedWsHandshake | null = null;

  beforeAll(async () => {
    upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        lastUpstreamReq = {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
          body,
        };

        if (req.url === '/api/redirect-same') {
          res.writeHead(302, { Location: '/api/status?from=redirect' });
          res.end();
          return;
        }
        if (req.url === '/api/redirect-external') {
          res.writeHead(302, { Location: 'https://evil.example/phish' });
          res.end();
          return;
        }

        const payload = JSON.stringify({
          ok: true,
          echoedBody: body,
          receivedUrl: req.url,
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'inline',
          'Retry-After': '5',
          'Set-Cookie': 'upstream_secret=should_not_leak; HttpOnly',
          'Access-Control-Allow-Origin': '*',
          'X-Powered-By': 'mock-upstream',
        });
        res.end(payload);
      });
    });

    upstreamWss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => {
        if (protocols.has('hermes-gateway-v1')) {
          return 'hermes-gateway-v1';
        }
        return false;
      },
    });

    upstreamServer.on('upgrade', (req, socket, head) => {
      lastWsHandshake = {
        url: req.url ?? '',
        origin: req.headers.origin,
        cookie: req.headers.cookie,
        protocol: req.headers['sec-websocket-protocol'],
        customHeader: req.headers['cf-access-client-id'],
      };
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            ws.send(data, { binary: true });
            return;
          }
          const text = data.toString('utf8');
          if (text === 'trigger-close') {
            ws.close(4001, 'custom-close');
            return;
          }
          ws.send(`echo:${text}`);
        });
      });
    });

    upstreamPort = await listenOnLoopback(upstreamServer);

    relayInstance = createRelayServer({ pkceTtlMs: 30_000 });
    relayPort = await listenOnLoopback(relayInstance.server);
  });

  afterAll(async () => {
    await relayInstance.close();
    upstreamWss.close();
    await closeHttpServer(upstreamServer);
  });

  it('reports health on GET and HEAD /healthz', async () => {
    const getRes = await httpRequest({
      port: relayPort,
      path: '/healthz',
    });
    expect(getRes.statusCode).toBe(200);
    expect(JSON.parse(getRes.body)).toEqual({
      ok: true,
      service: 'hermes-eidolon-app',
    });

    const headRes = await httpRequest({
      port: relayPort,
      method: 'HEAD',
      path: '/healthz',
    });
    expect(headRes.statusCode).toBe(200);
    expect(headRes.body).toBe('');
  });

  it('reports relay capabilities on GET /api/relay-capabilities', async () => {
    const res = await httpRequest({
      port: relayPort,
      path: '/api/relay-capabilities',
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      ok: true,
      relay: true,
      pkceLoopback: true,
    });
  });

  it('validates target URLs, blocks cloud metadata IPs, and rejects reserved custom headers', async () => {
    const badSchemes = ['file:///etc/passwd', 'ftp://example.com', 'javascript:alert(1)'];
    for (const baseUrl of badSchemes) {
      const res = await httpRequest({
        port: relayPort,
        method: 'POST',
        path: '/api/relay/targets',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: 'bad-scheme', baseUrl }),
      });
      expect(res.statusCode).toBe(400);
    }

    const metadataUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::ffff:169.254.169.254]/',
    ];
    for (const baseUrl of metadataUrls) {
      const res = await httpRequest({
        port: relayPort,
        method: 'POST',
        path: '/api/relay/targets',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: 'ssrf-test', baseUrl }),
      });
      expect(res.statusCode).toBe(400);
    }

    const reservedHeaders = [
      'Authorization',
      'Cookie',
      'Host',
      'Content-Length',
      'Connection',
      'Transfer-Encoding',
      'Upgrade',
      'Sec-WebSocket-Protocol',
      'X-Hermes-Session-Token',
    ];
    for (const headerName of reservedHeaders) {
      const res = await httpRequest({
        port: relayPort,
        method: 'POST',
        path: '/api/relay/targets',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverId: 'reserved-hdr',
          baseUrl: `http://127.0.0.1:${upstreamPort}`,
          customHeaders: { [headerName]: 'forbidden' },
        }),
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('strips browser provenance/cookie headers, forwards allowed & custom headers, and enforces sandbox CSP', async () => {
    const registerRes = await httpRequest({
      port: relayPort,
      method: 'POST',
      path: '/api/relay/targets',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        customHeaders: {
          'CF-Access-Client-Id': 'client-id-123',
        },
      }),
    });
    expect(registerRes.statusCode).toBe(200);

    const payload = JSON.stringify({ hello: 'world' });
    const proxyRes = await httpRequest({
      port: relayPort,
      method: 'POST',
      path: '/api/relay/srv-1/api/sessions?limit=10',
      headers: {
        Origin: 'https://app.hermes.eidolonlabs.ai',
        Referer: 'https://app.hermes.eidolonlabs.ai/chat',
        Cookie: 'browser_session=secret_cookie',
        Forwarded: 'for=1.2.3.4',
        'X-Forwarded-For': '1.2.3.4',
        Authorization: 'Bearer token-abc',
        'X-Hermes-Session-Token': 'sess-xyz',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: payload,
    });

    expect(proxyRes.statusCode).toBe(200);
    expect(lastUpstreamReq).not.toBeNull();
    expect(lastUpstreamReq?.url).toBe('/api/sessions?limit=10');
    expect(lastUpstreamReq?.body).toBe(payload);

    // Stripped browser provenance & hop-by-hop headers
    expect(lastUpstreamReq?.headers.origin).toBeUndefined();
    expect(lastUpstreamReq?.headers.referer).toBeUndefined();
    expect(lastUpstreamReq?.headers.cookie).toBeUndefined();
    expect(lastUpstreamReq?.headers.forwarded).toBeUndefined();
    expect(lastUpstreamReq?.headers['x-forwarded-for']).toBeUndefined();

    // Forwarded auth, content, and registered custom headers
    expect(lastUpstreamReq?.headers.authorization).toBe('Bearer token-abc');
    expect(lastUpstreamReq?.headers['x-hermes-session-token']).toBe('sess-xyz');
    expect(lastUpstreamReq?.headers['content-type']).toBe('application/json');
    expect(lastUpstreamReq?.headers.accept).toBe('application/json');
    expect(lastUpstreamReq?.headers['cf-access-client-id']).toBe('client-id-123');

    // Response security headers enforced
    expect(proxyRes.headers['content-security-policy']).toBe('sandbox');
    expect(proxyRes.headers['x-content-type-options']).toBe('nosniff');
    expect(proxyRes.headers['cache-control']).toBe('no-store');

    // Safe body-describing headers kept; dangerous upstream headers stripped
    expect(proxyRes.headers['content-type']).toContain('application/json');
    expect(proxyRes.headers['content-disposition']).toBe('inline');
    expect(proxyRes.headers['retry-after']).toBe('5');
    expect(proxyRes.headers['set-cookie']).toBeUndefined();
    expect(proxyRes.headers['access-control-allow-origin']).toBeUndefined();
    expect(proxyRes.headers['x-powered-by']).toBeUndefined();

    // Same-origin redirect rewritten under relay; cross-origin redirect rejected
    const sameRedirect = await httpRequest({
      port: relayPort,
      path: '/api/relay/srv-1/api/redirect-same',
    });
    expect(sameRedirect.statusCode).toBe(302);
    expect(sameRedirect.headers.location).toBe('/api/relay/srv-1/api/status?from=redirect');

    const extRedirect = await httpRequest({
      port: relayPort,
      path: '/api/relay/srv-1/api/redirect-external',
    });
    expect(extRedirect.statusCode).toBe(502);
  });

  it('relays WebSocket frames bidirectionally, rewrites Origin, and forwards Sec-WebSocket-Protocol', async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${relayPort}/api/relay/srv-1/api/ws?profile=atlas`,
      ['hermes-gateway-v1', 'hermes-gateway-ticket.tok999'],
      {
        headers: {
          Origin: 'https://app.hermes.eidolonlabs.ai',
          Cookie: 'browser_cookie=should_strip',
        },
      },
    );

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    expect(ws.protocol).toBe('hermes-gateway-v1');
    expect(lastWsHandshake).not.toBeNull();
    expect(lastWsHandshake?.url).toBe('/api/ws?profile=atlas');
    expect(lastWsHandshake?.origin).toBe(`http://127.0.0.1:${upstreamPort}`);
    expect(lastWsHandshake?.cookie).toBeUndefined();
    expect(lastWsHandshake?.protocol).toContain('hermes-gateway-v1');
    expect(lastWsHandshake?.protocol).toContain('hermes-gateway-ticket.tok999');
    expect(lastWsHandshake?.customHeader).toBe('client-id-123');

    // Text frame relay
    const textReply = await new Promise<string>((resolve) => {
      ws.once('message', (data) => resolve(data.toString('utf8')));
      ws.send('ping-hermes');
    });
    expect(textReply).toBe('echo:ping-hermes');

    // Binary frame relay
    const binPayload = Buffer.from([1, 2, 3, 4]);
    const binReply = await new Promise<Buffer>((resolve) => {
      ws.once('message', (data) => resolve(Buffer.from(data as Buffer)));
      ws.send(binPayload);
    });
    expect(binReply.equals(binPayload)).toBe(true);

    // Close code propagation from upstream
    const closeInfo = await new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
      ws.send('trigger-close');
    });
    expect(closeInfo.code).toBe(4001);
    expect(closeInfo.reason).toBe('custom-close');

    // Deleting target removes it from registry
    const delRes = await httpRequest({
      port: relayPort,
      method: 'DELETE',
      path: '/api/relay/targets/srv-1',
    });
    expect(delRes.statusCode).toBe(200);
    expect(JSON.parse(delRes.body)).toEqual({ ok: true, deleted: true });

    const afterDelete = await httpRequest({
      port: relayPort,
      path: '/api/relay/srv-1/api/status',
    });
    expect(afterDelete.statusCode).toBe(404);
  });

  it('completes the loopback PKCE start, callback, poll, and delete lifecycle', async () => {
    const startRes = await httpRequest({
      port: relayPort,
      method: 'POST',
      path: '/api/relay/pkce/start',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        codeChallenge: 'challenge-xyz-123',
        state: 'state-abc-456',
      }),
    });
    expect(startRes.statusCode).toBe(200);

    const started = JSON.parse(startRes.body) as {
      flowId: string;
      authorizeUrl: string;
      redirectUri: string;
    };
    expect(started.flowId).toBeTruthy();
    expect(started.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);

    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.pathname).toBe('/auth/native/authorize');
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('code_challenge')).toBe('challenge-xyz-123');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(started.redirectUri);
    expect(authUrl.searchParams.get('state')).toBe('state-abc-456');

    // Poll before callback -> pending
    const pendingRes = await httpRequest({
      port: relayPort,
      path: `/api/relay/pkce/poll/${encodeURIComponent(started.flowId)}`,
    });
    expect(pendingRes.statusCode).toBe(200);
    expect(JSON.parse(pendingRes.body)).toEqual({ status: 'pending' });

    // Deliver callback to ephemeral loopback listener
    const callbackUrl = new URL(started.redirectUri);
    const cbRes = await httpRequest({
      port: Number(callbackUrl.port),
      path: `${callbackUrl.pathname}?code=auth-code-789&state=state-abc-456`,
    });
    expect(cbRes.statusCode).toBe(200);
    expect(cbRes.headers['content-type']).toContain('text/html');
    expect(cbRes.body).toContain('Signed in');
    expect(cbRes.body).toContain('window.close()');

    // Poll after callback -> complete with code & state
    const completeRes = await httpRequest({
      port: relayPort,
      path: `/api/relay/pkce/poll/${encodeURIComponent(started.flowId)}`,
    });
    expect(completeRes.statusCode).toBe(200);
    expect(JSON.parse(completeRes.body)).toEqual({
      status: 'complete',
      code: 'auth-code-789',
      state: 'state-abc-456',
    });

    // Delete flow -> subsequent poll reports expired
    const deleteRes = await httpRequest({
      port: relayPort,
      method: 'DELETE',
      path: `/api/relay/pkce/${encodeURIComponent(started.flowId)}`,
    });
    expect(deleteRes.statusCode).toBe(200);
    expect(JSON.parse(deleteRes.body)).toEqual({ ok: true, deleted: true });

    const expiredRes = await httpRequest({
      port: relayPort,
      path: `/api/relay/pkce/poll/${encodeURIComponent(started.flowId)}`,
    });
    expect(expiredRes.statusCode).toBe(200);
    expect(JSON.parse(expiredRes.body)).toEqual({ status: 'expired' });
  });
});
