import { z } from 'zod';

export const GeoPointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(50000).optional(),
}).strict();

export const ContactRefSchema = z.object({
  label: z.string().trim().min(1).max(120),
  // E.164 only; country-code normalization belongs on the Saa9vi side (DEC-110).
  phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, 'Expected E.164 phone number (e.g. +919876543210)'),
  addressLine: z.string().trim().min(3).max(240),
  pincode: z.string().trim().regex(/^\d{5,8}$/, 'Expected a numeric postal code'),
  location: GeoPointSchema.nullable(),
  coordSource: z.enum(['BUYER_PIN', 'GEOCODED', 'MISSING']),
}).strict();

/** Candidate v1 DTO for `create` operation (not frozen; see docs/api/CONTRACT-v1-CANDIDATE.md). */
export const CreateDeliveryCommandSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  dispatchRequestId: z.string().trim().min(3).max(120),
  saa9viFulfillmentRef: z.string().trim().min(2).max(120),
  channelId: z.string().trim().min(2).max(120),
  saa9viZoneId: z.string().trim().min(2).max(100),
  pincode: z.string().trim().regex(/^\d{5,8}$/),
  distanceKm: z.number().positive().max(100),
  pickup: ContactRefSchema,
  drop: ContactRefSchema,
  acceptanceWindowMinutes: z.number().int().min(1).max(120).default(15),
  maxDeliveryAttempts: z.number().int().min(1).max(5).optional(),
  // Reserved and unused in v1 (DEC-108).
  quoteRef: z.string().trim().min(1).max(120).nullable().optional(),
  constraintsNote: z.string().trim().max(240).optional(),
  correlationId: z.string().trim().min(2).max(120).optional(),
}).strict();

/** Locked v1 DTO for `create` HTTP 202 (new) and 200 (idempotent replay) responses. */
export const CreateDeliveryResponseSchema = z.object({
  idempotentReplay: z.boolean(),
  deliveryId: z.string().min(1),
  dispatchRequestId: z.string().min(3).max(120),
  state: z.enum([
    'QUEUED',
    'ASSIGNING',
    'ACCEPTED',
    'CANCEL_REQUESTED',
    'PICKED_UP',
    'OUT_FOR_DELIVERY',
    'ATTEMPT_FAILED',
    'DELIVERED',
    'RETURNED',
    'FAILED',
    'CANCELLED',
  ]),
  operationalZoneCode: z.string().min(1),
  lifecycleCursor: z.number().int().positive(),
}).strict();

/** Candidate v1 DTO for `cancel` operation (one-shot per dispatchRequestId; refusal is final). */
export const CancelDeliveryCommandSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  dispatchRequestId: z.string().trim().min(3).max(120),
  reason: z.string().trim().min(3).max(240),
  correlationId: z.string().trim().min(2).max(120).optional(),
}).strict();

/** Candidate v1 DTO for `setHandoverVerifier` operation. Never accepts plaintext code. */
export const SetHandoverVerifierCommandSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  deliveryId: z.string().trim().min(2).max(120),
  verifierGeneration: z.number().int().positive(),
  saltHex: z.string().trim().regex(/^[0-9a-f]{32}$/),
  verifierHex: z.string().trim().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.string().datetime(),
  algorithmLabel: z.literal('hmac-sha256-pepper-v1').default('hmac-sha256-pepper-v1'),
  correlationId: z.string().trim().min(2).max(120).optional(),
}).strict();

const ProximityOutcomeEnum = z.enum([
  'WITHIN_RADIUS',
  'OUTSIDE_RADIUS_BLOCKED',
  'OUTSIDE_RADIUS_WARNED',
  'LOW_ACCURACY_UNVERIFIED',
  'MISSING_COORDS_UNVERIFIED',
]);

const DeliveryEventBaseSchema = z.object({
  version: z.literal(1),
  eventId: z.string().uuid(),
  timestamp: z.string().datetime(),
  dispatchRequestId: z.string().min(1),
  deliveryId: z.string().min(1),
  channelId: z.string().min(1),
});

export const DeliveryAssignedPayloadSchema = z.object({
  driverId: z.string().min(1),
  driverCode: z.string().min(1),
  partnerId: z.string().min(1),
  note: z.string().min(1).optional(),
}).strict();

export const DeliveryPickupConfirmedPayloadSchema = z.object({
  driverId: z.string().min(1),
  evidenceId: z.string().min(1),
}).strict();

export const DeliveryOutForDeliveryPayloadSchema = z.object({
  driverId: z.string().min(1),
  optionalEvent: z.boolean().optional(),
}).strict();

export const DeliveryAttemptFailedPayloadSchema = z.object({
  attemptNumber: z.number().int().positive(),
  maxDeliveryAttempts: z.number().int().positive(),
  reasonCode: z.enum([
    'RECIPIENT_UNAVAILABLE',
    'ADDRESS_UNREACHABLE',
    'CODE_NOT_AVAILABLE',
    'ACCESS_DENIED',
    'OTHER_OPERATIONAL',
  ]),
  evidenceId: z.string().min(1),
}).strict();

export const DeliveryDropoffConfirmedPayloadSchema = z.discriminatedUnion('evidenceType', [
  z.object({
    evidenceType: z.literal('VERIFIED_HANDOVER'),
    evidenceId: z.string().min(1),
    verifierGeneration: z.number().int().positive(),
    proximityOutcome: ProximityOutcomeEnum,
    distanceFromDropM: z.number().nullable(),
  }).strict(),
  z.object({
    evidenceType: z.literal('ADMIN_OVERRIDE'),
    evidenceId: z.string().min(1),
    reviewEligible: z.literal(false),
  }).strict(),
]);

export const DeliveryReturnedPayloadSchema = z.object({
  reason: z.string().min(1),
  evidenceId: z.string().min(1).optional(),
  evidenceOnlyPendingAdr011: z.literal(true),
}).strict();

export const DeliveryFailedPayloadSchema = z.object({
  failureReason: z.string().min(1),
}).strict();

export const DeliveryCancelledPayloadSchema = z.object({
  reason: z.string().min(1),
  acknowledgedBy: z.string().min(1).optional(),
}).strict();

export const DeliveryCancelRefusedPayloadSchema = z.object({
  reason: z.string().min(1),
  finalRefusal: z.literal(true),
}).strict();

export const CanonicalEventEnvelopeSchema = z.discriminatedUnion('event', [
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_ASSIGNED_V1'), payload: DeliveryAssignedPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_PICKUP_CONFIRMED_V1'), payload: DeliveryPickupConfirmedPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_OUT_FOR_DELIVERY_V1'), payload: DeliveryOutForDeliveryPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_ATTEMPT_FAILED_V1'), payload: DeliveryAttemptFailedPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_DROPOFF_CONFIRMED_V1'), payload: DeliveryDropoffConfirmedPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_RETURNED_V1'), payload: DeliveryReturnedPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_FAILED_V1'), payload: DeliveryFailedPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_CANCELLED_V1'), payload: DeliveryCancelledPayloadSchema }).strict(),
  DeliveryEventBaseSchema.extend({ event: z.literal('DELIVERY_CANCEL_REFUSED_V1'), payload: DeliveryCancelRefusedPayloadSchema }).strict(),
]);

export const HandoverVerifyInputSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit recipient code'),
  riderLocation: GeoPointSchema.nullable(),
  notes: z.string().trim().max(240).optional(),
});

export const FailedAttemptInputSchema = z.object({
  reasonCode: z.enum([
    'RECIPIENT_UNAVAILABLE',
    'ADDRESS_UNREACHABLE',
    'CODE_NOT_AVAILABLE',
    'ACCESS_DENIED',
    'OTHER_OPERATIONAL',
  ]),
  notes: z.string().trim().min(3).max(240),
  evidenceLabel: z.string().trim().max(120).optional(),
});

export const AdminOverrideInputSchema = z.object({
  action: z.enum(['FORCE_DROPOFF_OVERRIDE', 'REASSIGN_RIDER', 'RESOLVE_RETURN_EVIDENCE']),
  reason: z.string().trim().min(8).max(400),
  targetDriverId: z.string().trim().optional(),
});

export const CreateZoneInputSchema = z.object({
  code: z.string().trim().min(3).max(40),
  regionId: z.string().trim().min(2),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(300).optional(),
  pincodes: z.array(z.string().trim().regex(/^\d{5,8}$/)).min(1),
  localDistanceCapKm: z.number().min(1).max(7).default(7),
  radiusKm: z.number().min(1).max(7).optional(),
  maxDeliveryAttempts: z.number().int().min(1).max(5).default(2),
  activeCapacityLimit: z.number().int().min(1).max(500).default(40),
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  workingHoursStart: z.string().trim().regex(/^\d{2}:\d{2}$/).optional(),
  workingHoursEnd: z.string().trim().regex(/^\d{2}:\d{2}$/).optional(),
  blackoutDates: z.array(z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional(),
  assignedManagerIds: z.array(z.string().trim().min(1)).max(30).optional(),
  saa9viDispatchZoneRef: z.string().trim().min(2).max(80),
});

export const UpdateZoneInputSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().trim().max(300).optional(),
  enabled: z.boolean().optional(),
  localDistanceCapKm: z.number().min(1).max(7).optional(),
  radiusKm: z.number().min(1).max(7).optional(),
  activeCapacityLimit: z.number().int().min(1).max(500).optional(),
  pincodes: z.array(z.string().trim().regex(/^\d{5,8}$/)).min(1).optional(),
  maxDeliveryAttempts: z.number().int().min(1).max(5).optional(),
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  workingHoursStart: z.string().trim().regex(/^\d{2}:\d{2}$/).optional(),
  workingHoursEnd: z.string().trim().regex(/^\d{2}:\d{2}$/).optional(),
  blackoutDates: z.array(z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional(),
  assignedManagerIds: z.array(z.string().trim().min(1)).max(30).optional(),
  saa9viDispatchZoneRef: z.string().trim().min(2).max(80).optional(),
  reason: z.string().trim().min(4).max(240),
});

export const StatusChangeInputSchema = z.object({
  reason: z.string().trim().min(5).max(300),
});

export const EvidenceSubmissionSchema = z.object({
  type: z.enum(['PICKUP_PHOTO', 'DROPOFF_PHOTO', 'FAILED_ATTEMPT_NOTE', 'RETURN_PROOF']),
  fileName: z.string().trim().min(1).max(120),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'text/plain']),
  contentSummary: z.string().trim().min(3).max(500),
});

export const TrackingUpdateSchema = z.object({
  location: GeoPointSchema,
  recordedAt: z.string().datetime(),
});

// ---- Platform Control Centre schemas ----

export const PlatformRoleSchema = z.enum([
  'SUPER_ADMIN',
  'REGIONAL_ADMIN',
  'ZONE_ADMIN',
  'PARTNER_ADMIN',
  'RIDER',
]);

export const InviteUserSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(160),
  role: PlatformRoleSchema,
  assignedRegionIds: z.array(z.string().trim().min(1)).default([]),
  assignedZoneIds: z.array(z.string().trim().min(1)).default([]),
  partnerId: z.string().trim().min(1).nullable().optional(),
  driverId: z.string().trim().min(1).nullable().optional(),
  canOverride: z.boolean().default(false),
  reason: z.string().trim().min(4).max(240),
});

export const UpdateUserAccessSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  email: z.string().trim().email().max(160).optional(),
  role: PlatformRoleSchema.optional(),
  assignedRegionIds: z.array(z.string().trim().min(1)).optional(),
  assignedZoneIds: z.array(z.string().trim().min(1)).optional(),
  partnerId: z.string().trim().min(1).nullable().optional(),
  driverId: z.string().trim().min(1).nullable().optional(),
  canOverride: z.boolean().optional(),
  reason: z.string().trim().min(4).max(240),
});

export const CreateRegionSchema = z.object({
  code: z.string().trim().min(3).max(32),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(260).optional(),
  reason: z.string().trim().min(4).max(240),
});

export const UpdateRegionSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().trim().max(260).optional(),
  active: z.boolean().optional(),
  reason: z.string().trim().min(4).max(240),
});

export const CreatePartnerApplicationSchema = z.object({
  code: z.string().trim().min(3).max(32),
  displayName: z.string().trim().min(2).max(120),
  legalName: z.string().trim().min(2).max(160),
  contactRef: z.string().trim().min(4).max(160),
  complianceRef: z.string().trim().min(3).max(80),
  zoneIds: z.array(z.string().trim().min(1)).min(1),
  dailyCapacity: z.number().int().min(1).max(2000),
  applicationNotes: z.string().trim().max(500).optional(),
  reason: z.string().trim().min(4).max(240),
});

export const UpdatePartnerProfileSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  legalName: z.string().trim().min(2).max(160).optional(),
  contactRef: z.string().trim().min(4).max(160).optional(),
  complianceRef: z.string().trim().min(3).max(80).optional(),
  zoneIds: z.array(z.string().trim().min(1)).min(1).optional(),
  dailyCapacity: z.number().int().min(1).max(2000).optional(),
  applicationNotes: z.string().trim().max(500).optional(),
  reason: z.string().trim().min(4).max(240),
});

export const UpdatePartnerInternalNotesSchema = z.object({
  internalNotes: z.string().trim().max(2000),
  reason: z.string().trim().min(4).max(240),
});

export const VerifyPartnerDocumentSchema = z.object({
  verified: z.boolean(),
  reason: z.string().trim().min(4).max(240),
});

// ---- Global Settings & Configuration Centre schemas ----

export const SettingsApplicationSchema = z.object({
  platformName: z.string().trim().min(3).max(80),
  controlCentreLabel: z.string().trim().min(3).max(60),
  supportContactRef: z.string().trim().min(4).max(160),
  defaultLocale: z.enum(['en-IN', 'en-GB', 'en-US']),
  defaultTimezone: z.string().trim().min(3).max(64),
  accentHex: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Expected a 6-digit hex color'),
  showDemoBanner: z.boolean(),
});

export const SettingsOperationalPolicySchema = z.object({
  policyVersionLabel: z.string().trim().min(3).max(40),
  maxLocalDistanceKm: z.number().min(1).max(7, 'Local operational cap cannot exceed 7 km'),
  defaultAcceptanceWindowMinutes: z.number().int().min(1).max(60),
  defaultMaxDeliveryAttempts: z.number().int().min(1).max(5),
  handoverWrongCodeLimit: z.number().int().min(3).max(10),
  handoverLockoutMinutes: z.number().int().min(5).max(120),
  buyerPinProximityRadiusM: z.number().int().min(50).max(1000),
  autoMaskPiiOnTerminal: z.boolean(),
});

export const SettingsSecuritySchema = z.object({
  sessionMaxAgeMinutes: z.number().int().min(15).max(1440),
  sessionIdleTimeoutMinutes: z.number().int().min(5).max(480),
  allowMultipleSessionsPerUser: z.boolean(),
  requireOverrideReasonMinChars: z.number().int().min(8).max(100),
  mfaPolicy: z.enum(['NOT_ACTIVE_DEMO_ONLY', 'ADMIN_REQUIRED_PENDING_IDP', 'ALL_REQUIRED_PENDING_IDP']),
  authMode: z.literal('DEMO_USER_SELECTION_ONLY').default('DEMO_USER_SELECTION_ONLY'),
});

export const SettingsNotificationsSchema = z.object({
  inAppCriticalAlerts: z.boolean(),
  inAppQuarantineAlerts: z.boolean(),
  inAppPartnerOnboardingAlerts: z.boolean(),
  inAppOutboxBacklogThreshold: z.number().int().min(1).max(100),
  emailDigestEnabled: z.boolean(),
  webhookEscalationEnabled: z.boolean(),
});

export const SettingsEvidencePrivacySchema = z.object({
  dropMaskDelayMinutes: z.number().int().min(0).max(120),
  retentionDays: z.number().int().min(7).max(365),
  allowedMimeTypes: z.array(z.enum(['image/jpeg', 'image/png', 'image/webp', 'text/plain'])).min(1),
  maxEvidenceSizeMb: z.number().int().min(1).max(20),
  hashAlgorithm: z.literal('SHA-256').default('SHA-256'),
  storageEncryption: z.literal('LOCAL_DEMO_METADATA_ONLY').default('LOCAL_DEMO_METADATA_ONLY'),
});

export const SettingsFeaturesSchema = z.object({
  fakeShippingSimulatorEnabled: z.boolean(),
  manualWorkerTriggerEnabled: z.boolean(),
  riderProximityEnforcementEnabled: z.boolean(),
  partnerSelfProfileEditEnabled: z.boolean(),
  adminOverrideEnabled: z.boolean(),
  liveSaa9viIntegrationEnabled: z.literal(false, {
    error: 'Live Saa9vi Shipping integration is locked off in Demo Mode pending contract freeze and owner approval.',
  }),
});

export const UpdateSettingsSectionRequestSchema = z.object({
  data: z.record(z.string(), z.unknown()),
  reason: z.string().trim().min(5).max(300),
  expectedVersion: z.number().int().positive().optional(),
});

export const RollbackSettingsRequestSchema = z.object({
  targetVersion: z.number().int().positive(),
  reason: z.string().trim().min(5).max(300),
  expectedVersion: z.number().int().positive().optional(),
});

export const CreateBackupRequestSchema = z.object({
  label: z.string().trim().min(3).max(80),
  note: z.string().trim().max(240).optional(),
});

// Strict full-entity schemas for Demo Snapshot Import (never treated as production DR).
const DeliveryStateEnum = z.enum([
  'QUEUED',
  'ASSIGNING',
  'ACCEPTED',
  'CANCEL_REQUESTED',
  'PICKED_UP',
  'OUT_FOR_DELIVERY',
  'ATTEMPT_FAILED',
  'DELIVERED',
  'RETURNED',
  'FAILED',
  'CANCELLED',
]);

const EvidenceTypeEnum = z.enum([
  'PICKUP_PHOTO',
  'DROPOFF_PHOTO',
  'VERIFIED_HANDOVER',
  'FAILED_ATTEMPT_NOTE',
  'RETURN_PROOF',
  'ADMIN_OVERRIDE',
]);

const IsoDateStringSchema = z.string().min(10).refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid ISO timestamp');

const SnapshotRegionSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  active: z.boolean(),
  updatedAt: IsoDateStringSchema.optional(),
}).strict();

const SnapshotZoneSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  regionId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  pincodes: z.array(z.string().regex(/^\d{5,8}$/)).min(1),
  enabled: z.boolean(),
  localDistanceCapKm: z.number().min(1).max(7),
  maxDeliveryAttempts: z.number().int().min(1).max(5),
  maxPinAccuracyM: z.number().positive(),
  center: GeoPointSchema,
  radiusKm: z.number().min(1).max(7),
  activeCapacityLimit: z.number().int().min(1).max(1000),
  workingDays: z.array(z.number().int().min(0).max(6)).optional(),
  workingHoursStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  workingHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  blackoutDates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  assignedManagerIds: z.array(z.string().min(1)).optional(),
  saa9viDispatchZoneRef: z.string().min(1),
  updatedAt: IsoDateStringSchema,
}).strict();

const SnapshotPartnerDocumentSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['BUSINESS_REGISTRATION', 'INSURANCE', 'SAFETY_COMPLIANCE', 'TAX_REFERENCE']),
  referenceCode: z.string().min(1),
  verified: z.boolean(),
  verifiedBy: z.string().optional(),
  verifiedAt: IsoDateStringSchema.optional(),
  expiresAt: IsoDateStringSchema,
}).strict();

const SnapshotPartnerSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  displayName: z.string().min(1),
  legalName: z.string().min(1),
  verificationState: z.enum(['PENDING_REVIEW', 'APPROVED', 'SUSPENDED', 'REJECTED']),
  zoneIds: z.array(z.string().min(1)),
  dailyCapacity: z.number().int().min(1),
  contactRef: z.string().min(1),
  complianceRef: z.string().min(1),
  applicationNotes: z.string().optional(),
  internalNotes: z.string().optional(),
  documents: z.array(SnapshotPartnerDocumentSchema).optional(),
  statusReason: z.string().optional(),
  approvedBy: z.string().optional(),
  approvedAt: IsoDateStringSchema.optional(),
  suspendedAt: IsoDateStringSchema.optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
}).strict();

const SnapshotDriverDocumentSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['ID_PROOF', 'LICENSE', 'VEHICLE_RC']),
  referenceCode: z.string().min(1),
  verified: z.boolean(),
  expiresAt: IsoDateStringSchema,
}).strict();

const SnapshotDriverSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  phoneMasked: z.string().min(1),
  vehicleLabel: z.string().min(1),
  partnerId: z.string().min(1).nullable(),
  zoneIds: z.array(z.string().min(1)),
  verificationState: z.enum(['PENDING_REVIEW', 'APPROVED', 'SUSPENDED', 'DOCUMENTS_EXPIRED']),
  documents: z.array(SnapshotDriverDocumentSchema),
  statusReason: z.string().optional(),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
}).strict();

const SnapshotUserSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  name: z.string().min(1),
  role: PlatformRoleSchema,
  active: z.boolean(),
  assignedRegionIds: z.array(z.string().min(1)),
  assignedZoneIds: z.array(z.string().min(1)),
  partnerId: z.string().min(1).nullable(),
  driverId: z.string().min(1).nullable(),
  canOverride: z.boolean(),
  lastLoginAt: IsoDateStringSchema.nullable().optional(),
  invitedBy: z.string().nullable().optional(),
  statusReason: z.string().optional(),
  updatedAt: IsoDateStringSchema.optional(),
  createdAt: IsoDateStringSchema,
}).strict();

const SnapshotDeliveryStateHistorySchema = z.object({
  from: DeliveryStateEnum.nullable(),
  to: DeliveryStateEnum,
  actorId: z.string().min(1),
  actorRole: z.string().min(1),
  reason: z.string().optional(),
  timestamp: IsoDateStringSchema,
}).strict();

const SnapshotDeliverySchema = z.object({
  id: z.string().min(1),
  dispatchRequestId: z.string().min(1),
  saa9viFulfillmentRef: z.string().min(1),
  channelId: z.string().min(1),
  saa9viZoneId: z.string().min(1),
  operationalZoneId: z.string().min(1),
  providerLane: z.enum(['LOCAL_HUB', 'LOCAL_FLEET_PARTNER']).nullable().optional(),
  state: DeliveryStateEnum,
  distanceKm: z.number().positive().max(7, 'Local operational delivery distance cannot exceed 7 km'),
  pickup: ContactRefSchema,
  drop: ContactRefSchema,
  dropMaskedAt: IsoDateStringSchema.nullable(),
  dropPurgeScheduledAt: IsoDateStringSchema.nullable(),
  acceptanceWindowExpiresAt: IsoDateStringSchema,
  constraintsNote: z.string().optional(),
  assignedDriverId: z.string().min(1).nullable(),
  assignedPartnerId: z.string().min(1).nullable(),
  currentVerifierGeneration: z.number().int().min(0),
  physicalAttemptCount: z.number().int().min(0),
  maxDeliveryAttempts: z.number().int().min(1).max(10),
  wrongCodeAttemptCount: z.number().int().min(0),
  handoverLockedUntil: IsoDateStringSchema.nullable(),
  handoverVerifiedAt: IsoDateStringSchema.nullable(),
  lastProximityOutcome: ProximityOutcomeEnum.nullable(),
  failureReason: z.string().optional(),
  cancelReason: z.string().optional(),
  returnReason: z.string().optional(),
  overrideApplied: z.boolean(),
  lifecycleCursor: z.number().int().min(0),
  stateHistory: z.array(SnapshotDeliveryStateHistorySchema),
  createdAt: IsoDateStringSchema,
  updatedAt: IsoDateStringSchema,
}).strict();

const SnapshotOfferSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1),
  driverId: z.string().min(1),
  zoneId: z.string().min(1),
  offeredAt: IsoDateStringSchema,
  expiresAt: IsoDateStringSchema,
  respondedAt: IsoDateStringSchema.nullable(),
  outcome: z.enum(['PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'SUPERSEDED']),
  declineReason: z.string().optional(),
}).strict();

const SnapshotAssignmentSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1),
  driverId: z.string().min(1),
  partnerId: z.string().min(1).nullable(),
  assignedAt: IsoDateStringSchema,
  releasedAt: IsoDateStringSchema.nullable(),
  releaseReason: z.string().optional(),
  active: z.boolean(),
}).strict();

const SnapshotAttemptSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1),
  attemptNumber: z.number().int().positive(),
  driverId: z.string().min(1),
  outcome: z.enum(['FAILED', 'SUCCEEDED']),
  reasonCode: z.string().min(1),
  notes: z.string(),
  timestamp: IsoDateStringSchema,
  evidenceId: z.string().min(1).optional(),
}).strict();

const SnapshotEvidenceSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1),
  type: EvidenceTypeEnum,
  objectKey: z.string().min(1),
  contentHashSha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  actorId: z.string().min(1),
  actorRole: z.string().min(1),
  source: z.enum(['RIDER_PWA', 'OPS_CONSOLE', 'SYSTEM']),
  notes: z.string().optional(),
  proximityOutcome: ProximityOutcomeEnum.optional(),
  distanceFromDropM: z.number().nullable().optional(),
  reviewEligible: z.boolean(),
  capturedAt: IsoDateStringSchema,
  retentionExpiresAt: IsoDateStringSchema,
}).strict();

const SnapshotVerifierSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1),
  generation: z.number().int().positive(),
  saltHex: z.string().regex(/^[0-9a-f]{32}$/),
  verifierHex: z.string().regex(/^[0-9a-f]{64}$/),
  algorithmLabel: z.literal('hmac-sha256-pepper-v1'),
  expiresAt: IsoDateStringSchema,
  consumedAt: IsoDateStringSchema.nullable(),
  createdAt: IsoDateStringSchema,
}).strict();

const SnapshotTrackingSampleSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1),
  driverId: z.string().min(1),
  location: GeoPointSchema,
  recordedAt: IsoDateStringSchema,
  source: z.enum(['RIDER_PWA', 'DEMO_SIMULATOR']),
}).strict();

const SnapshotCommandInboxSchema = z.object({
  commandId: z.string().min(1),
  operation: z.enum(['create', 'cancel', 'setHandoverVerifier', 'read']),
  idempotencyKey: z.string().min(1),
  requestHashSha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  signatureStatus: z.enum(['VALID', 'INVALID', 'DEMO_UNSIGNED_INTERNAL']),
  receivedAt: IsoDateStringSchema,
  processedAt: IsoDateStringSchema.nullable(),
  status: z.enum(['ACCEPTED', 'PROCESSED', 'CONFLICT', 'FAILED', 'QUARANTINED']),
  deliveryId: z.string().min(1).optional(),
  outcomeCode: z.string().optional(),
  errorMessage: z.string().optional(),
  attempts: z.number().int().nonnegative(),
}).strict();

const SnapshotOutboxSchema = z.object({
  eventId: z.string().min(1),
  deliveryId: z.string().min(1),
  envelope: CanonicalEventEnvelopeSchema,
  status: z.enum(['PENDING', 'PUBLISHED', 'RETRYING', 'QUARANTINED']),
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  nextRetryAt: IsoDateStringSchema,
  lastError: z.string().optional(),
  publishedAt: IsoDateStringSchema.nullable(),
  createdAt: IsoDateStringSchema,
}).strict();

const SnapshotQuarantineSchema = z.object({
  id: z.string().min(1),
  eventId: z.string().min(1),
  source: z.enum(['OUTBOX_DLQ', 'INBOUND_EVENT', 'LATE_EVENT', 'SIGNATURE_FAILURE', 'POLICY_HOLD']),
  deliveryId: z.string().min(1).optional(),
  reason: z.string().min(1),
  payloadHashSha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  signatureResult: z.enum(['VALID', 'INVALID', 'MISSING', 'NOT_APPLICABLE']),
  reviewStatus: z.enum(['OPEN', 'ACKNOWLEDGED', 'RESOLVED']),
  receivedAt: IsoDateStringSchema,
  resolutionNote: z.string().optional(),
  resolvedBy: z.string().optional(),
  resolvedAt: IsoDateStringSchema.optional(),
}).strict();

const SnapshotAuditSchema = z.object({
  id: z.string().min(1),
  actorId: z.string().min(1),
  actorRole: z.string().min(1),
  action: z.string().min(1),
  targetType: z.enum([
    'REGION',
    'ZONE',
    'PARTNER',
    'DRIVER',
    'DELIVERY',
    'OFFER',
    'HANDOVER',
    'EVIDENCE',
    'COMMAND',
    'QUARANTINE',
    'USER',
    'SESSION',
    'SETTINGS',
    'BACKUP',
    'INFRA',
    'RECONCILIATION',
  ]),
  targetId: z.string().min(1),
  reason: z.string(),
  correlationId: z.string().min(1),
  summary: z.string(),
  isOverride: z.boolean(),
  timestamp: IsoDateStringSchema,
}).strict();

const SnapshotReconciliationIssueSchema = z.object({
  id: z.string().min(1),
  kind: z.enum([
    'UNPROCESSED_COMMAND',
    'UNPUBLISHED_OUTBOX',
    'STALE_ASSIGNMENT',
    'EXPIRED_OFFER',
    'SA9VI_STATE_DRIFT',
  ]),
  referenceId: z.string().min(1),
  description: z.string(),
  severity: z.enum(['WARNING', 'CRITICAL']),
}).strict();

const SnapshotReconciliationRunSchema = z.object({
  id: z.string().min(1),
  ranAt: IsoDateStringSchema,
  checkedCommands: z.number().int().nonnegative(),
  checkedDeliveries: z.number().int().nonnegative(),
  checkedOutbox: z.number().int().nonnegative(),
  issues: z.array(SnapshotReconciliationIssueSchema),
}).strict();

const SnapshotFakeShippingSchema = z.object({
  dispatchRequestId: z.string().min(1),
  fulfillmentRef: z.string().min(1),
  channelId: z.string().min(1),
  deliveryId: z.string().min(1).nullable(),
  lastKnownDriverState: DeliveryStateEnum.nullable(),
  receivedEventIds: z.array(z.string()),
  lastEvent: z.string().optional(),
  simulatedPlaintextCode: z.string().optional(),
  simulatedVerifierGeneration: z.number().int().nonnegative(),
  note: z.string(),
  updatedAt: IsoDateStringSchema,
}).strict();

export const PlatformSettingsSchema = z.object({
  version: z.number().int().positive(),
  updatedAt: IsoDateStringSchema,
  updatedBy: z.string().min(1),
  application: SettingsApplicationSchema,
  operationalPolicy: SettingsOperationalPolicySchema,
  security: SettingsSecuritySchema,
  notifications: SettingsNotificationsSchema,
  evidencePrivacy: SettingsEvidencePrivacySchema,
  features: SettingsFeaturesSchema,
}).strict();

const SnapshotSettingsRevisionSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  section: z.enum([
    'application',
    'operationalPolicy',
    'security',
    'notifications',
    'evidencePrivacy',
    'features',
    'rollback',
    'restore',
  ]),
  actorId: z.string().min(1),
  actorRole: z.string().min(1),
  reason: z.string(),
  summary: z.string(),
  changedKeys: z.array(z.string()),
  snapshot: PlatformSettingsSchema,
  timestamp: IsoDateStringSchema,
}).strict();

const SnapshotBackupRecordSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  operation: z.enum(['EXPORT', 'RESTORE']).optional(),
  createdBy: z.string().min(1),
  createdAt: IsoDateStringSchema,
  sizeBytes: z.number().int().nonnegative(),
  checksumSha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  recordCounts: z.object({
    regions: z.number().int().nonnegative(),
    zones: z.number().int().nonnegative(),
    partners: z.number().int().nonnegative(),
    drivers: z.number().int().nonnegative(),
    users: z.number().int().nonnegative(),
    deliveries: z.number().int().nonnegative(),
    audit: z.number().int().nonnegative(),
    settingsVersion: z.number().int().nonnegative(),
  }).strict(),
  note: z.string(),
}).strict();

export const RestoreBackupRequestSchema = z.object({
  expectedChecksumSha256: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{64}$/, 'A valid 64-character SHA-256 checksum is required for verified snapshot import.'),
  expectedSettingsVersion: z.number().int().positive().optional(),
  reason: z.string().trim().min(8).max(300),
  database: z.object({
    regions: z.array(SnapshotRegionSchema),
    zones: z.array(SnapshotZoneSchema),
    partners: z.array(SnapshotPartnerSchema),
    drivers: z.array(SnapshotDriverSchema),
    users: z.array(SnapshotUserSchema).min(1),
    deliveries: z.array(SnapshotDeliverySchema),
    offers: z.array(SnapshotOfferSchema),
    assignments: z.array(SnapshotAssignmentSchema),
    attempts: z.array(SnapshotAttemptSchema),
    evidence: z.array(SnapshotEvidenceSchema),
    verifiers: z.array(SnapshotVerifierSchema),
    trackingSamples: z.array(SnapshotTrackingSampleSchema),
    commandInbox: z.array(SnapshotCommandInboxSchema),
    outbox: z.array(SnapshotOutboxSchema),
    quarantine: z.array(SnapshotQuarantineSchema),
    audit: z.array(SnapshotAuditSchema),
    reconciliationRuns: z.array(SnapshotReconciliationRunSchema),
    fakeShippingInbox: z.array(SnapshotFakeShippingSchema),
    settings: PlatformSettingsSchema.optional(),
    settingsHistory: z.array(SnapshotSettingsRevisionSchema).optional(),
    backupHistory: z.array(SnapshotBackupRecordSchema).optional(),
    seenSignatures: z.record(z.string(), z.string()).optional(),
  }).strict(),
});
