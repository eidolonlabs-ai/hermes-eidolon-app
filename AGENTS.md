# Eidolon for Hermes (Web App) — Agent Guide

TypeScript web application companion for self-hosted **Hermes Agent** servers, providing feature parity with `hermes-eidolon-ios` and `hermes-eidolon-android` across mobile, tablet, and desktop viewports.

## Architecture Map

```
hermes-eidolon-app/
├── public/
│   ├── demo/               # 28 bundled JPEG demo assets (15 avatars + 13 media)
│   ├── icons/              # Brand and PWA icons
│   └── manifest.webmanifest
├── server/                 # Optional local Node HTTP/WS relay + RFC 8252 PKCE loopback broker
│   ├── relay.ts            # Target registry, SSRF/header sanitization, WS Origin rewrite
│   ├── pkce-loopback.ts    # Ephemeral 127.0.0.1 callback listener
│   ├── vite-plugin.ts      # Dev/preview Vite middleware plugin
│   └── index.ts            # Production static + relay server (dist-server/)
├── src/
│   ├── app/                # Root router, MuseShellLayout (1/2/3-col adaptive shell)
│   ├── components/ui/      # Accessible Radix-based Muse UI primitives (>= 44px touch targets)
│   ├── features/           # Feature slices (onboarding, chats, rooms, companions, work, library, search, attention, voice, settings)
│   ├── lib/
│   │   ├── db/             # 12-table Dexie IndexedDB + TenantGuard RLS + generation fencing
│   │   ├── demo/           # 4 offline Demo Worlds (catalog, seeder, transport)
│   │   ├── library/        # Media & link extraction from recent transcripts
│   │   ├── network/        # REST client, PKCE auth, multi-profile WS pool (hermes-gateway-v1)
│   │   ├── protocol/       # Wire DTOs and HermesAddressParser
│   │   ├── security/       # AES-GCM CredentialVault, WebAuthn/PIN AppLock, RemoteContentPolicy
│   │   ├── utils/          # Pure helpers (cn, formatting)
│   │   └── voice/          # Web Speech / Server-Voice TTS + Hands-Free Web Audio engine
│   ├── store/              # Feature-owned Nanostores + colocated actions
│   └── styles/             # Muse 5-canvas design tokens & Tailwind v4 entry
├── tests/                  # Vitest unit & integration suites
└── e2e/                    # Playwright desktop + mobile browser E2E suites
```

## Build, Lint & Test Commands

```bash
pnpm install
pnpm run dev           # Vite dev server + embedded local relay
pnpm run dev:static    # Pure static cloud PWA mode (no local relay)
pnpm run typecheck     # Strict client + server TypeScript check
pnpm run lint          # Oxlint strict static analysis
pnpm run test          # Vitest unit & integration tests
pnpm run check         # typecheck + lint + test
pnpm run build         # Production SPA (dist/) + relay server (dist-server/)
pnpm run test:e2e      # Playwright desktop & mobile E2E tests
```

## Non-Negotiable Invariants

- **Strict TypeScript:** `strict: true`, `noUncheckedIndexedAccess: true`, and `typescript/no-explicit-any: "error"`.
- **Server IDs are local:** `SavedServer.id` is a random local UUID (or demo preset ID) — never derived from `install_id` or server responses.
- **Tenant isolation:** Every read and write in the 12-table IndexedDB goes through `TenantGuard` with `ScopedTenantContext` (`serverId` + `generation`). Never bypass `TenantGuard`.
- **Identify before authenticating:** Initial `/api/status` probes must use `fetchStatusAnonymously` (`credentials: 'omit'`, zero auth headers, no 401 retry).
- **Message content is untrusted:** Sanitize all rendered HTML with DOMPurify, enforce `RemoteContentPolicy` for links (`http:`, `https:`, `mailto:` only) and external images (tap-to-load, `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, 25 MiB cap).
- **Relay security:** `server/relay.ts` must strip browser `Origin`, `Referer`, `Cookie`, and hop-by-hop headers, block cloud metadata IPs (`169.254.169.254`), and enforce `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
- **Never commit secrets:** Do not commit `.firebaserc`, `.env*`, tokens, or personal server URLs.
- **Wire protocol drift (`hermes-gateway-v1`):** Prefer canonical `x-canonical-methods`, gate new request params on `runtime.describe` / `client.hello` capabilities (upstream enforces `extra="forbid"` → `4000`/`4001`), and decode responses/events leniently (ignore unknown keys). Canonical watch targets and drift-check runbook live in `arx-platform/docs/WIRE_PROTOCOL_DRIFT.md`.
- **CI hygiene:** Pin all GitHub Actions in `.github/workflows/` to full 40-character commit SHAs with least-privilege `permissions`.
