import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PkceLoopbackBroker, createPkceLoopbackMiddleware } from './pkce-loopback.js';
import {
  RelayTargetRegistry,
  attachRelayUpgradeHandler,
  createRelayMiddleware,
  sendJson,
} from './relay.js';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function resolveSafeStaticPath(distDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\/+/, '');
  const resolved = path.resolve(distDir, relative);
  const rootWithSep = distDir.endsWith(path.sep) ? distDir : `${distDir}${path.sep}`;
  if (resolved !== distDir && !resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}

async function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  cacheControl: string,
): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      return false;
    }
    const headers: Record<string, string> = {
      'Content-Type': getMimeType(filePath),
      'Content-Length': String(stat.size),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': cacheControl,
    };
    res.writeHead(200, headers);
    if ((req.method ?? 'GET').toUpperCase() === 'HEAD') {
      res.end();
      return true;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.writableEnded) {
        res.destroy();
      }
    });
    stream.pipe(res);
    return true;
  } catch {
    return false;
  }
}

export interface RelayServerOptions {
  readonly distDir?: string;
  readonly pkceTtlMs?: number;
}

export interface RelayServerInstance {
  readonly server: http.Server;
  readonly registry: RelayTargetRegistry;
  readonly pkceBroker: PkceLoopbackBroker;
  close(): Promise<void>;
}

export function createRelayServer(options?: RelayServerOptions): RelayServerInstance {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(options?.distDir ?? path.resolve(currentDir, '../dist'));
  const registry = new RelayTargetRegistry();
  const pkceBroker = new PkceLoopbackBroker(
    options?.pkceTtlMs !== undefined ? { ttlMs: options.pkceTtlMs } : undefined,
  );
  const pkceMiddleware = createPkceLoopbackMiddleware(pkceBroker);
  const relayMiddleware = createRelayMiddleware(registry);

  const server = http.createServer((req, res) => {
    pkceMiddleware(req, res, () => {
      relayMiddleware(req, res, () => {
        void handleStaticRequest(req, res, distDir);
      });
    });
  });

  const detachUpgrade = attachRelayUpgradeHandler(server, registry);

  const close = async (): Promise<void> => {
    detachUpgrade();
    registry.clear();
    await pkceBroker.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  };

  return { server, registry, pkceBroker, close };
}

async function handleStaticRequest(
  req: IncomingMessage,
  res: ServerResponse,
  distDir: string,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const rawUrl = req.url ?? '/';
  const pathname = rawUrl.split('?', 1)[0] ?? '/';

  if (pathname === '/healthz') {
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('Method Not Allowed');
      return;
    }
    if (method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }
    sendJson(res, 200, { ok: true, service: 'hermes-eidolon-app' });
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'not_found', detail: 'Unknown API route' });
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, {
      Allow: 'GET, HEAD',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end('Method Not Allowed');
    return;
  }

  const candidate = resolveSafeStaticPath(distDir, pathname);
  if (candidate && pathname !== '/') {
    const isImmutableAsset = pathname.startsWith('/assets/');
    const cacheControl = isImmutableAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    const served = await serveFile(req, res, candidate, cacheControl);
    if (served) {
      return;
    }
  }

  const indexPath = path.join(distDir, 'index.html');
  const servedIndex = await serveFile(req, res, indexPath, 'no-cache');
  if (!servedIndex) {
    res.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end('dist/index.html not found. Run `pnpm build` first.');
  }
}

export async function startRelayServer(): Promise<RelayServerInstance> {
  const rawPort = process.env.PORT;
  const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 4173;
  const port = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 4173;
  const host = process.env.HOST ?? '127.0.0.1';

  const instance = createRelayServer();

  await new Promise<void>((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(port, host, () => {
      instance.server.off('error', reject);
      resolve();
    });
  });

  const shutdown = (): void => {
    void instance.close().finally(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return instance;
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  void startRelayServer()
    .then((instance) => {
      const addr = instance.server.address();
      if (addr && typeof addr === 'object') {
        const displayHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
        process.stdout.write(
          `Eidolon for Hermes listening on http://${displayHost}:${addr.port} (bound to ${addr.address})\n`,
        );
      }
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Failed to start Hermes relay server: ${message}\n`);
      process.exit(1);
    });
}
