import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachRelayToServer,
  createRelayServer as createArxRelayServer,
  startRelayServer as startArxRelayServer,
  type AttachedRelayHandle,
  type RelayServerInstance,
  type RelayServerOptions,
} from '@arx/relay';

export { attachRelayToServer, type AttachedRelayHandle, type RelayServerInstance, type RelayServerOptions };

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultDistDir = path.resolve(currentDir, '../dist');

export function createRelayServer(options?: RelayServerOptions): RelayServerInstance {
  return createArxRelayServer({
    distDir: options?.distDir ?? defaultDistDir,
    pkceTtlMs: options?.pkceTtlMs,
  });
}

export async function startRelayServer(options?: RelayServerOptions): Promise<RelayServerInstance> {
  return startArxRelayServer({
    distDir: options?.distDir ?? defaultDistDir,
    pkceTtlMs: options?.pkceTtlMs,
  });
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  void startRelayServer().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Failed to start Hermes relay server: ${message}\n`);
    process.exit(1);
  });
}
