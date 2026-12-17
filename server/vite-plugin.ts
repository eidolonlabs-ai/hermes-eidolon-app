import http from 'node:http';
import https from 'node:https';
import type { Plugin } from 'vite';
import { PkceLoopbackBroker, createPkceLoopbackMiddleware } from './pkce-loopback.js';
import {
  RelayTargetRegistry,
  attachRelayUpgradeHandler,
  createRelayMiddleware,
} from './relay.js';

function isNodeHttpServer(value: unknown): value is http.Server | https.Server {
  return value instanceof http.Server || value instanceof https.Server;
}

export function hermesRelayVitePlugin(): Plugin {
  return {
    name: 'hermes-relay-vite-plugin',
    configureServer(server) {
      const registry = new RelayTargetRegistry();
      const pkceBroker = new PkceLoopbackBroker();
      const relayMiddleware = createRelayMiddleware(registry);
      const pkceMiddleware = createPkceLoopbackMiddleware(pkceBroker);

      server.middlewares.use(pkceMiddleware);
      server.middlewares.use(relayMiddleware);

      if (isNodeHttpServer(server.httpServer)) {
        const detachUpgrade = attachRelayUpgradeHandler(server.httpServer, registry);
        server.httpServer.once('close', () => {
          detachUpgrade();
          registry.clear();
          void pkceBroker.closeAll();
        });
      }
    },
    configurePreviewServer(server) {
      const registry = new RelayTargetRegistry();
      const pkceBroker = new PkceLoopbackBroker();
      const relayMiddleware = createRelayMiddleware(registry);
      const pkceMiddleware = createPkceLoopbackMiddleware(pkceBroker);

      server.middlewares.use(pkceMiddleware);
      server.middlewares.use(relayMiddleware);

      if (isNodeHttpServer(server.httpServer)) {
        const detachUpgrade = attachRelayUpgradeHandler(server.httpServer, registry);
        server.httpServer.once('close', () => {
          detachUpgrade();
          registry.clear();
          void pkceBroker.closeAll();
        });
      }
    },
  };
}
