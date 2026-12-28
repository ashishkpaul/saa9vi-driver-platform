export type InfraAdapterMode =
  | 'DEMO_JSON_FILE'
  | 'DEMO_IN_MEMORY'
  | 'DEMO_METADATA_ONLY'
  | 'POSTGRES_CONFIGURED_PENDING_DRIVER'
  | 'REDIS_CONFIGURED_PENDING_CLIENT'
  | 'S3_CONFIGURED_PENDING_CLIENT';

export interface InfraComponentStatus {
  component: 'DATABASE' | 'PRESENCE_CACHE' | 'EVIDENCE_STORAGE' | 'INTEGRATION_CONTRACT' | 'MAP_PROVIDER';
  label: string;
  activeAdapter: string;
  targetProductionTech: string;
  configuredEnvVar: string;
  envPresent: boolean;
  liveActive: boolean;
  status: 'DEMO_ACTIVE' | 'NOT_CONFIGURED' | 'PENDING_APPROVAL';
  notes: string;
}

export interface InfrastructureStatusReport {
  environment: 'DEMO_LOCAL_ONLY';
  checkedAt: string;
  components: InfraComponentStatus[];
  migrationPath: string;
  proposedDependencies: Array<{
    packageName: string;
    purpose: string;
    costOrLockInNote: string;
    status: 'REQUIRES_OWNER_APPROVAL';
  }>;
}

/**
 * Adapter contracts documenting the replaceable boundary for PostgreSQL, Redis, and S3-compatible storage.
 * Concrete production drivers are intentionally NOT installed until owner approval is granted.
 */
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
