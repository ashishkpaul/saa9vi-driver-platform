import { z } from 'zod';

export const GeoPointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(50000).optional(),
});

export const ContactRefSchema = z.object({
  label: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(6).max(24),
  addressLine: z.string().trim().min(3).max(240),
  pincode: z.string().trim().regex(/^\d{5,8}$/, 'Expected a numeric postal code'),
  location: GeoPointSchema.nullable(),
  coordSource: z.enum(['BUYER_PIN', 'GEOCODED', 'MISSING']),
});

/** Contract-pending Stage 0 DTO for `create` operation. */
export const CreateDeliveryCommandSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  dispatchRequestId: z.string().trim().min(3).max(120),
  saa9viFulfillmentRef: z.string().trim().min(2).max(120),
  channelId: z.string().trim().min(2).max(120),
  saa9viZoneId: z.string().trim().min(2).max(100),
  pincode: z.string().trim().regex(/^\d{5,8}$/),
  providerLane: z.enum(['LOCAL_HUB', 'LOCAL_FLEET_PARTNER']),
  distanceKm: z.number().positive().max(100),
  pickup: ContactRefSchema,
  drop: ContactRefSchema,
  acceptanceWindowMinutes: z.number().int().min(1).max(120).default(15),
  constraintsNote: z.string().trim().max(240).optional(),
  correlationId: z.string().trim().min(2).max(120).optional(),
});

/** Contract-pending Stage 0 DTO for `cancel` operation. */
export const CancelDeliveryCommandSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  dispatchRequestId: z.string().trim().min(3).max(120),
  reason: z.string().trim().min(3).max(240),
  correlationId: z.string().trim().min(2).max(120).optional(),
});

/** Contract-pending Stage 0 DTO for `setHandoverVerifier` operation. Never accepts plaintext code. */
export const SetHandoverVerifierCommandSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  deliveryId: z.string().trim().min(2).max(120),
  verifierGeneration: z.number().int().positive(),
  saltHex: z.string().trim().regex(/^[0-9a-fA-F]{16,128}$/),
  verifierHex: z.string().trim().regex(/^[0-9a-fA-F]{64}$/),
  expiresAt: z.string().datetime(),
  algorithmLabel: z.literal('DEMO_ONLY_PENDING_APPROVED_KDF').default('DEMO_ONLY_PENDING_APPROVED_KDF'),
  correlationId: z.string().trim().min(2).max(120).optional(),
});

export const CanonicalEventEnvelopeSchema = z.object({
  event: z.enum([
    'DELIVERY_ASSIGNED_V1',
    'DELIVERY_PICKUP_CONFIRMED_V1',
    'DELIVERY_OUT_FOR_DELIVERY_V1',
    'DELIVERY_ATTEMPT_FAILED_V1',
    'DELIVERY_DROPOFF_CONFIRMED_V1',
    'DELIVERY_RETURNED_V1',
    'DELIVERY_FAILED_V1',
    'DELIVERY_CANCELLED_V1',
    'DELIVERY_CANCEL_REFUSED_V1',
  ]),
  version: z.literal(1),
  eventId: z.string().uuid(),
  timestamp: z.string().datetime(),
  dispatchRequestId: z.string().min(1),
  deliveryId: z.string().min(1),
  channelId: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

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
