# Eidolon for Hermes (Web App)

> *Not affiliated with or endorsed by Nous Research.*

TypeScript web application companion for self-hosted **Hermes Agent** servers (`hermes webapp`), built with React 19, TypeScript, Tailwind CSS v4, Nanostores, Dexie IndexedDB, and the Muse 5-canvas design system.

## Features

- **4 Built-In Offline Demo Worlds:** Try *Hermes Home Ops*, *Eidolon Strategy & Science*, *The Lim & Creative Studio*, and *Eidolon Inner Circle* immediately with zero server setup.
- **Dual-Mode Connectivity:**
  - **Static Cloud PWA (`dist/`):** Deployable to Firebase Hosting (`hermes-eidolon-app`), connecting directly to HTTPS-fronted Hermes servers.
  - **Optional Local Relay (`pnpm dev` / `pnpm start` / Docker):** Serves the SPA alongside a local HTTP + WebSocket relay and RFC 8252 `127.0.0.1` PKCE callback listener for zero-config connections to unmodified LAN/Tailscale `hermes webapp` servers.
- **Adaptive Muse UI:** Scales from mobile (`< 768px`) to tablet (`768px–1199px`) and desktop (`>= 1200px`) across 5 canvases (OLED Black, Midnight, Graphite, Warm Paper, Pure White) and 3 font stacks.
- **Full Companion Suite:** Multi-companion streaming chat, live turn controls (`Steer`, `Interrupt after tool`, `Queue`), Multi-Agent Group Rooms, Companion Soul/Memory/Skills/Usage, Kanban Boards, Schedules & Routine Inbox, Media Library, Global Search, Activity & Attention, and Hands-Free Voice.

## Quick Start

```bash
pnpm install
pnpm run dev
```

Open `http://127.0.0.1:5173` and choose **Try Demo Mode** or connect to your `hermes webapp` server.

### Production Build & Self-Hosting (Local)

```bash
npm run build
npm run start
# Open http://127.0.0.1:4173
```

Or run locally with Docker Compose:

```bash
docker compose up --build -d
# Open http://127.0.0.1:4173
```

### Configuration & Environment Variables

All Hermes server URLs, credentials, themes, and spend budgets are configured in the browser UI. The Node static + relay server accepts only these runtime environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (`docker-compose.yml` sets `0.0.0.0` inside the container while publishing `127.0.0.1:4173:4173` on the host) |
| `PORT` | `4173` | Listening port for the SPA, HTTP/WS relay (`/api/relay/:serverId/*`), and PKCE `/auth/callback` |
| `HERMES_STATIC_ONLY` | unset | Set to `1` (`npm run dev:static`) to disable the Vite relay plugin and test pure static cloud PWA mode |

### Running in a Remote Docker Compose Stack

When deploying `hermes-eidolon-app` on a remote VPS or homelab:

1. **Keep port `4173` bound to loopback (`127.0.0.1:4173:4173`)**: Never expose the relay directly on a public IP. Front it with **Tailscale Serve**, **Caddy/Nginx with HTTPS + authentication**, or **Cloudflare Access** (with WebSocket upgrades enabled).
   - **Tailscale Serve example:**
     ```bash
     tailscale serve --bg http://127.0.0.1:4173
     ```
   - **Caddy example:**
     ```caddyfile
     app.example.com {
         reverse_proxy 127.0.0.1:4173
     }
     ```
2. **Use HTTPS off-localhost:** Browser Web Crypto (`AES-GCM` token vault), WebAuthn Passkeys, Web Speech Voice, and PWA install require a secure context (`http://127.0.0.1`, `http://localhost`, or `https://...`), not plain `http://<LAN-IP>:4173`.
3. **Authentication on a remote host:** **Password** and **Session Token (`X-Hermes-Session-Token`)** work directly over HTTPS. Because `hermes webapp` requires RFC 8252 `http://127.0.0.1:<port>/auth/callback` for Browser SSO (PKCE), automatic 1-click PKCE callback requires reaching the relay on `127.0.0.1` (locally or via `ssh -L 4173:127.0.0.1:4173 <host>`).
4. **Co-located Hermes server:** If `hermes webapp` runs on the same Docker host, connect via your Tailscale `https://*.ts.net` URL or `http://host.docker.internal:9120` (add `extra_hosts: ["host.docker.internal:host-gateway"]` in `docker-compose.yml` on Linux).

### Static Cloud PWA Mode (Firebase Hosting)

```bash
cp .firebaserc.example .firebaserc
# Edit .firebaserc with your Firebase project ID
pnpm run build
firebase deploy --only hosting:hermes-eidolon-app
```

## Verification

```bash
pnpm run check       # Typecheck (client + server), Oxlint, and Vitest suite
pnpm run test:e2e    # Playwright desktop & mobile E2E tests
```

## License

MIT — see [LICENSE](./LICENSE).
