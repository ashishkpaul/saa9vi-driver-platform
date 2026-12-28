import type {
  Assignment,
  AuditRecord,
  AuthSession,
  BackupSnapshotRecord,
  CommandCentreSummary,
  CommandInboxEntry,
  DeliveryAttempt,
  DeliveryEvidence,
  Driver,
  DriverOffer,
  DriverPresence,
  FakeShippingRecord,
  FleetPartner,
  GovernanceGate,
  OperationalZone,
  OutboxEventRecord,
  PlatformSettings,
  PlatformUser,
  PlatformUserDTO,
  QuarantinedEvent,
  ReconciliationRun,
  Region,
  ScopedDeliveryDTO,
  SettingsRevision,
  SettingsSectionKey,
  TrackingSample,
} from '../../shared/types.ts';
import type { InfrastructureStatusReport } from '../../server/infra/ports.ts';
import type { EventMappingInfo } from '../../shared/stateMachine.ts';

let memoryBearerToken: string | null = null;

export function setAuthToken(token: string | null): void {
  memoryBearerToken = token;
}

export class ApiError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) ?? {}),
  };
  if (memoryBearerToken) {
    headers.Authorization = `Bearer ${memoryBearerToken}`;
  }

  const res = await fetch(`/api${path}`, {
    ...options,
    headers,
  });

  const data = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };

  if (!res.ok) {
    throw new ApiError(
      res.status,
      data?.error?.code ?? 'REQUEST_FAILED',
      data?.error?.message ?? `Request failed (${res.status})`
    );
  }
  return data as T;
}

export interface MetaResponse {
  appName: string;
  branding?: {
    platformName: string;
    controlCentreLabel: string;
    accentHex: string;
    showDemoBanner: boolean;
    settingsVersion: number;
  };
  environment: string;
  demoModeAllowed?: boolean;
  integrationContract: {
    mode: string;
    liveIntegrationEnabled: boolean;
    proposedSigningAlgorithm: string;
    proposedSigningHeaders: string[];
    proposedCanonicalSigningString: string;
    timestampSkewLimitSeconds: number;
    operations: string[];
    pendingDetails: string[];
  };
  governanceGates: GovernanceGate[];
  eventMapping: EventMappingInfo[];
  demoModeNotice: string;
}

export interface WorkspacePayload {
  user: PlatformUser;
  regions: Region[];
  zones: OperationalZone[];
  partners: FleetPartner[];
  drivers: Driver[];
  presence: DriverPresence[];
  deliveries: ScopedDeliveryDTO[];
  offers: DriverOffer[];
  attempts: DeliveryAttempt[];
  evidence: DeliveryEvidence[];
  assignments: Assignment[];
  trackingSamples: TrackingSample[];
  commandInbox: CommandInboxEntry[];
  outbox: OutboxEventRecord[];
  quarantine: QuarantinedEvent[];
  reconciliationRuns: ReconciliationRun[];
  audit: AuditRecord[];
  fakeShippingInbox: FakeShippingRecord[];
  platformUsers: PlatformUserDTO[];
}

export const api = {
  getMeta: () => request<MetaResponse>('/meta'),
  listDemoUsers: () => request<{ users: Array<Pick<PlatformUser, 'id' | 'name' | 'email' | 'role' | 'active' | 'assignedZoneIds' | 'partnerId' | 'driverId' | 'canOverride'>> }>('/auth/demo-users'),
  signInDemo: (userId: string) =>
    request<AuthSession>('/auth/demo-signin', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
  signInFirebase: (idToken: string) =>
    request<AuthSession>('/auth/firebase-signin', {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` },
    }),
  signOut: () => request<{ ok: boolean }>('/auth/signout', { method: 'POST' }),
  getWorkspace: () => request<WorkspacePayload>('/workspace'),

  // Control Centre
  getCommandCentreSummary: () => request<CommandCentreSummary>('/control-centre/summary'),
  getInfrastructureStatus: () => request<InfrastructureStatusReport>('/control-centre/infrastructure'),

  // Global Settings & Configuration Centre
  getSettings: () =>
    request<{ settings: PlatformSettings; history: SettingsRevision[] }>('/settings'),
  updateSettingsSection: (
    section: SettingsSectionKey,
    data: Record<string, unknown>,
    reason: string,
    expectedVersion?: number
  ) =>
    request<{ settings: PlatformSettings; revision: SettingsRevision; warnings?: string[] }>(`/settings/${section}`, {
      method: 'PATCH',
      body: JSON.stringify({ data, reason, expectedVersion }),
    }),
  rollbackSettings: (targetVersion: number, reason: string, expectedVersion?: number) =>
    request<{ settings: PlatformSettings; revision: SettingsRevision; warnings?: string[] }>('/settings/rollback', {
      method: 'POST',
      body: JSON.stringify({ targetVersion, reason, expectedVersion }),
    }),

  // Demo Snapshot Export/Import (local JSON only; not production backup/DR)
  listBackups: () => request<{ backups: BackupSnapshotRecord[] }>('/backups'),
  exportBackup: (label: string, note?: string) =>
    request<{ record: BackupSnapshotRecord; database: Record<string, unknown> }>('/backups/export', {
      method: 'POST',
      body: JSON.stringify({ label, note }),
    }),
  restoreBackup: (body: {
    database: Record<string, unknown>;
    expectedChecksumSha256: string;
    expectedSettingsVersion?: number;
    reason: string;
  }) =>
    request<{
      ok: true;
      checksumSha256: string;
      restoredCounts: BackupSnapshotRecord['recordCounts'];
      revokedSessions: number;
    }>('/backups/restore', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Users & Access
  listUsers: () => request<{ users: PlatformUserDTO[] }>('/admin/users'),
  inviteUser: (body: Record<string, unknown>) =>
    request<PlatformUserDTO>('/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  updateUser: (userId: string, body: Record<string, unknown>) =>
    request<PlatformUserDTO>(`/admin/users/${userId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  setUserStatus: (userId: string, active: boolean, reason: string) =>
    request<{ user: PlatformUserDTO; revokedSessions: number }>(`/admin/users/${userId}/status`, {
      method: 'POST',
      body: JSON.stringify({ active, reason }),
    }),
  revokeUserSessions: (userId: string, reason: string) =>
    request<{ userId: string; revokedSessions: number }>(`/admin/users/${userId}/revoke-sessions`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // Regions & Zones
  createRegion: (body: Record<string, unknown>) =>
    request<Region>('/regions', { method: 'POST', body: JSON.stringify(body) }),
  updateRegion: (regionId: string, body: Record<string, unknown>) =>
    request<Region>(`/regions/${regionId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  createZone: (body: Record<string, unknown>) =>
    request<OperationalZone>('/zones', { method: 'POST', body: JSON.stringify(body) }),
  updateZone: (zoneId: string, body: Record<string, unknown>) =>
    request<OperationalZone>(`/zones/${zoneId}`, { method: 'PATCH', body: JSON.stringify(body) }),

  // Partners & Drivers
  createPartnerApplication: (body: Record<string, unknown>) =>
    request<FleetPartner>('/partners/applications', { method: 'POST', body: JSON.stringify(body) }),
  updatePartnerProfile: (partnerId: string, body: Record<string, unknown>) =>
    request<FleetPartner>(`/partners/${partnerId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  updatePartnerInternalNotes: (partnerId: string, internalNotes: string, reason: string) =>
    request<FleetPartner>(`/partners/${partnerId}/internal-notes`, {
      method: 'PATCH',
      body: JSON.stringify({ internalNotes, reason }),
    }),
  verifyPartnerDocument: (partnerId: string, docId: string, verified: boolean, reason: string) =>
    request<FleetPartner>(`/partners/${partnerId}/documents/${docId}/verify`, {
      method: 'POST',
      body: JSON.stringify({ verified, reason }),
    }),
  approvePartner: (partnerId: string, reason: string) =>
    request(`/partners/${partnerId}/approve`, { method: 'POST', body: JSON.stringify({ reason }) }),
  suspendPartner: (partnerId: string, reason: string) =>
    request(`/partners/${partnerId}/suspend`, { method: 'POST', body: JSON.stringify({ reason }) }),
  approveDriver: (driverId: string, reason: string) =>
    request(`/drivers/${driverId}/approve`, { method: 'POST', body: JSON.stringify({ reason }) }),
  suspendDriver: (driverId: string, reason: string) =>
    request(`/drivers/${driverId}/suspend`, { method: 'POST', body: JSON.stringify({ reason }) }),
  setPresence: (driverId: string, availability: 'OFFLINE' | 'AVAILABLE' | 'BUSY') =>
    request<DriverPresence>('/presence', { method: 'POST', body: JSON.stringify({ driverId, availability }) }),

  // Deliveries & Offers
  dispatchOffers: (deliveryId: string) =>
    request(`/deliveries/${deliveryId}/dispatch-offers`, { method: 'POST' }),
  respondOffer: (offerId: string, decision: 'ACCEPT' | 'DECLINE', reason?: string) =>
    request(`/offers/${offerId}/respond`, { method: 'POST', body: JSON.stringify({ decision, reason }) }),
  confirmPickup: (deliveryId: string, note?: string) =>
    request(`/deliveries/${deliveryId}/pickup`, { method: 'POST', body: JSON.stringify({ note }) }),
  markOutForDelivery: (deliveryId: string) =>
    request(`/deliveries/${deliveryId}/out-for-delivery`, { method: 'POST' }),
  recordFailedAttempt: (deliveryId: string, body: { reasonCode: string; notes: string }) =>
    request(`/deliveries/${deliveryId}/attempt-failed`, { method: 'POST', body: JSON.stringify(body) }),
  verifyHandover: (deliveryId: string, body: { code: string; riderLocation: { lat: number; lng: number; accuracyM?: number } | null; notes?: string }) =>
    request<{ delivery: ScopedDeliveryDTO; proximity: { outcome: string; message: string; distanceM: number | null } }>(
      `/deliveries/${deliveryId}/verify-handover`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  recordReturnEvidence: (deliveryId: string, reason: string) =>
    request(`/deliveries/${deliveryId}/return-evidence`, { method: 'POST', body: JSON.stringify({ reason }) }),
  resolveCancelDecision: (deliveryId: string, decision: 'ACKNOWLEDGE_CANCEL' | 'REFUSE_CANCEL', reason: string) =>
    request(`/deliveries/${deliveryId}/cancel-decision`, { method: 'POST', body: JSON.stringify({ decision, reason }) }),
  applyOverride: (deliveryId: string, body: { action: string; reason: string; targetDriverId?: string }) =>
    request(`/deliveries/${deliveryId}/override`, { method: 'POST', body: JSON.stringify(body) }),
  submitEvidence: (deliveryId: string, body: { type: string; fileName: string; mimeType: string; contentSummary: string }) =>
    request(`/deliveries/${deliveryId}/evidence`, { method: 'POST', body: JSON.stringify(body) }),
  resolveQuarantine: (id: string, status: 'ACKNOWLEDGED' | 'RESOLVED', note: string) =>
    request(`/quarantine/${id}/resolve`, { method: 'POST', body: JSON.stringify({ status, note }) }),

  // Worker & Demo Simulators
  runWorkerCycle: () => request<Record<string, unknown>>('/ops/run-worker-cycle', { method: 'POST' }),
  resetDemo: () => request<{ ok: boolean }>('/demo/reset', { method: 'POST' }),
  simCreateDelivery: (body: { pincode: string; distanceKm: number; lane: 'LOCAL_HUB' | 'LOCAL_FLEET_PARTNER' }) =>
    request<{ deliveryId: string; dispatchRequestId: string; state: string }>('/demo/shipping/create', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  simSendVerifier: (deliveryId: string) =>
    request<{ deliveryId: string; acceptedGeneration: number; note: string }>(`/demo/shipping/send-verifier/${deliveryId}`, {
      method: 'POST',
    }),
  simCancelDelivery: (dispatchRequestId: string, reason: string) =>
    request<{ outcome: string; state: string; policyNote: string }>(`/demo/shipping/cancel/${encodeURIComponent(dispatchRequestId)}`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  getSimulatedBuyerCode: (dispatchRequestId: string) =>
    request<{ simulatedBuyerCode: string | null; generation: number; notice: string }>(
      `/demo/shipping/simulated-code/${encodeURIComponent(dispatchRequestId)}`
    ),
};
