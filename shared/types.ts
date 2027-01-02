export type PlatformRole =
  | 'SUPER_ADMIN'
  | 'REGIONAL_ADMIN'
  | 'ZONE_ADMIN'
  | 'PARTNER_ADMIN'
  | 'RIDER';

export type DeliveryState =
  | 'QUEUED'
  | 'ASSIGNING'
  | 'ACCEPTED'
  | 'CANCEL_REQUESTED'
  | 'PICKED_UP'
  | 'OUT_FOR_DELIVERY'
  | 'ATTEMPT_FAILED'
  | 'DELIVERED'
  | 'RETURNED'
  | 'FAILED'
  | 'CANCELLED';

export type CanonicalEventName =
  | 'DELIVERY_ASSIGNED_V1'
  | 'DELIVERY_PICKUP_CONFIRMED_V1'
  | 'DELIVERY_OUT_FOR_DELIVERY_V1'
  | 'DELIVERY_ATTEMPT_FAILED_V1'
  | 'DELIVERY_DROPOFF_CONFIRMED_V1'
  | 'DELIVERY_RETURNED_V1'
  | 'DELIVERY_FAILED_V1'
  | 'DELIVERY_CANCELLED_V1'
  | 'DELIVERY_CANCEL_REFUSED_V1';

/** @deprecated Legacy pre-DEC-107 lane label retained only for historical rows and snapshots. */
export type ProviderLane = 'LOCAL_HUB' | 'LOCAL_FLEET_PARTNER';

export type PartnerVerificationState = 'PENDING_REVIEW' | 'APPROVED' | 'SUSPENDED' | 'REJECTED';

export type DriverVerificationState = 'PENDING_REVIEW' | 'APPROVED' | 'SUSPENDED' | 'DOCUMENTS_EXPIRED';

export type AvailabilityState = 'OFFLINE' | 'AVAILABLE' | 'BUSY';

export type OfferOutcome = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'SUPERSEDED';

export type CoordSource = 'BUYER_PIN' | 'GEOCODED' | 'MISSING';

export type EvidenceType =
  | 'PICKUP_PHOTO'
  | 'DROPOFF_PHOTO'
  | 'VERIFIED_HANDOVER'
  | 'FAILED_ATTEMPT_NOTE'
  | 'RETURN_PROOF'
  | 'ADMIN_OVERRIDE';

export type ProximityOutcome =
  | 'WITHIN_RADIUS'
  | 'OUTSIDE_RADIUS_BLOCKED'
  | 'OUTSIDE_RADIUS_WARNED'
  | 'LOW_ACCURACY_UNVERIFIED'
  | 'MISSING_COORDS_UNVERIFIED';

export interface GeoPoint {
  lat: number;
  lng: number;
  accuracyM?: number;
}

export interface PlatformUser {
  id: string;
  email: string;
  name: string;
  role: PlatformRole;
  active: boolean;
  assignedRegionIds: string[];
  assignedZoneIds: string[];
  partnerId: string | null;
  driverId: string | null;
  canOverride: boolean;
  lastLoginAt?: string | null;
  invitedBy?: string | null;
  statusReason?: string;
  updatedAt?: string;
  createdAt: string;
}

export interface PlatformUserDTO extends PlatformUser {
  activeSessionCount: number;
}

export interface Region {
  id: string;
  code: string;
  name: string;
  description?: string;
  active: boolean;
  updatedAt?: string;
}

export interface OperationalZone {
  id: string;
  code: string;
  regionId: string;
  name: string;
  description?: string;
  pincodes: string[];
  enabled: boolean;
  localDistanceCapKm: number;
  maxDeliveryAttempts: number;
  maxPinAccuracyM: number;
  center: GeoPoint;
  radiusKm: number;
  activeCapacityLimit: number;
  /** Operational schedule only (0 = Sunday .. 6 = Saturday). */
  workingDays?: number[];
  workingHoursStart?: string;
  workingHoursEnd?: string;
  blackoutDates?: string[];
  assignedManagerIds?: string[];
  /** Operational reference only; never replaces Saa9vi commercial DispatchZoneConfig. */
  saa9viDispatchZoneRef: string;
  updatedAt: string;
}

export interface PartnerDocument {
  id: string;
  type: 'BUSINESS_REGISTRATION' | 'INSURANCE' | 'SAFETY_COMPLIANCE' | 'TAX_REFERENCE';
  referenceCode: string;
  verified: boolean;
  verifiedBy?: string;
  verifiedAt?: string;
  expiresAt: string;
}

export interface FleetPartner {
  id: string;
  code: string;
  displayName: string;
  legalName: string;
  verificationState: PartnerVerificationState;
  zoneIds: string[];
  dailyCapacity: number;
  contactRef: string;
  complianceRef: string;
  applicationNotes?: string;
  internalNotes?: string;
  documents?: PartnerDocument[];
  statusReason?: string;
  approvedBy?: string;
  approvedAt?: string;
  suspendedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DriverDocument {
  id: string;
  type: 'ID_PROOF' | 'LICENSE' | 'VEHICLE_RC';
  referenceCode: string;
  verified: boolean;
  expiresAt: string;
}

export interface Driver {
  id: string;
  code: string;
  name: string;
  phoneMasked: string;
  vehicleLabel: string;
  partnerId: string | null; // null = direct Saa9vi local hub rider
  zoneIds: string[];
  verificationState: DriverVerificationState;
  documents: DriverDocument[];
  statusReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DriverPresence {
  driverId: string;
  availability: AvailabilityState;
  lastHeartbeatAt: string;
  location: GeoPoint | null;
  locationUpdatedAt: string | null;
  source: 'RIDER_PWA' | 'DEMO_SIMULATOR';
}

export interface DeliveryContactRef {
  label: string;
  phone: string;
  addressLine: string;
  pincode: string;
  location: GeoPoint | null;
  coordSource: CoordSource;
}

export interface DeliveryStateHistoryEntry {
  from: DeliveryState | null;
  to: DeliveryState;
  actorId: string;
  actorRole: string;
  reason?: string;
  timestamp: string;
}

export interface Delivery {
  id: string;
  dispatchRequestId: string;
  saa9viFulfillmentRef: string;
  /** Opaque routing context only; never authorisation. */
  channelId: string;
  saa9viZoneId: string;
  operationalZoneId: string;
  /** @deprecated Legacy pre-DEC-107 field; no longer part of dispatch routing or cross-repo contract. */
  providerLane?: ProviderLane | null;
  state: DeliveryState;
  distanceKm: number;
  pickup: DeliveryContactRef;
  drop: DeliveryContactRef;
  dropMaskedAt: string | null;
  dropPurgeScheduledAt: string | null;
  acceptanceWindowExpiresAt: string;
  constraintsNote?: string;
  assignedDriverId: string | null;
  assignedPartnerId: string | null;
  currentVerifierGeneration: number;
  physicalAttemptCount: number;
  maxDeliveryAttempts: number;
  wrongCodeAttemptCount: number;
  handoverLockedUntil: string | null;
  handoverVerifiedAt: string | null;
  lastProximityOutcome: ProximityOutcome | null;
  failureReason?: string;
  cancelReason?: string;
  returnReason?: string;
  overrideApplied: boolean;
  lifecycleCursor: number;
  stateHistory: DeliveryStateHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface DriverOffer {
  id: string;
  deliveryId: string;
  driverId: string;
  zoneId: string;
  offeredAt: string;
  expiresAt: string;
  respondedAt: string | null;
  outcome: OfferOutcome;
  declineReason?: string;
}

export interface Assignment {
  id: string;
  deliveryId: string;
  driverId: string;
  partnerId: string | null;
  assignedAt: string;
  releasedAt: string | null;
  releaseReason?: string;
  active: boolean;
}

export interface DeliveryAttempt {
  id: string;
  deliveryId: string;
  attemptNumber: number;
  driverId: string;
  outcome: 'FAILED' | 'SUCCEEDED';
  reasonCode: string;
  notes: string;
  timestamp: string;
  evidenceId?: string;
}

export interface DeliveryEvidence {
  id: string;
  deliveryId: string;
  type: EvidenceType;
  objectKey: string;
  contentHashSha256: string;
  mimeType: string;
  sizeBytes: number;
  actorId: string;
  actorRole: string;
  source: 'RIDER_PWA' | 'OPS_CONSOLE' | 'SYSTEM';
  notes?: string;
  proximityOutcome?: ProximityOutcome;
  distanceFromDropM?: number | null;
  reviewEligible: boolean;
  capturedAt: string;
  retentionExpiresAt: string;
}

export type HandoverVerifierAlgorithmLabel = 'hmac-sha256-pepper-v1';

export interface HandoverVerifierRecord {
  id: string;
  deliveryId: string;
  generation: number;
  /** Unique per-(deliveryId, generation) 16-byte random salt (32 lowercase hex chars). */
  saltHex: string;
  /** Derived HMAC-SHA256 verifier digest (DEC-117 Option A); plaintext 6-digit code is never stored. */
  verifierHex: string;
  algorithmLabel: HandoverVerifierAlgorithmLabel;
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

export interface TrackingSample {
  id: string;
  deliveryId: string;
  driverId: string;
  location: GeoPoint;
  recordedAt: string;
  source: 'RIDER_PWA' | 'DEMO_SIMULATOR';
}

export interface CanonicalEventEnvelope<TPayload = Record<string, unknown>> {
  event: CanonicalEventName;
  version: 1;
  eventId: string;
  timestamp: string;
  dispatchRequestId: string;
  deliveryId: string;
  channelId: string;
  payload: TPayload;
}

export interface CommandInboxEntry {
  commandId: string;
  operation: 'create' | 'cancel' | 'setHandoverVerifier' | 'read';
  idempotencyKey: string;
  requestHashSha256: string;
  signatureStatus: 'VALID' | 'INVALID' | 'DEMO_UNSIGNED_INTERNAL';
  receivedAt: string;
  processedAt: string | null;
  status: 'ACCEPTED' | 'PROCESSED' | 'CONFLICT' | 'FAILED' | 'QUARANTINED';
  deliveryId?: string;
  outcomeCode?: string;
  errorMessage?: string;
  attempts: number;
}

export interface OutboxEventRecord {
  eventId: string;
  deliveryId: string;
  envelope: CanonicalEventEnvelope;
  status: 'PENDING' | 'PUBLISHED' | 'RETRYING' | 'QUARANTINED';
  attempts: number;
  maxAttempts: number;
  nextRetryAt: string;
  lastError?: string;
  publishedAt: string | null;
  createdAt: string;
}

export interface QuarantinedEvent {
  id: string;
  eventId: string;
  source: 'OUTBOX_DLQ' | 'INBOUND_EVENT' | 'LATE_EVENT' | 'SIGNATURE_FAILURE' | 'POLICY_HOLD';
  deliveryId?: string;
  reason: string;
  payloadHashSha256: string;
  signatureResult: 'VALID' | 'INVALID' | 'MISSING' | 'NOT_APPLICABLE';
  reviewStatus: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
  receivedAt: string;
  resolutionNote?: string;
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface AuditRecord {
  id: string;
  actorId: string;
  actorRole: string;
  action: string;
  targetType:
    | 'REGION'
    | 'ZONE'
    | 'PARTNER'
    | 'DRIVER'
    | 'DELIVERY'
    | 'OFFER'
    | 'HANDOVER'
    | 'EVIDENCE'
    | 'COMMAND'
    | 'QUARANTINE'
    | 'USER'
    | 'SESSION'
    | 'SETTINGS'
    | 'BACKUP'
    | 'INFRA'
    | 'RECONCILIATION';
  targetId: string;
  reason: string;
  correlationId: string;
  summary: string;
  isOverride: boolean;
  timestamp: string;
}

export interface ReconciliationIssue {
  id: string;
  kind: 'UNPROCESSED_COMMAND' | 'UNPUBLISHED_OUTBOX' | 'STALE_ASSIGNMENT' | 'EXPIRED_OFFER' | 'SA9VI_STATE_DRIFT';
  referenceId: string;
  description: string;
  severity: 'WARNING' | 'CRITICAL';
}

export interface ReconciliationRun {
  id: string;
  ranAt: string;
  checkedCommands: number;
  checkedDeliveries: number;
  checkedOutbox: number;
  issues: ReconciliationIssue[];
}

export interface FakeShippingRecord {
  dispatchRequestId: string;
  fulfillmentRef: string;
  channelId: string;
  deliveryId: string | null;
  lastKnownDriverState: DeliveryState | null;
  receivedEventIds: string[];
  lastEvent?: string;
  /** Demo-only mock handover code held strictly inside the fake Saa9vi Shipping simulator. */
  simulatedPlaintextCode?: string;
  simulatedVerifierGeneration: number;
  note: string;
  updatedAt: string;
}

export interface GovernanceGate {
  id: string;
  gate: string;
  status: 'ACCEPTED' | 'PENDING' | 'CONFLICT_AMENDMENT_REQUIRED' | 'PLAN_ONLY' | 'NOT_DECIDED';
  owner: string;
  requiredClosure: string;
}

export interface DemoDatabase {
  regions: Region[];
  zones: OperationalZone[];
  partners: FleetPartner[];
  drivers: Driver[];
  users: PlatformUser[];
  deliveries: Delivery[];
  offers: DriverOffer[];
  assignments: Assignment[];
  attempts: DeliveryAttempt[];
  evidence: DeliveryEvidence[];
  verifiers: HandoverVerifierRecord[];
  trackingSamples: TrackingSample[];
  commandInbox: CommandInboxEntry[];
  outbox: OutboxEventRecord[];
  quarantine: QuarantinedEvent[];
  audit: AuditRecord[];
  reconciliationRuns: ReconciliationRun[];
  fakeShippingInbox: FakeShippingRecord[];
  seenSignatures: Record<string, string>;
  settings?: PlatformSettings;
  settingsHistory?: SettingsRevision[];
  backupHistory?: BackupSnapshotRecord[];
}

/** Public-safe delivery DTO omitting sensitive verifier hashes and enforcing active-window masking. */
export interface ScopedDeliveryDTO extends Omit<Delivery, 'pickup' | 'drop'> {
  pickup: DeliveryContactRef;
  drop: DeliveryContactRef;
  piiMasked: boolean;
  verifierStatus: 'NOT_RECEIVED' | 'PENDING_VERIFICATION' | 'VERIFIED' | 'EXPIRED' | 'LOCKED';
  verifierExpiresAt: string | null;
}

export interface AuthSession {
  token: string;
  user: PlatformUser;
  issuedAt: string;
}

export interface CommandCentreSummary {
  generatedAt: string;
  scopeLabel: string;
  dataSourceLabel: 'DEMO_DATA';
  kpis: {
    totalDeliveriesToday: number;
    activeDeliveries: number;
    pendingAssignments: number;
    unacceptedOffers: number;
    availableDrivers: number;
    busyDrivers: number;
    offlineDrivers: number;
    activeOperationalZones: number;
    approvedFleetPartners: number;
    failedDeliveries: number;
    exceptionQueueCount: number;
    quarantinedEventsOpen: number;
    outboxPendingOrRetrying: number;
    outboxQuarantined: number;
    outboxPublished: number;
  };
  workerHealth: {
    status: 'DEMO_HEALTHY' | 'ATTENTION_REQUIRED';
    lastReconciliationAt: string | null;
    reconciliationIssuesCount: number;
    outboxPending: number;
    outboxRetrying: number;
    outboxQuarantined: number;
    outboxPublished: number;
    adapterMode: 'DEMO_LOCAL_ONLY';
  };
  stateDistribution: Array<{
    state: DeliveryState;
    count: number;
  }>;
  zoneActivity: Array<{
    zoneId: string;
    code: string;
    name: string;
    enabled: boolean;
    activeCount: number;
    capacityLimit: number;
    deliveredCount: number;
    failedCount: number;
    availableRiders: number;
    busyRiders: number;
    approvedPartners: number;
  }>;
  riderAvailability: {
    available: number;
    busy: number;
    offline: number;
    pendingReview: number;
    suspended: number;
  };
  /** Derived transparently from historical deliveries + explicit demo baseline label. */
  trends: {
    label: string;
    points: Array<{
      dateLabel: string;
      deliveries: number;
      completed: number;
      failed: number;
      acceptanceRatePct: number;
    }>;
  };
  alerts: Array<{
    id: string;
    severity: 'CRITICAL' | 'WARNING' | 'INFO';
    title: string;
    detail: string;
    targetNav: 'deliveries' | 'exceptions' | 'partners' | 'drivers' | 'zones' | 'infrastructure';
  }>;
  recentActivity: AuditRecord[];
}

export type SettingsSectionKey =
  | 'application'
  | 'operationalPolicy'
  | 'security'
  | 'notifications'
  | 'evidencePrivacy'
  | 'features';

export interface PlatformSettings {
  version: number;
  updatedAt: string;
  updatedBy: string;
  application: {
    platformName: string;
    controlCentreLabel: string;
    supportContactRef: string;
    defaultLocale: 'en-IN' | 'en-GB' | 'en-US';
    defaultTimezone: string;
    accentHex: string;
    showDemoBanner: boolean;
  };
  operationalPolicy: {
    policyVersionLabel: string;
    maxLocalDistanceKm: number;
    defaultAcceptanceWindowMinutes: number;
    defaultMaxDeliveryAttempts: number;
    handoverWrongCodeLimit: number;
    handoverLockoutMinutes: number;
    buyerPinProximityRadiusM: number;
    autoMaskPiiOnTerminal: boolean;
  };
  security: {
    sessionMaxAgeMinutes: number;
    sessionIdleTimeoutMinutes: number;
    allowMultipleSessionsPerUser: boolean;
    requireOverrideReasonMinChars: number;
    mfaPolicy: 'NOT_ACTIVE_DEMO_ONLY' | 'ADMIN_REQUIRED_PENDING_IDP' | 'ALL_REQUIRED_PENDING_IDP';
    authMode: 'DEMO_USER_SELECTION_ONLY';
  };
  notifications: {
    inAppCriticalAlerts: boolean;
    inAppQuarantineAlerts: boolean;
    inAppPartnerOnboardingAlerts: boolean;
    inAppOutboxBacklogThreshold: number;
    emailDigestEnabled: boolean;
    webhookEscalationEnabled: boolean;
  };
  evidencePrivacy: {
    dropMaskDelayMinutes: number;
    retentionDays: number;
    allowedMimeTypes: Array<'image/jpeg' | 'image/png' | 'image/webp' | 'text/plain'>;
    maxEvidenceSizeMb: number;
    hashAlgorithm: 'SHA-256';
    storageEncryption: 'LOCAL_DEMO_METADATA_ONLY';
  };
  features: {
    fakeShippingSimulatorEnabled: boolean;
    manualWorkerTriggerEnabled: boolean;
    riderProximityEnforcementEnabled: boolean;
    partnerSelfProfileEditEnabled: boolean;
    adminOverrideEnabled: boolean;
    /** Hard-locked false until contract freeze, auth, PostgreSQL, and owner sign-off. */
    liveSaa9viIntegrationEnabled: false;
  };
}

export interface SettingsRevision {
  id: string;
  version: number;
  section: SettingsSectionKey | 'rollback' | 'restore';
  actorId: string;
  actorRole: string;
  reason: string;
  summary: string;
  changedKeys: string[];
  snapshot: PlatformSettings;
  timestamp: string;
}

export interface BackupSnapshotRecord {
  id: string;
  label: string;
  operation?: 'EXPORT' | 'RESTORE';
  createdBy: string;
  createdAt: string;
  sizeBytes: number;
  checksumSha256: string;
  recordCounts: {
    regions: number;
    zones: number;
    partners: number;
    drivers: number;
    users: number;
    deliveries: number;
    audit: number;
    settingsVersion: number;
  };
  note: string;
}
