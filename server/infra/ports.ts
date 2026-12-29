export type InfraAdapterMode =
  | 'DEMO_JSON_FILE'
  | 'DEMO_IN_MEMORY'
  | 'DEMO_METADATA_ONLY'
  | 'POSTGRES_CONFIGURED_PENDING_DRIVER'
  | 'POSTGRES_CONNECTED'
  | 'REDIS_CONFIGURED_PENDING_CLIENT'
  | 'S3_CONFIGURED_PENDING_CLIENT';

export type InfraLifecycleStage =
  | 'NOT_CONFIGURED'
  | 'CONFIGURED'
  | 'CONNECTED'
  | 'MIGRATED'
  | 'VERIFIED'
  | 'PRODUCTION_ENABLED'
  | 'DEMO_ACTIVE'
  | 'PENDING_APPROVAL';

export interface InfraComponentStatus {
  component: 'DATABASE' | 'AUTH' | 'WORKER' | 'PRESENCE_CACHE' | 'EVIDENCE_STORAGE' | 'INTEGRATION_CONTRACT' | 'MAP_PROVIDER';
  label: string;
  activeAdapter: string;
  targetProductionTech: string;
  configuredEnvVar: string;
  envPresent: boolean;
  configured: boolean;
  connected: boolean;
  migrated: boolean;
  verified: boolean;
  productionEnabled: boolean;
  liveActive: boolean;
  status: InfraLifecycleStage;
  notes: string;
}

export interface InfrastructureStatusReport {
  environment: 'DEMO_LOCAL_ONLY' | 'POSTGRES_PREVIEW' | 'POSTGRES_PRODUCTION';
  checkedAt: string;
  components: InfraComponentStatus[];
  migrationPath: string;
  databaseHealth?: {
    configured: boolean;
    connected: boolean;
    latencyMs: number | null;
    tableCount: number;
    requiredTablesPresent: boolean;
    missingTables: string[];
    trackerTablePresent?: boolean;
    appliedMigrationCount?: number;
    pendingMigrationCount?: number;
    pendingMigrationTags?: string[];
    driftedMigrationTags?: string[];
    migrationStatus:
      | 'UNKNOWN'
      | 'UP_TO_DATE'
      | 'PENDING_MIGRATIONS'
      | 'UNTRACKED_EXISTING_SCHEMA'
      | 'MISSING_TABLES'
      | 'DRIFT_DETECTED';
    migrationError?: string;
    poolTotal: number;
    poolIdle: number;
    poolWaiting: number;
  };
  workerHealth?: Array<{
    workerId: string;
    lastHeartbeatAt: string;
    lastCycleAt: string | null;
    lastStatus: string;
    lastError: string | null;
  }>;
  proposedDependencies: Array<{
    packageName: string;
    purpose: string;
    costOrLockInNote: string;
    status: 'REQUIRES_OWNER_APPROVAL' | 'INSTALLED_ACTIVE';
  }>;
}

export interface DurableRepositoryPort {
  readonly adapterName: string;
  readonly isProduction: boolean;
  healthCheck(): Promise<{ ok: boolean; latencyMs: number; note: string }>;
}

export interface PresenceCachePort {
  readonly adapterName: string;
  readonly isProduction: boolean;
  healthCheck(): Promise<{ ok: boolean; activeEntries: number }>;
}

export interface EvidenceObjectStoragePort {
  readonly adapterName: string;
  readonly isProduction: boolean;
  buildSignedReadUrl(objectKey: string, ttlSeconds: number): Promise<string | null>;
}
