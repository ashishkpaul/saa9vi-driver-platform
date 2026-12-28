import type {
  Assignment,
  AuditRecord,
  AuthSession,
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
  PlatformUser,
  QuarantinedEvent,
  ReconciliationRun,
  Region,
  ScopedDeliveryDTO,
  TrackingSample,
} from '../../shared/types.ts';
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
  environment: string;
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
  platformUsers: PlatformUser[];
}

export const api = {
  getMeta: () => request<MetaResponse>('/meta'),
  listDemoUsers: () => request<{ users: Array<Pick<PlatformUser, 'id' | 'name' | 'email' | 'role' | 'active' | 'assignedZoneIds' | 'partnerId' | 'driverId' | 'canOverride'>> }>('/auth/demo-users'),
  signInDemo: (userId: string) =>
    request<AuthSession>('/auth/demo-signin', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
  signOut: () => request<{ ok: boolean }>('/auth/signout', { method: 'POST' }),
  getWorkspace: () => request<WorkspacePayload>('/workspace'),

  // Zones
  createZone: (body: Record<string, unknown>) =>
    request<OperationalZone>('/zones', { method: 'POST', body: JSON.stringify(body) }),
  updateZone: (zoneId: string, body: Record<string, unknown>) =>
    request<OperationalZone>(`/zones/${zoneId}`, { method: 'PATCH', body: JSON.stringify(body) }),

  // Partners & Drivers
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
