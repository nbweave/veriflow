# VeriFlow Platform

VeriFlow is an offline-verifiable workflow orchestration and browser-verification monorepo built for authorized-target and synthetic-fixture web automation. It combines a NestJS 11 control-plane API, a Prisma 6 + PostgreSQL state store, BullMQ + Redis execution queues, a Playwright worker runtime, a Next.js 16 operator console, and a zero-dependency local target fixture (`apps/fixture`) for deterministic end-to-end verification without touching external sites.

## Architecture Overview

| Workspace | Stack | Role |
| --- | --- | --- |
| [`apps/api`](apps/api) | NestJS 11, Prisma 6, PostgreSQL, BullMQ | Control-plane API, auth/TOTP/CSRF, project & site lifecycle, durable intent & budget ledger, artifact & secret-ref storage, verification reconciliation |
| [`apps/worker`](apps/worker) | TypeScript, BullMQ, Playwright, ImapFlow | Browser and workflow step executor, semantic locator resolution, CAPTCHA/challenge diagnostics, email confirmation reader, artifact capture |
| [`apps/web`](apps/web) | Next.js 16, React 19, Tailwind CSS 4, Radix UI | Operator dashboard with live/mock API mode (`NEXT_PUBLIC_VERIFLOW_MOCK_API`), run inspection, domain batching, and settings (currently ships with Russian operator UI labels; backend, contracts, fixtures, CLI, and documentation are in English) |
| [`apps/fixture`](apps/fixture) | Node.js HTTP server (zero runtime deps) | Local deterministic target harness simulating registration, email activation, profile editing, and verification endpoints |
| [`packages/shared`](packages/shared) | TypeScript, `htmlparser2` | Shared domain contracts, canonical policy/state helpers, CAPTCHA diagnostics, and HTML evidence utilities |
| [`apps/integration-tests`](apps/integration-tests) | Vitest, Playwright | Loopback browser, PostgreSQL, and Redis integration suites |

See [docs/architecture.md](docs/architecture.md) for component boundaries, execution safety invariants, and data flow.

## Safety & Execution Boundaries

- **Offline-first verification**: Unit tests (`pnpm test:unit`), static quality gates (`pnpm quality`), TypeScript checks (`pnpm typecheck`), and full workspace builds (`pnpm build`) execute completely offline with no external network requests or third-party credentials.
- **Authorized-target & synthetic-fixture design**: Harness and fixture targets use RFC 2606 `.test` / `.example` domains and RFC 5737 documentation IPs (`203.0.113.0/24`), configurable via `INTERNAL_HARNESS_DOMAINS`.
- **Secret isolation**: Sensitive material is stored via secret references (`SecretStore`) with atomic writes and static scanning enforced by `scripts/secret-scan.mjs`.

## Quick Start (Offline Verification)

Prerequisites: Node.js 24+ (or 22+) and `pnpm@10.31.0`.

```bash
# 1. Install dependencies
pnpm install

# 2. Generate Prisma client
pnpm prisma:generate

# 3. Run static quality & secret-scan gates
pnpm quality
pnpm quality:test

# 4. Typecheck and build all workspaces
NODE_OPTIONS=--max-old-space-size=4096 pnpm typecheck
NODE_OPTIONS=--max-old-space-size=4096 pnpm build

# 5. Run pure offline unit tests (no Postgres, Redis, or Chromium required)
pnpm test:unit
```

## Optional Local Stack & Extended Suites

- **Environment setup**: `pnpm env:generate` creates local `.env` files from `.env.example`; validate with `pnpm env:check`.
- **Docker Compose**: `pnpm compose:config` validates `docker-compose.yml`; `pnpm dev` boots PostgreSQL, Redis, API, Worker, Web, and Fixture containers locally.
- **Browser & PostgreSQL test suites**:
  - `pnpm test:browser` — Playwright browser-realm & loopback tests (requires Chromium via `pnpm exec playwright install chromium`).
  - `pnpm test:pg` — PostgreSQL migration & durable-state integration tests (requires `DATABASE_URL`).
- **Offline verification harness**: See `scripts/offline-verify/` and `infra/test/offline-verification/` for repeatable container-based verification runs.

## Repository Layout

```text
apps/
  api/                 # NestJS control-plane API & Prisma schema/migrations
  worker/              # BullMQ + Playwright workflow worker
  web/                 # Next.js 16 operator web UI
  fixture/             # Zero-dependency synthetic target fixture server
  integration-tests/   # Loopback browser, Postgres, and Redis test suites
packages/
  shared/              # Shared TypeScript types, parsers, and policy helpers
infra/
  backup/              # Encrypted PostgreSQL backup/restore scripts
  caddy/               # Reverse-proxy configuration
  monitoring/          # Health check scripts
  security/            # Security baselines & tests
  templates/           # Generic site-import CSV and scenario JSON templates
  test/                # Isolated E2E and offline-verification harness configs
scripts/
  quality-gate.mjs     # Static whitespace, conflict-marker, JSON, shell syntax gate
  secret-scan.mjs      # Tracked-file secret and credential-URL scanner
  check-env.mjs        # Environment schema validator
  generate-env.mjs     # Local development environment generator
  offline-verify/      # Offline verification suite runner
docs/
  architecture.md      # System architecture and runtime invariants
```

## License

See [LICENSE](LICENSE) (MIT License).
