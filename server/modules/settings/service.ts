import crypto from 'node:crypto';
import type {
  BackupSnapshotRecord,
  DemoDatabase,
  PlatformSettings,
  PlatformUser,
  SettingsRevision,
  SettingsSectionKey,
} from '../../../shared/types.ts';
import {
  CreateBackupRequestSchema,
  RestoreBackupRequestSchema,
  RollbackSettingsRequestSchema,
  SettingsApplicationSchema,
  SettingsEvidencePrivacySchema,
  SettingsFeaturesSchema,
  SettingsNotificationsSchema,
  SettingsOperationalPolicySchema,
  SettingsSecuritySchema,
  UpdateSettingsSectionRequestSchema,
} from '../../../shared/schemas.ts';
import type { LocalDurableStore } from '../../store/db.ts';
import { createDefaultPlatformSettings } from '../../store/seed.ts';
import { assertIsSuperAdmin, DomainError, revokeAllSessionsForUser } from '../auth/rbac.ts';
import { sha256Hex } from '../signing/hmac.ts';

function ensureSettings(db: DemoDatabase): PlatformSettings {
  if (!db.settings) {
    db.settings = createDefaultPlatformSettings();
  }
  if (!Array.isArray(db.settingsHistory)) {
    db.settingsHistory = [];
  }
  if (!Array.isArray(db.backupHistory)) {
    db.backupHistory = [];
  }
  return db.settings;
}

function appendSettingsAudit(
  db: DemoDatabase,
  actor: PlatformUser,
  action: string,
  targetType: 'SETTINGS' | 'BACKUP',
  targetId: string,
  reason: string,
  summary: string
): void {
  db.audit.unshift({
    id: `aud_${crypto.randomBytes(6).toString('hex')}`,
    actorId: actor.id,
    actorRole: actor.role,
    action,
    targetType,
    targetId,
    reason,
    correlationId: `corr_${crypto.randomBytes(5).toString('hex')}`,
    summary,
    isOverride: false,
    timestamp: new Date().toISOString(),
  });
}

function computeChangedKeys(
  prevObj: Record<string, unknown>,
  nextObj: Record<string, unknown>,
  prefix: string
): string[] {
  const keys = new Set([...Object.keys(prevObj), ...Object.keys(nextObj)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (JSON.stringify(prevObj[key]) !== JSON.stringify(nextObj[key])) {
      changed.push(`${prefix}.${key}`);
    }
  }
  return changed;
}

function validateSectionPayload(section: SettingsSectionKey, data: unknown): Record<string, unknown> {
  const schemaMap = {
    application: SettingsApplicationSchema,
    operationalPolicy: SettingsOperationalPolicySchema,
    security: SettingsSecuritySchema,
    notifications: SettingsNotificationsSchema,
    evidencePrivacy: SettingsEvidencePrivacySchema,
    features: SettingsFeaturesSchema,
  } as const;

  const parsed = schemaMap[section].safeParse(data);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((i) => `${i.path.length ? `${i.path.map(String).join('.')}: ` : ''}${i.message}`)
      .join('; ');
    throw new DomainError(400, 'INVALID_SETTINGS_INPUT', message);
  }
  return parsed.data as Record<string, unknown>;
}

/**
 * Safe public branding subset served on /api/meta before authentication.
 * Exposes zero security/policy/notification/operational internals.
 */
export function getPublicBrandingConfig(store: LocalDurableStore) {
  const db = store.read();
  const s = ensureSettings(db);
  return {
    platformName: s.application.platformName,
    controlCentreLabel: s.application.controlCentreLabel,
    accentHex: s.application.accentHex,
    showDemoBanner: s.application.showDemoBanner,
    settingsVersion: s.version,
  };
}

export function getPlatformSettings(store: LocalDurableStore, actor: PlatformUser): PlatformSettings {
  assertIsSuperAdmin(actor);
  const db = store.read();
  return ensureSettings(db);
}

export function getSettingsHistory(store: LocalDurableStore, actor: PlatformUser): SettingsRevision[] {
  assertIsSuperAdmin(actor);
  const db = store.read();
  ensureSettings(db);
  return db.settingsHistory ?? [];
}

function validateCrossSectionInvariants(settings: PlatformSettings, db: DemoDatabase): string[] {
  const warnings: string[] = [];
  if (settings.security.sessionIdleTimeoutMinutes > settings.security.sessionMaxAgeMinutes) {
    throw new DomainError(
      400,
      'INVALID_SESSION_TIMEOUT',
      'Idle timeout cannot exceed maximum session age.'
    );
  }
  if (settings.evidencePrivacy.dropMaskDelayMinutes > settings.evidencePrivacy.retentionDays * 1440) {
    throw new DomainError(
      400,
      'INVALID_PRIVACY_WINDOW',
      'Drop PII masking delay cannot exceed the configured evidence retention window.'
    );
  }
  const zonesAboveCap = db.zones.filter((z) => z.localDistanceCapKm > settings.operationalPolicy.maxLocalDistanceKm);
  if (zonesAboveCap.length > 0) {
    warnings.push(
      `${zonesAboveCap.length} operational zone(s) have localDistanceCapKm above the new policy default (${settings.operationalPolicy.maxLocalDistanceKm} km).`
    );
  }
  if (!settings.operationalPolicy.autoMaskPiiOnTerminal && settings.evidencePrivacy.dropMaskDelayMinutes === 0) {
    warnings.push('Auto-masking on terminal states is disabled while dropMaskDelayMinutes is 0.');
  }
  return warnings;
}

export function updateSettingsSection(
  store: LocalDurableStore,
  section: SettingsSectionKey,
  actor: PlatformUser,
  rawBody: unknown
): { settings: PlatformSettings; revision: SettingsRevision; warnings: string[] } {
  assertIsSuperAdmin(actor);

  const envelope = UpdateSettingsSectionRequestSchema.safeParse(rawBody);
  if (!envelope.success) {
    throw new DomainError(
      400,
      'INVALID_SETTINGS_REQUEST',
      envelope.error.issues.map((i) => i.message).join('; ')
    );
  }

  const validatedSection = validateSectionPayload(section, envelope.data.data);

  return store.runTransaction((db) => {
    const current = ensureSettings(db);
    if (
      envelope.data.expectedVersion !== undefined &&
      envelope.data.expectedVersion !== current.version
    ) {
      throw new DomainError(
        409,
        'SETTINGS_VERSION_CONFLICT',
        `Settings were updated by another administrator (expected v${envelope.data.expectedVersion}, current is v${current.version}). Refresh and reapply your changes.`
      );
    }

    const prevSection = current[section] as unknown as Record<string, unknown>;
    const changedKeys = computeChangedKeys(prevSection, validatedSection, section);
    if (changedKeys.length === 0) {
      throw new DomainError(400, 'NO_SETTINGS_CHANGES', 'No values changed in this section.');
    }

    const now = new Date().toISOString();
    const nextVersion = current.version + 1;
    const updated: PlatformSettings = {
      ...current,
      version: nextVersion,
      updatedAt: now,
      updatedBy: actor.id,
      [section]: validatedSection,
    };

    // Defensive hard locks regardless of payload
    updated.security.authMode = 'DEMO_USER_SELECTION_ONLY';
    updated.evidencePrivacy.hashAlgorithm = 'SHA-256';
    updated.evidencePrivacy.storageEncryption = 'LOCAL_DEMO_METADATA_ONLY';
    updated.features.liveSaa9viIntegrationEnabled = false;

    const warnings = validateCrossSectionInvariants(updated, db);

    const revision: SettingsRevision = {
      id: `setrev_v${nextVersion}_${crypto.randomBytes(3).toString('hex')}`,
      version: nextVersion,
      section,
      actorId: actor.id,
      actorRole: actor.role,
      reason: envelope.data.reason,
      summary: `Updated ${section} (v${current.version} → v${nextVersion}): ${changedKeys.join(', ')}.`,
      changedKeys,
      snapshot: structuredClone(updated),
      timestamp: now,
    };

    db.settings = updated;
    db.settingsHistory = [revision, ...(db.settingsHistory ?? [])].slice(0, 100);
    appendSettingsAudit(
      db,
      actor,
      'SETTINGS_UPDATED',
      'SETTINGS',
      `settings:v${nextVersion}`,
      envelope.data.reason,
      revision.summary
    );

    return { settings: updated, revision, warnings };
  });
}

export function rollbackSettingsToVersion(
  store: LocalDurableStore,
  actor: PlatformUser,
  rawBody: unknown
): { settings: PlatformSettings; revision: SettingsRevision; warnings: string[] } {
  assertIsSuperAdmin(actor);
  const parsed = RollbackSettingsRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_ROLLBACK_REQUEST', parsed.error.issues.map((i) => i.message).join('; '));
  }

  return store.runTransaction((db) => {
    const current = ensureSettings(db);
    if (
      parsed.data.expectedVersion !== undefined &&
      parsed.data.expectedVersion !== current.version
    ) {
      throw new DomainError(
        409,
        'SETTINGS_VERSION_CONFLICT',
        `Settings changed concurrently (expected v${parsed.data.expectedVersion}, current is v${current.version}). Refresh before rolling back.`
      );
    }
    const targetRev = (db.settingsHistory ?? []).find((r) => r.version === parsed.data.targetVersion);
    if (!targetRev) {
      throw new DomainError(404, 'SETTINGS_VERSION_NOT_FOUND', `Settings version v${parsed.data.targetVersion} was not found.`);
    }

    const now = new Date().toISOString();
    const nextVersion = current.version + 1;
    const restored: PlatformSettings = {
      ...structuredClone(targetRev.snapshot),
      version: nextVersion,
      updatedAt: now,
      updatedBy: actor.id,
    };
    restored.security.authMode = 'DEMO_USER_SELECTION_ONLY';
    restored.evidencePrivacy.hashAlgorithm = 'SHA-256';
    restored.evidencePrivacy.storageEncryption = 'LOCAL_DEMO_METADATA_ONLY';
    restored.features.liveSaa9viIntegrationEnabled = false;

    const changedKeys = [
      ...computeChangedKeys(current.application as unknown as Record<string, unknown>, restored.application as unknown as Record<string, unknown>, 'application'),
      ...computeChangedKeys(current.operationalPolicy as unknown as Record<string, unknown>, restored.operationalPolicy as unknown as Record<string, unknown>, 'operationalPolicy'),
      ...computeChangedKeys(current.security as unknown as Record<string, unknown>, restored.security as unknown as Record<string, unknown>, 'security'),
      ...computeChangedKeys(current.notifications as unknown as Record<string, unknown>, restored.notifications as unknown as Record<string, unknown>, 'notifications'),
      ...computeChangedKeys(current.evidencePrivacy as unknown as Record<string, unknown>, restored.evidencePrivacy as unknown as Record<string, unknown>, 'evidencePrivacy'),
      ...computeChangedKeys(current.features as unknown as Record<string, unknown>, restored.features as unknown as Record<string, unknown>, 'features'),
    ];

    const revision: SettingsRevision = {
      id: `setrev_v${nextVersion}_${crypto.randomBytes(3).toString('hex')}`,
      version: nextVersion,
      section: 'rollback',
      actorId: actor.id,
      actorRole: actor.role,
      reason: parsed.data.reason,
      summary: `Rolled back configuration to v${targetRev.version} snapshot (saved forward as v${nextVersion}).`,
      changedKeys: changedKeys.length > 0 ? changedKeys : [`rollback_to_v${targetRev.version}`],
      snapshot: structuredClone(restored),
      timestamp: now,
    };

    db.settings = restored;
    db.settingsHistory = [revision, ...(db.settingsHistory ?? [])].slice(0, 100);
    appendSettingsAudit(
      db,
      actor,
      'SETTINGS_ROLLED_BACK',
      'SETTINGS',
      `settings:v${nextVersion}`,
      parsed.data.reason,
      revision.summary
    );

    const warnings = validateCrossSectionInvariants(restored, db);
    return { settings: restored, revision, warnings };
  });
}

// ============================================================
// Backup & Recovery Controls (Local JSON snapshots + checksum)
// ============================================================

export function listBackupHistory(store: LocalDurableStore, actor: PlatformUser): BackupSnapshotRecord[] {
  assertIsSuperAdmin(actor);
  const db = store.read();
  return db.backupHistory ?? [];
}

function buildCanonicalBackupPayload(db: DemoDatabase) {
  return {
    regions: db.regions,
    zones: db.zones,
    partners: db.partners,
    drivers: db.drivers,
    users: db.users,
    deliveries: db.deliveries,
    offers: db.offers,
    assignments: db.assignments,
    attempts: db.attempts,
    evidence: db.evidence,
    verifiers: db.verifiers,
    trackingSamples: db.trackingSamples,
    commandInbox: db.commandInbox,
    outbox: db.outbox,
    quarantine: db.quarantine,
    audit: db.audit,
    reconciliationRuns: db.reconciliationRuns,
    fakeShippingInbox: db.fakeShippingInbox,
    settings: db.settings,
    settingsHistory: db.settingsHistory ?? [],
    backupHistory: db.backupHistory ?? [],
    seenSignatures: {} as Record<string, string>,
  };
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

export function createBackupExport(
  store: LocalDurableStore,
  actor: PlatformUser,
  rawBody: unknown
): {
  record: BackupSnapshotRecord;
  database: ReturnType<typeof buildCanonicalBackupPayload>;
} {
  assertIsSuperAdmin(actor);
  const parsed = CreateBackupRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new DomainError(400, 'INVALID_BACKUP_REQUEST', parsed.error.issues.map((i) => i.message).join('; '));
  }

  return store.runTransaction((db) => {
    const s = ensureSettings(db);
    // Deep-clone before appending export audit so the returned snapshot matches its exact checksum
    const exportPayload = structuredClone(buildCanonicalBackupPayload(db));

    const canonicalJson = canonicalStringify(exportPayload);
    const checksumSha256 = sha256Hex(canonicalJson);
    const sizeBytes = Buffer.byteLength(JSON.stringify(exportPayload), 'utf8');
    const now = new Date().toISOString();

    const record: BackupSnapshotRecord = {
      id: `bkp_${crypto.randomBytes(5).toString('hex')}`,
      label: parsed.data.label,
      createdBy: actor.id,
      createdAt: now,
      sizeBytes,
      checksumSha256,
      recordCounts: {
        regions: db.regions.length,
        zones: db.zones.length,
        partners: db.partners.length,
        drivers: db.drivers.length,
        users: db.users.length,
        deliveries: db.deliveries.length,
        audit: db.audit.length,
        settingsVersion: s.version,
      },
      note: parsed.data.note?.trim() || 'Local JSON snapshot exported (Demo Mode; no external object storage).',
    };

    db.backupHistory = [record, ...(db.backupHistory ?? [])].slice(0, 50);
    appendSettingsAudit(
      db,
      actor,
      'BACKUP_EXPORTED',
      'BACKUP',
      record.id,
      parsed.data.label,
      `Exported local snapshot ${record.label} (${sizeBytes} bytes, sha256:${checksumSha256.slice(0, 12)}).`
    );

    return { record, database: exportPayload };
  });
}

export function restoreFromBackupSnapshot(
  store: LocalDurableStore,
  actor: PlatformUser,
  rawBody: unknown
): {
  ok: true;
  restoredCounts: BackupSnapshotRecord['recordCounts'];
  checksumSha256: string;
  revokedSessions: number;
} {
  assertIsSuperAdmin(actor);
  const parsed = RestoreBackupRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new DomainError(
      400,
      'INVALID_BACKUP_SNAPSHOT',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    );
  }

  // Sort all keys recursively so checksum matches regardless of JSON or Zod key ordering
  const incoming = parsed.data.database as unknown as DemoDatabase;
  const canonicalPayload = buildCanonicalBackupPayload(incoming);
  const actualChecksum = sha256Hex(canonicalStringify(canonicalPayload));

  if (
    parsed.data.expectedChecksumSha256 &&
    parsed.data.expectedChecksumSha256.toLowerCase() !== actualChecksum.toLowerCase()
  ) {
    throw new DomainError(
      400,
      'BACKUP_CHECKSUM_MISMATCH',
      'Snapshot checksum verification failed. Import rejected before modifying store.'
    );
  }

  // Ensure restoring snapshot still contains at least one active Super Admin
  const hasActiveSuper = incoming.users.some((u) => u.role === 'SUPER_ADMIN' && u.active);
  if (!hasActiveSuper) {
    throw new DomainError(
      400,
      'BACKUP_MISSING_SUPER_ADMIN',
      'Snapshot import rejected: must include at least one active Super Admin user.'
    );
  }

  // Referential sanity check: deliveries must reference zones present in the snapshot
  const zoneIdSet = new Set(incoming.zones.map((z) => z.id));
  const orphanDelivery = incoming.deliveries.find((d) => !zoneIdSet.has(d.operationalZoneId));
  if (orphanDelivery) {
    throw new DomainError(
      400,
      'BACKUP_REFERENTIAL_ERROR',
      `Snapshot delivery ${orphanDelivery.id} references unknown zone ${orphanDelivery.operationalZoneId}.`
    );
  }

  return store.runTransaction((db) => {
    const prevSettingsVersion = db.settings?.version ?? 1;
    if (
      parsed.data.expectedSettingsVersion !== undefined &&
      parsed.data.expectedSettingsVersion !== prevSettingsVersion
    ) {
      throw new DomainError(
        409,
        'SETTINGS_VERSION_CONFLICT',
        `Store updated concurrently (expected settings v${parsed.data.expectedSettingsVersion}, current v${prevSettingsVersion}). Refresh before importing.`
      );
    }

    const previousUsers = db.users;
    const restoredSettings: PlatformSettings = incoming.settings
      ? {
          ...createDefaultPlatformSettings(),
          ...incoming.settings,
          version: prevSettingsVersion + 1,
          updatedAt: new Date().toISOString(),
          updatedBy: actor.id,
        }
      : createDefaultPlatformSettings();

    // Enforce hard locks on restored settings
    restoredSettings.security.authMode = 'DEMO_USER_SELECTION_ONLY';
    restoredSettings.evidencePrivacy.hashAlgorithm = 'SHA-256';
    restoredSettings.evidencePrivacy.storageEncryption = 'LOCAL_DEMO_METADATA_ONLY';
    restoredSettings.features.liveSaa9viIntegrationEnabled = false;

    Object.assign(db, {
      ...incoming,
      seenSignatures: {},
      settings: restoredSettings,
      settingsHistory: [
        {
          id: `setrev_v${restoredSettings.version}_restore`,
          version: restoredSettings.version,
          section: 'restore',
          actorId: actor.id,
          actorRole: actor.role,
          reason: parsed.data.reason,
          summary: `Settings imported from demo snapshot (sha256:${actualChecksum.slice(0, 12)}) as v${restoredSettings.version}.`,
          changedKeys: ['demo_snapshot_import'],
          snapshot: structuredClone(restoredSettings),
          timestamp: new Date().toISOString(),
        },
        ...(db.settingsHistory ?? []),
      ].slice(0, 100),
      backupHistory: db.backupHistory ?? [],
    });

    // Safe session coordination: revoke sessions for any user missing, deactivated, or role-changed
    const nextUserMap = new Map(db.users.map((u) => [u.id, u]));
    let revokedSessions = 0;
    for (const prevUser of previousUsers) {
      const nextUser = nextUserMap.get(prevUser.id);
      if (!nextUser || !nextUser.active || nextUser.role !== prevUser.role) {
        revokedSessions += revokeAllSessionsForUser(prevUser.id);
      }
    }

    appendSettingsAudit(
      db,
      actor,
      'DEMO_SNAPSHOT_IMPORTED',
      'BACKUP',
      `sha256:${actualChecksum.slice(0, 12)}`,
      parsed.data.reason,
      `Imported demo snapshot (${incoming.deliveries.length} deliveries, ${incoming.zones.length} zones, ${incoming.users.length} users, revoked ${revokedSessions} stale session(s)).`
    );

    return {
      ok: true as const,
      checksumSha256: actualChecksum,
      revokedSessions,
      restoredCounts: {
        regions: db.regions.length,
        zones: db.zones.length,
        partners: db.partners.length,
        drivers: db.drivers.length,
        users: db.users.length,
        deliveries: db.deliveries.length,
        audit: db.audit.length,
        settingsVersion: restoredSettings.version,
      },
    };
  });
}
