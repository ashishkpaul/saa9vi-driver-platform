# Settings Governance & Enforcement Matrix

**Production cutover status:** **NOT APPROVED**  
**Live Saa9vi Shipping integration:** **DISABLED**  
**Scope:** Saa9vi Driver Platform Global Settings Centre across three distinct deployment contexts

This document separates settings behavior across:

1. **Local Demo Mode** (`APP_MODE=demo`, `ALLOW_DEMO_MODE=true`, `LocalDurableStore`) — preview/unit-test mode with fictional role selection and process-local memory sessions.
2. **PostgreSQL Runtime Mode** (`SQL_*` configured; implemented, **not yet approved for production cutover**) — Firebase Auth ID token verification and durable PostgreSQL `auth_sessions` (SHA-256 hashes only). Note: implementation of Firebase + PostgreSQL sessions does **not** constitute production authentication approval (owner confirmation of `buylits-4d100`, browser sign-in, and IAM checks remain pending).
3. **Future Production Integrations** — capabilities disabled until external contract freeze, Legal approval, or infrastructure provisioning completes.

## 1. Per-Setting Status Matrix

| Section | Setting | Local Demo Mode | PostgreSQL Runtime Mode (Cutover Not Approved) | Future Production Integration / External Gate |
| --- | --- | --- | --- | --- |
| Application | `platformName`, `controlCentreLabel`, `accentHex`, `supportContactRef`, `defaultLocale`, `defaultTimezone` | `ACTIVE_ENFORCED` | `ACTIVE_ENFORCED` (stored in `platform_settings`) | None |
| Application | `showDemoBanner` | `DEMO_LOCAL_ONLY` | Controlled by UI config; demo mode must remain off in production (`ALLOW_DEMO_MODE=false`) | Keep disabled in production |
| Operational Policy | `maxLocalDistanceKm` (`<= 7`), `defaultAcceptanceWindowMinutes`, `defaultMaxDeliveryAttempts`, `handoverWrongCodeLimit`, `handoverLockoutMinutes`, `buyerPinProximityRadiusM`, `autoMaskPiiOnTerminal` | `ACTIVE_ENFORCED` | `ACTIVE_ENFORCED` (`<= 7 km` hard cap in Zod, operational zones, and integration ingress) | Commercial `DispatchZoneConfig` remains owned by Saa9vi Shipping |
| Security | `authMode` | `LOCKED / DEMO_ONLY` (`DEMO_USER_SELECTION_ONLY`) | **Superseded by runtime auth:** Firebase Auth ID token verification (`POST /api/auth/firebase-signin`); `/api/auth/demo-*` blocked when `ALLOW_DEMO_MODE=false`. Settings Centre field remains demo-only metadata. | Owner confirmation of `buylits-4d100`, browser sign-in, and IAM verification before production cutover |
| Security | `sessionMaxAgeMinutes`, `sessionIdleTimeoutMinutes`, `allowMultipleSessionsPerUser` | `DEMO_ONLY (IN-MEMORY)` (`Map` lost on restart) | `ACTIVE_ENFORCED` against durable PostgreSQL `auth_sessions` (SHA-256 token hashes) + live `platform_users` on every request across instances | None for basic durability; production cutover still requires auth/IAM approval |
| Security | `requireOverrideReasonMinChars` | `ACTIVE_ENFORCED` | `ACTIVE_ENFORCED` (`400 OVERRIDE_REASON_TOO_SHORT`) | None |
| Security | `mfaPolicy` | `PENDING_IDP` (metadata only) | `PENDING_IDP` (metadata only; MFA not enforced by app) | Production IdP MFA enforcement policy |
| Notifications | `inAppCriticalAlerts`, `inAppQuarantineAlerts`, `inAppPartnerOnboardingAlerts`, `inAppOutboxBacklogThreshold` | `ACTIVE_ENFORCED` | `ACTIVE_ENFORCED` (Command Centre only) | Buyer/seller notifications remain owned by Vendure |
| Notifications | `emailDigestEnabled`, `webhookEscalationEnabled` | `NOT_CONFIGURED` | `NOT_CONFIGURED` (no SMTP/webhook worker) | Approved SMTP provider / signed webhook endpoint & secrets |
| Evidence & Privacy | `allowedMimeTypes` | `ACTIVE_ENFORCED` | `ACTIVE_ENFORCED` (`400 EVIDENCE_MIME_BLOCKED`) | None |
| Evidence & Privacy | `dropMaskDelayMinutes`, `retentionDays` | `PENDING_LEGAL` (15-min mask / 30-day purge proposed) | `PENDING_LEGAL` (validated cross-section; no automated object-storage purge job) | Legal-approved retention policy (masking, purge eligibility, deletion verification, exceptions) + S3/GCS lifecycle rules |
| Evidence & Privacy | `maxEvidenceSizeMb`, `hashAlgorithm`, `storageEncryption` | `NOT_CONFIGURED / LOCKED` (`LOCAL_DEMO_METADATA_ONLY`) | `NOT_CONFIGURED / LOCKED` (SHA-256 metadata stored in PostgreSQL; no blob bucket) | Approved S3/GCS bucket + KMS encryption |
| Features | `adminOverrideEnabled`, `riderProximityEnforcementEnabled`, `manualWorkerTriggerEnabled`, `partnerSelfProfileEditEnabled` | `ACTIVE_ENFORCED` | `ACTIVE_ENFORCED` | None |
| Features | `fakeShippingSimulatorEnabled` | `SIMULATED / ACTIVE_ENFORCED` | Blocked whenever `ALLOW_DEMO_MODE=false` (`403 DEMO_MODE_DISABLED`) | Must remain disabled in production |
| Features | `liveSaa9viIntegrationEnabled` | `LOCKED / PENDING_CONTRACT` (`false`) | `LOCKED / PENDING_CONTRACT` (`false`) | Stage 0 contract freeze, ADR-001/ADR-017/ADR-011 sign-off, owner approval |

## 2. Demo Snapshot Export/Import Contract (Not Production DR)

- **Export lifecycle:** Downloads a local JSON snapshot directly to the browser with `Cache-Control: no-store`. No server-side object storage copy is retained.
- **File protection:** Exported snapshots contain user emails and unmasked delivery contact fields. Never commit exported files to Git or share them publicly.
- **Mandatory checksum:** `RestoreBackupRequestSchema` requires a valid 64-character hex `expectedChecksumSha256`, verified against a key-order-independent recursive canonical SHA-256 digest before any mutation occurs.
- **Full schema & referential validation:** Every snapshot collection uses a strict Zod schema (`.strict()`), enforces unique IDs and unique `dispatchRequestId` / `commandId` / `eventId`, validates all foreign-key links, requires an active `SUPER_ADMIN`, and checks `distanceKm <= 7`.
- **Deterministic restore & audit semantics:**
  - Operational collections are replaced from the verified snapshot and `seenSignatures` is cleared.
  - `settings.version` advances monotonically to `max(preRestoreVersion, snapshotVersion) + 1`, with hard locks re-applied.
  - Pre-restore `settingsHistory` and `backupHistory` are preserved with new forward entries prepended.
  - `audit` merges entries uniquely by `id` sorted newest-first and prepends `DEMO_SNAPSHOT_IMPORTED`.
  - Active sessions are revoked for users affected by restore (in PostgreSQL runtime mode, all durable `auth_sessions` rows for pre-restore users are revoked).

## 3. Database Recovery Capability vs. Tested Application DR

- **Database provider capability:** Cloud SQL PostgreSQL offers automated backups and point-in-time recovery (PITR).
- **Driver Platform application DR status:** `NOT_TESTED` — no Driver Platform end-to-end backup restore drill, RPO/RTO acceptance test, or formal `docs/disaster-recovery.md` sign-off has been completed yet. Do not confuse provider backup availability with a tested application recovery procedure.
