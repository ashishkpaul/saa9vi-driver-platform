import fs from 'node:fs';
import path from 'node:path';
import type { DemoDatabase, DriverPresence } from '../../shared/types.ts';
import { createDefaultPlatformSettings, createSeedDatabase } from './seed.ts';

/**
 * Local durable store representing PostgreSQL in Demo Mode.
 * Uses atomic write-via-temp-file so API and separate worker processes can safely share state.
 * Replace this repository adapter with PostgreSQL + migrations once stack choices are approved.
 */
const DEFAULT_STORE_PATH = path.resolve(process.cwd(), '.demo-data', 'saa9vi-driver-platform-db.json');

export class LocalDurableStore {
  private readonly filePath: string;
  private readonly ephemeralPresence = new Map<string, DriverPresence>();

  constructor(filePath: string = DEFAULT_STORE_PATH) {
    this.filePath = filePath;
    this.ensureInitialized();
    this.seedEphemeralPresence();
  }

  private ensureInitialized(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      this.writeRaw(createSeedDatabase());
    }
  }

  private seedEphemeralPresence(): void {
    const now = new Date().toISOString();
    this.ephemeralPresence.set('drv_arjun', {
      driverId: 'drv_arjun',
      availability: 'BUSY',
      lastHeartbeatAt: now,
      location: { lat: 12.9728, lng: 77.6285, accuracyM: 12 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    });
    this.ephemeralPresence.set('drv_meera', {
      driverId: 'drv_meera',
      availability: 'AVAILABLE',
      lastHeartbeatAt: now,
      location: { lat: 12.9688, lng: 77.6195, accuracyM: 16 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    });
    this.ephemeralPresence.set('drv_vikram', {
      driverId: 'drv_vikram',
      availability: 'BUSY',
      lastHeartbeatAt: now,
      location: { lat: 12.9692, lng: 77.744, accuracyM: 18 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    });
    this.ephemeralPresence.set('drv_rohan', {
      driverId: 'drv_rohan',
      availability: 'AVAILABLE',
      lastHeartbeatAt: now,
      location: { lat: 18.5612, lng: 73.7921, accuracyM: 14 },
      locationUpdatedAt: now,
      source: 'DEMO_SIMULATOR',
    });
  }

  private writeRaw(data: DemoDatabase): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  private hydrateDefaults(db: DemoDatabase): DemoDatabase {
    for (const region of db.regions ?? []) {
      if (region.description === undefined) {
        region.description = `${region.name} local delivery operating region.`;
      }
      if (!region.updatedAt) {
        region.updatedAt = new Date().toISOString();
      }
    }
    for (const zone of db.zones ?? []) {
      if (zone.description === undefined) zone.description = `${zone.name} operational delivery polygon (7 km cap).`;
      if (!Array.isArray(zone.workingDays) || zone.workingDays.length === 0) zone.workingDays = [1, 2, 3, 4, 5, 6];
      if (!zone.workingHoursStart) zone.workingHoursStart = '07:00';
      if (!zone.workingHoursEnd) zone.workingHoursEnd = '22:00';
      if (!Array.isArray(zone.blackoutDates)) zone.blackoutDates = [];
      if (!Array.isArray(zone.assignedManagerIds)) zone.assignedManagerIds = [];
    }
    for (const partner of db.partners ?? []) {
      if (!Array.isArray(partner.documents)) partner.documents = [];
      if (partner.applicationNotes === undefined) partner.applicationNotes = '';
      if (partner.internalNotes === undefined) partner.internalNotes = '';
    }
    for (const user of db.users ?? []) {
      if (user.lastLoginAt === undefined) user.lastLoginAt = null;
      if (user.invitedBy === undefined) user.invitedBy = null;
      if (!user.updatedAt) user.updatedAt = user.createdAt;
    }
    if (!db.settings) {
      db.settings = createDefaultPlatformSettings();
    } else {
      const defaults = createDefaultPlatformSettings(db.settings.updatedAt ?? new Date().toISOString());
      db.settings = {
        ...defaults,
        ...db.settings,
        application: { ...defaults.application, ...(db.settings.application ?? {}) },
        operationalPolicy: { ...defaults.operationalPolicy, ...(db.settings.operationalPolicy ?? {}) },
        security: { ...defaults.security, ...(db.settings.security ?? {}), authMode: 'DEMO_USER_SELECTION_ONLY' },
        notifications: { ...defaults.notifications, ...(db.settings.notifications ?? {}) },
        evidencePrivacy: {
          ...defaults.evidencePrivacy,
          ...(db.settings.evidencePrivacy ?? {}),
          hashAlgorithm: 'SHA-256',
          storageEncryption: 'LOCAL_DEMO_METADATA_ONLY',
        },
        features: {
          ...defaults.features,
          ...(db.settings.features ?? {}),
          liveSaa9viIntegrationEnabled: false,
        },
      };
    }
    if (!Array.isArray(db.settingsHistory) || db.settingsHistory.length === 0) {
      db.settingsHistory = [
        {
          id: 'setrev_v1_hydrated',
          version: db.settings.version,
          section: 'operationalPolicy',
          actorId: 'usr_super',
          actorRole: 'SUPER_ADMIN',
          reason: 'Baseline settings hydrated for existing local demo store.',
          summary: `Hydrated global settings v${db.settings.version}.`,
          changedKeys: ['hydrated_baseline'],
          snapshot: structuredClone(db.settings),
          timestamp: db.settings.updatedAt,
        },
      ];
    }
    if (!Array.isArray(db.backupHistory)) {
      db.backupHistory = [];
    }
    return db;
  }

  read(): DemoDatabase {
    this.ensureInitialized();
    const raw = fs.readFileSync(this.filePath, 'utf8');
    return this.hydrateDefaults(JSON.parse(raw) as DemoDatabase);
  }

  /**
   * Simulates a database transaction where domain state updates and outbox writes
   * commit atomically without external network calls inside the transaction.
   */
  runTransaction<T>(mutator: (db: DemoDatabase) => T): T {
    const db = this.read();
    const result = mutator(db);
    this.writeRaw(db);
    return result;
  }

  resetDemoData(): DemoDatabase {
    const fresh = createSeedDatabase();
    this.writeRaw(fresh);
    this.ephemeralPresence.clear();
    this.seedEphemeralPresence();
    return fresh;
  }

  // ---- Ephemeral presence store (Redis boundary adapter) ----

  getPresence(driverId: string): DriverPresence | null {
    return this.ephemeralPresence.get(driverId) ?? null;
  }

  listPresence(): DriverPresence[] {
    return Array.from(this.ephemeralPresence.values());
  }

  setPresence(presence: DriverPresence): void {
    this.ephemeralPresence.set(presence.driverId, presence);
  }
}

export const defaultStore = new LocalDurableStore();
