# Contributing to Eidolon for Hermes (Web App)

Thank you for your interest in contributing!

## Development Setup

### Prerequisites

- **Node.js 22+**
- **pnpm 12+** (`corepack enable` or `npm install -g pnpm@12.15.0`)

### Install & Run Locally

You do **not** need a live Hermes Agent server or Firebase project to develop, run tests, or explore the 4 built-in offline Demo Worlds:

```bash
pnpm install
pnpm run dev
```

Open `http://127.0.0.1:5173` and choose **Try Demo Mode** or connect to your self-hosted `hermes webapp` server.

### Verification Commands

```bash
pnpm run check       # Typecheck (client + server), Oxlint, and Vitest unit suite
pnpm run build       # Production SPA (dist/) + local relay server (dist-server/)
pnpm run test:e2e    # Playwright desktop & mobile E2E tests
```

## Guidelines

- **Keep PRs focused:** One logical fix or feature per pull request.
- **Strict TypeScript:** No `any`, preserve `strict: true` and `noUncheckedIndexedAccess: true`.
- **Add tests:** Include Vitest unit tests for protocol parsing, networking, relay security, persistence, and state logic changes.
- **Tenant isolation:** All IndexedDB reads and writes must go through `TenantGuard` (`src/lib/db/`). Never derive `SavedServer.id` from server responses or `install_id`.
- **Untrusted content & relay safety:** Keep HTML sanitization (DOMPurify), `RemoteContentPolicy`, anonymous initial `/api/status` probing, and `server/relay.ts` SSRF/header sanitization intact.
- **Never commit secrets:** Do not commit `.firebaserc`, `.env*`, tokens, or personal server URLs.
- **Privacy & security:** Never log credentials, tokens, or chat contents; keep any telemetry strictly opt-in.

## Pull Request Process

1. Fork the repository and create a feature branch from `main`.
2. Ensure `pnpm run check` and `pnpm run build` pass locally (and `pnpm run test:e2e` for UI/navigation changes).
3. Open a pull request describing the motivation, changes, and how you tested them.

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
