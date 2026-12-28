# Saa9vi Driver Platform (Demo / Prototype)

Independent local-delivery operations platform prototype built strictly as a **modular monolith** with separately runnable API and background worker processes, aligned to `SAA9VI-DRIVER-PLATFORM-ARCHITECTURE.md` and `AGENTS.md`.

> **Demo / Mock Mode Only.** No live Saa9vi Shipping integration, no Vendure database or API connection, no buyer notifications, no payments/fees/payouts, and no paid third-party services (Firebase, Supabase, Google Maps) are configured.

## Stack & Assumptions (Unsettled by Reference Docs)

- **UI:** React 19, TypeScript, Vite, Tailwind CSS v4, `lucide-react`.
- **API & Worker:** Express 4 + TypeScript (`tsx`) running modular domain services under `server/modules/*`.
- **Runtime Validation:** `zod` DTO and event-envelope validation.
- **Persistence (Demo Adapters):**
  - Durable store: atomic JSON file (`server/store/db.ts`) standing in for **PostgreSQL** (`DATABASE_URL` once approved).
  - Ephemeral presence: in-memory map standing in for **Redis** (`REDIS_URL` once approved).
  - Evidence blobs: metadata + SHA-256 hash records standing in for **S3-compatible object storage**.
- **Tests:** Built-in `node:test` runner via `npm test`.

## Local Setup & Commands

```bash
npm ci           # Reproducible install from package-lock.json (also used in GitHub Actions CI)
npm run dev      # Starts Express API + Vite frontend on http://localhost:3000
npm run worker   # Starts standalone background worker process (outbox/offers/reconciliation)
npm test         # Runs RBAC, isolation, idempotency, HMAC, concurrency, handover, settings & HTTP tests
npm run lint     # TypeScript check (tsc --noEmit)
npm run build    # Builds production frontend bundle
```

> **Prototype baseline notice:** Local JSON persistence (`LocalDurableStore`), in-memory presence, and process-local demo sessions are **not safe for multi-process or multi-instance production use**. Exported demo snapshot JSON files are local test artifacts only (`.demo-data/` is gitignored; do not commit exported snapshots). See `docs/settings-governance.md` for per-setting enforcement status.

## Demo Accounts

Sign in using any fictional role on the start screen:
- **Super Admin:** cross-zone overview, partner/driver approval, quarantine/reconciliation, fake Saa9vi Shipping simulator, audited overrides.
- **Zone Admin:** scoped to `OPZ-BLR-CTR` only.
- **Fleet Partner Admin:** scoped to `Veloce Local Logistics (Demo)` only (cannot self-approve).
- **Rider PWA (Direct Hub / Fleet Partner):** mobile-first offer acceptance, pickup, failed attempts, 6-digit handover verification, return evidence, and offline simulation.

## Open Gates / Pending Decisions

See `docs/adr/ADR-001-boundary.md`, `docs/api/CONTRACT-PENDING.md`, and the **Open Gates** page in the console for unresolved ADR-017, ADR-011, Stage 0 contract, Legal retention, and pilot approvals.
