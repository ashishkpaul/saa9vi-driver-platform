# Settings Governance & Enforcement Matrix

**Environment:** `DEMO_LOCAL_ONLY` (not production-ready)  
**Scope:** Saa9vi Driver Platform Global Settings Centre

This document records which settings are actively enforced on the server today, which are demo-only or simulated, and which require an external service, contract freeze, or formal approval before production activation.

## 1. Per-Setting Status Matrix

| Section | Setting | Status | Enforced By / Behavior | External Service or Approval Required |
| --- | --- | --- | --- | --- |
| Application | `platformName`, `controlCentreLabel`, `accentHex`, `supportContactRef`, `defaultLocale`, `defaultTimezone` | `ACTIVE_ENFORCED` | Returned via `/api/meta` public branding subset and applied across shell UI | None |
| Application | `showDemoBanner` | `DEMO_LOCAL_ONLY` | Controls header demo-mode warning strip | Must remain on while running in Demo Mode |
| Operational Policy | `maxLocalDistanceKm` (`<= 7`), `defaultAcceptanceWindowMinutes`, `defaultMaxDeliveryAttempts`, `handoverWrongCodeLimit`, `handoverLockoutMinutes`, `buyerPinProximityRadiusM`, `autoMaskPiiOnTerminal` | `ACTIVE_ENFORCED` | Validated by Zod (`<= 7 km` hard cap); cross-checked against operational zones with soft warnings when zones exceed policy default | Commercial `DispatchZoneConfig` remains owned by Saa9vi Shipping |
| Security | `authMode` | `LOCKED / DEMO_ONLY` | Hard-locked to `DEMO_USER_SELECTION_ONLY` server-side | Production IdP / SSO / passwordless auth approval |
| Security | `sessionMaxAgeMinutes`, `sessionIdleTimeoutMinutes`, `allowMultipleSessionsPerUser` | `DEMO_ONLY (IN-MEMORY)` | Enforced on `resolveSessionUser` and `issueDemoSession` against a **process-local `Map`** (lost on restart, not shared across instances) | Durable session store (PostgreSQL / Redis) + IdP |
| Security | `requireOverrideReasonMinChars` | `ACTIVE_ENFORCED` | Checked in `POST /api/deliveries/:id/override` (`400 OVERRIDE_REASON_TOO_SHORT`) | None |
| Security | `mfaPolicy` | `PENDING_IDP` | Stored as target policy metadata only; MFA is **not** enforced in Demo Mode | Production IdP with WebAuthn/TOTP MFA |
| Notifications | `inAppCriticalAlerts`, `inAppQuarantineAlerts`, `inAppPartnerOnboardingAlerts`, `inAppOutboxBacklogThreshold` | `ACTIVE_ENFORCED` | Controls internal Command Centre alerts only | Buyer/seller notifications remain owned by Vendure |
| Notifications | `emailDigestEnabled`, `webhookEscalationEnabled` | `NOT_CONFIGURED` | Disabled in UI; no SMTP or outbound webhook worker exists | Approved SMTP provider / signed webhook endpoint & secrets |
| Evidence & Privacy | `allowedMimeTypes` | `ACTIVE_ENFORCED` | Checked in `POST /api/deliveries/:id/evidence` (`400 EVIDENCE_MIME_BLOCKED`) | None |
| Evidence & Privacy | `dropMaskDelayMinutes`, `retentionDays` | `PENDING_LEGAL` | Cross-section validated (`maskDelay <= retentionDays * 1440`); purge job not active without S3 | Legal retention approval + S3 lifecycle rules |
| Evidence & Privacy | `maxEvidenceSizeMb`, `hashAlgorithm`, `storageEncryption` | `NOT_CONFIGURED / LOCKED` | Metadata SHA-256 digest only; `storageEncryption` locked to `LOCAL_DEMO_METADATA_ONLY` | Approved S3-compatible bucket + KMS encryption |
| Features | `adminOverrideEnabled` | `ACTIVE_ENFORCED` | Gates `POST /api/deliveries/:id/override` (`403 FEATURE_DISABLED`) | None |
| Features | `riderProximityEnforcementEnabled` | `ACTIVE_ENFORCED` | Policy flag documenting active `BUYER_PIN` 250 m check | None |
| Features | `fakeShippingSimulatorEnabled` | `SIMULATED / ACTIVE_ENFORCED` | Gates `/api/demo/shipping/*` (`403 FEATURE_DISABLED`) | Remove/disable in production |
| Features | `manualWorkerTriggerEnabled` | `ACTIVE_ENFORCED` | Gates `POST /api/ops/run-worker-cycle` (`403 FEATURE_DISABLED`) | None |
| Features | `partnerSelfProfileEditEnabled` | `ACTIVE_ENFORCED` | Gates `PATCH /api/partners/:id` for `PARTNER_ADMIN` (`403 FEATURE_DISABLED`) | None |
| Features | `liveSaa9viIntegrationEnabled` | `LOCKED / PENDING_CONTRACT` | Hard-locked `false` in schema and service | Stage 0 contract freeze, ADR-017 amendment, PostgreSQL, production auth, owner sign-off |

## 2. Demo Snapshot Export/Import Contract (Not Production DR)

- **Export lifecycle:** Downloads a local JSON snapshot directly to the browser with `Cache-Control: no-store`. No server-side object storage copy is retained.
- **File protection:** Exported snapshots contain demo user emails and unmasked delivery contact fields. Never commit exported files to Git or share them publicly.
- **Mandatory checksum:** `RestoreBackupRequestSchema` requires a valid 64-character hex `expectedChecksumSha256`, verified against a key-order-independent recursive canonical SHA-256 digest before any mutation occurs.
- **Full schema & referential validation:** Every collection in `DemoDatabase` uses a strict Zod schema (`.strict()`; no loose `Record<string, unknown>` rows), enforces unique IDs and unique `dispatchRequestId` / `commandId` / `eventId`, validates all foreign-key links (`zone->region`, `partner->zone`, `driver->partner/zone`, `user->partner/driver`, `delivery->zone/driver/partner`, `offer->delivery/driver/zone`, `assignment->delivery/driver/partner`, `attempt->delivery/driver`, `evidence->delivery`, `verifier->delivery`, `trackingSample->delivery/driver`), requires an active `SUPER_ADMIN`, and checks `distanceKm <= 7`.
- **Deterministic restore & audit semantics:**
  - Operational collections are replaced from the verified snapshot and `seenSignatures` is cleared.
  - `settings.version` advances monotonically to `max(preRestoreVersion, snapshotVersion) + 1`, with all Demo Mode hard locks re-applied.
  - Pre-restore `settingsHistory` is preserved (with the new forward `restore` revision prepended).
  - Pre-restore `backupHistory` is preserved (with a `RESTORE` record prepended).
  - `audit` merges pre-restore and snapshot audit entries uniquely by `id` sorted newest-first, and prepends `DEMO_SNAPSHOT_IMPORTED` recording pre/post counts, checksum, and revoked session count.
  - Active in-memory sessions are revoked for any pre-restore user missing, deactivated, or role-changed in the imported snapshot.
- **Production DR status:** `NOT_CONFIGURED / PENDING_POSTGRESQL` (no off-site backups, no WAL/PITR, no DR drill completed).
