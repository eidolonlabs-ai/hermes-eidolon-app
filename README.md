# Eidolon for Hermes (Web App)

> *Not affiliated with or endorsed by Nous Research.*

**A private, self-hosted web app and PWA for your Hermes AI agents.**

TypeScript web application companion for self-hosted [**Hermes Agent**](https://github.com/NousResearch/hermes-agent) servers (`hermes webapp`) by Nous Research — built with React 19, TypeScript, Tailwind CSS v4, Nanostores, Dexie IndexedDB, and the adaptive Muse design system.

[![CI](https://github.com/eidolonlabs-ai/hermes-eidolon-app/actions/workflows/ci.yml/badge.svg)](https://github.com/eidolonlabs-ai/hermes-eidolon-app/actions/workflows/ci.yml)
[![Website](https://img.shields.io/badge/Website-hermes.eidolonlabs.ai-7c3aed)](https://hermes.eidolonlabs.ai)
[![Setup Guides](https://img.shields.io/badge/Setup_Guides-Home_%26_VPS-f59e0b)](https://hermes.eidolonlabs.ai/setup)
[![Discord](https://img.shields.io/badge/Discord-Join_Community-5865F2)](https://discord.gg/9dkRd8mfhC)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)

## Screenshots

<p align="center">
  <img src="docs/screenshots/desktop-chat-approval.jpg" width="800" alt="Eidolon for Hermes desktop three-column workspace with inline ZFS snapshot approval card">
</p>

| Agent Profile (Soul & Memory) | Live Kanban Work Board |
| :---: | :---: |
| <img src="docs/screenshots/desktop-companion-profile.jpg" width="390" alt="Agent profile inspector showing SOUL.md, Memory, Skills, Model, and Usage"> | <img src="docs/screenshots/desktop-kanban-swimlanes.jpg" width="390" alt="Work Hub Kanban swimlanes board"> |

| Multi-Agent Room (Light Theme) | Responsive Mobile PWA |
| :---: | :---: |
| <img src="docs/screenshots/desktop-light-theme.jpg" width="390" alt="Multi-agent group room in Mist Chalk light theme"> | <img src="docs/screenshots/mobile-chats-hub.jpg" width="190" alt="Mobile Chats hub with bottom tab navigation"> |

## Highlights

- **4 Built-In Offline Demo Worlds:** No server yet? Click **Try Demo Mode** on the welcome screen to explore *Hermes Home Ops*, *Eidolon Strategy & Science*, *The Lim & Creative Studio*, and *Eidolon Inner Circle* immediately with zero server setup.
- **Full Agent Workspace:** Real-time streaming chat over REST + WebSocket (`hermes-gateway-v1` JSON-RPC 2.0), live turn controls (`Steer`, `Interrupt after tool`, `Queue`), inline approvals, Multi-Agent Group Rooms, Agent Soul/Memory/Skills/Curator/Usage, Kanban Boards, Schedules & Routine Inbox, Media Library, Global Search, and Hands-Free Voice.
- **Adaptive Muse UI:** Scales cleanly from mobile PWA (`< 768px`) to tablet (`768px–1199px`) and 3-column desktop (`>= 1200px`) across 5 canvases (OLED Black, Deep Slate, Graphite, Mist Chalk / Warm Paper, Pure White) and 3 font stacks.
- **Privacy-First & Multi-Server Isolated:** Per-server tokens are encrypted at rest in IndexedDB via Web Crypto `AES-GCM` with a non-extractable key; all 12 IndexedDB tables are strictly tenant-isolated via `TenantGuard`; initial `/api/status` discovery is anonymous with post-login TOFU `install_id` pinning; assistant output is sanitized with DOMPurify and guarded by `RemoteContentPolicy`; optional WebAuthn/PIN App Lock.
- **Dual-Mode Connectivity:** Run locally or in Docker with the built-in Node HTTP/WS relay for zero-config LAN/Tailscale connections, or deploy `dist/` as a pure static cloud PWA.

## Which Mode Should I Use?

| Mode | Best For | How It Connects |
| :--- | :--- | :--- |
| **Local Relay** (`pnpm dev`, `pnpm start`, or Docker Compose) | Connecting to an unmodified `hermes webapp` server on `127.0.0.1`, LAN, or Tailscale | Serves the SPA + a local loopback HTTP/WS relay and RFC 8252 `127.0.0.1` PKCE callback listener — no CORS tweaks needed on your Hermes server. |
| **Static Cloud PWA** (`dist/` on Firebase Hosting, Cloudflare Pages, Vercel, Nginx) | Hosting the frontend on any static CDN | Connects directly from the browser to an HTTPS-fronted Hermes server (requires CORS + WebSocket `Origin` headers on your reverse proxy). |

## Quick Start

### Prerequisites

- **Node.js 22+** and **pnpm 12+** (`corepack enable` or `npm install -g pnpm@12.15.0`) — or **Docker** with Docker Compose

### Run Locally (Development)

```bash
git clone https://github.com/eidolonlabs-ai/hermes-eidolon-app.git
cd hermes-eidolon-app
pnpm install
pnpm run dev
```

Open `http://127.0.0.1:5173` and choose **Try Demo Mode** or enter your `hermes webapp` server address.

### Self-Host Locally (Production Node)

```bash
pnpm install
pnpm run build
pnpm run start
# Open http://127.0.0.1:4173
```

### Self-Host with Docker Compose

```bash
docker compose up --build -d
# Open http://127.0.0.1:4173
```

The container exposes a `/healthz` healthcheck endpoint and binds host port `127.0.0.1:4173:4173` by default.

## Connecting to Your Own Hermes Server

Ready to connect to a live backend? Follow our step-by-step setup guides for running Hermes Agent on **Mac/Linux/Homelab** or 24/7 cloud servers (**Hetzner**, **DigitalOcean**, **Vultr**, **Linode**, **AWS Lightsail**, **Oracle Cloud Free Tier**):

- **[Step-by-Step Setup Guides →](https://hermes.eidolonlabs.ai/setup)**

Supported authentication methods: **Browser SSO (PKCE)**, **Password**, **Session Token (`X-Hermes-Session-Token`)**, and **No Auth** (for trusted private networks), plus optional **Custom Proxy Headers** (e.g. Cloudflare Access) and OS-managed **mTLS client certificates**.

### Running in a Remote Docker Compose Stack (VPS / Homelab)

1. **Keep port `4173` bound to loopback (`127.0.0.1:4173:4173`):** Never expose the relay directly on a public IP. Front it with **Tailscale Serve**, **Caddy/Nginx with HTTPS + authentication**, or **Cloudflare Access** (with WebSocket upgrades enabled).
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

### Static Cloud PWA Mode (Firebase Hosting / Any Static Host)

Build `dist/` with `pnpm run build` and deploy to any static host. For Firebase Hosting:

```bash
cp .firebaserc.example .firebaserc
# Edit .firebaserc with your Firebase project ID
pnpm run build
firebase deploy --only hosting:hermes-eidolon-app
```

When connecting from a static PWA without the local relay, configure your reverse proxy in front of `hermes webapp` to allow your web app's origin and rewrite the WebSocket `Origin` header (see the in-app **Server Security** dialog for a copyable Caddy snippet).

## Configuration & Environment Variables

All Hermes server URLs, credentials, themes, and spend budgets are configured in the browser UI. The Node static + relay server accepts only these runtime environment variables:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind address (`docker-compose.yml` sets `0.0.0.0` inside the container while publishing `127.0.0.1:4173:4173` on the host) |
| `PORT` | `4173` | Listening port for the SPA, `/healthz`, HTTP/WS relay (`/api/relay/:serverId/*`), and PKCE `/auth/callback` |
| `HERMES_STATIC_ONLY` | unset | Set to `1` (`pnpm run dev:static`) to disable the Vite relay plugin and test pure static cloud PWA mode |

## Verification

```bash
pnpm run check       # Typecheck (client + server), Oxlint, and Vitest unit suite
pnpm run build       # Production SPA (dist/) + local relay server (dist-server/)
pnpm run test:e2e    # Playwright desktop & mobile E2E tests
```

## Companion Projects

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) — Open-source self-hosted AI agent backend by Nous Research
- [Eidolon for Hermes (iOS & iPadOS)](https://github.com/eidolonlabs-ai/hermes-eidolon-ios) — Native SwiftUI iPhone & iPad companion app
- [Eidolon for Hermes (Android)](https://github.com/eidolonlabs-ai/hermes-eidolon-android) — Native Kotlin & Jetpack Compose Android companion app
- [Eidolon for Hermes Website & Setup Guides](https://hermes.eidolonlabs.ai) — Documentation, FAQ, and setup guides

## Contributing, Security & Community

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines and PR expectations.
- See [SECURITY.md](SECURITY.md) for our security architecture and reporting vulnerabilities privately.
- Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Trademark & Non-Affiliation

Hermes Agent is created by [Nous Research](https://github.com/NousResearch/hermes-agent). *Hermes* is a trademark of Nous Research; this project is an independent companion app by Eidolon Labs and is not affiliated with or endorsed by Nous Research.

## License

Licensed under the [MIT License](LICENSE).
