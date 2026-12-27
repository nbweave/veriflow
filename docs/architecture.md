# VeriFlow Platform Architecture

## 1. System Topology

VeriFlow separates control-plane state management, browser execution, synthetic test targeting, and operator inspection into independently buildable pnpm workspaces:

```text
                   +--------------------+
                   |   apps/web (UI)    |
                   |  Next.js 16 + React|
                   +---------+----------+
                             | HTTP (JWT + CSRF + TOTP)
                             v
                   +---------+----------+          +------------------+
                   |  apps/api (NestJS) |<-------->|   PostgreSQL 17  |
                   |  Prisma 6 + Guards |          |  (Durable State) |
                   +---------+----------+          +------------------+
                             | BullMQ Queues (Redis)
                             v
                   +---------+----------+          +------------------+
                   |  apps/worker       |<-------->|  apps/fixture    |
                   |  Playwright + IMAP |          |  Local Target    |
                   +--------------------+          +------------------+
```

## 2. Core Design Principles

### Durable State & Mutation Ownership
- All persistent workflow state, site readiness transitions, budget ledger entries, resource leases, and verification receipts live in PostgreSQL via Prisma (`apps/api/prisma/schema.prisma`).
- Workers never mutate database tables directly; they claim work over authenticated API callbacks / BullMQ payloads and submit structured execution evidence back to the API.

### Safe Scenario Schema & Semantic Locators
- Workflow scenarios are validated by `apps/api/src/sites/site-scenario-schema.ts` before persistence.
- Supported scenario kinds are restricted to declarative `playwright_steps` and `demo` fixtures, disallowing arbitrary JavaScript evaluation or off-origin credential submission.
- `apps/worker/src/scenarios/semantic-locator.ts` supports typed semantic locators (`label`, `placeholder`, `role`, `testId`) alongside CSS selectors.

### Browser Execution Isolation & Verification
- `apps/worker` runs browser steps inside pooled, time-bounded Playwright contexts (`browser-scenario-runtime.ts`) with same-site pre-write origin checks (`assertCurrentPageSiteScope`) and per-job artifact capture (screenshots, traces, structured logs).
- Email confirmation flows use an explicit ImapFlow verification client with TLS verification enabled; unit tests exercise a local loopback TLS IMAP4rev1 stub (`apps/api/src/worker/imap-stub.test-support.ts`) so no live mailbox is ever contacted during testing.

### Zero-Dependency Synthetic Target (`apps/fixture`)
- `apps/fixture` provides a self-contained Node.js HTTP server that simulates multi-step registration, form validation, email confirmation callbacks, and public profile pages for deterministic offline and loopback E2E tests.
- Internal harness domains are controlled via `INTERNAL_HARNESS_DOMAINS` (`apps/api/src/sites/internal-sites.ts`), defaulting to RFC 2606 `.test` / `.local` hosts (`harness.example.test`, `demo-vps-smoke.local`).

### Security & Quality Gates
- **Authentication**: Cookie-backed JWT sessions (`veriflow_session`), CSRF double-submit tokens (`veriflow_csrf`), TOTP 2FA secret references (`SecretStore`), and Redis-backed login rate limiting (`veriflowRecordLoginFailureV1`).
- **Static Gates**:
  - `scripts/quality-gate.mjs`: Enforces clean trailing whitespace, absence of merge markers, valid JSON, and valid shell syntax (`bash -n`).
  - `scripts/secret-scan.mjs`: Scans tracked files for private keys, API tokens, hardcoded secrets in config/source, and embedded URL credentials.

## 3. Verification Tiers

1. **Static Gates (`pnpm quality && pnpm quality:test`)**: Fast Node.js checks with zero external dependencies.
2. **Compilation (`pnpm prisma:generate && pnpm typecheck && pnpm build`)**: Full TypeScript verification across `@veriflow/shared`, `@veriflow/api`, `@veriflow/worker`, `@veriflow/web`, and `@veriflow/fixture`.
3. **Pure Offline Unit Tests (`pnpm test:unit`)**: Vitest unit suites across API, Worker, Web, Fixture, and Shared without Postgres, Redis, or Chromium.
4. **Extended Integration Suites (`pnpm test:browser`, `pnpm test:pg`)**: Optional Playwright browser-realm and PostgreSQL migration/durability tests for environments with Chromium and PostgreSQL provisioned.
