import fs from 'node:fs';
import path from 'node:path';
import type { DemoDatabase, DriverPresence } from '../../shared/types.ts';
import { createSeedDatabase } from './seed.ts';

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

  read(): DemoDatabase {
    this.ensureInitialized();
    const raw = fs.readFileSync(this.filePath, 'utf8');
    return JSON.parse(raw) as DemoDatabase;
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
