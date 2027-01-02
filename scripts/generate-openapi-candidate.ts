import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  CanonicalEventEnvelopeSchema,
  CancelDeliveryCommandSchema,
  ContactRefSchema,
  CreateDeliveryCommandSchema,
  CreateDeliveryResponseSchema,
  DeliveryAssignedPayloadSchema,
  DeliveryAttemptFailedPayloadSchema,
  DeliveryCancelledPayloadSchema,
  DeliveryCancelRefusedPayloadSchema,
  DeliveryDropoffConfirmedPayloadSchema,
  DeliveryFailedPayloadSchema,
  DeliveryOutForDeliveryPayloadSchema,
  DeliveryPickupConfirmedPayloadSchema,
  DeliveryReturnedPayloadSchema,
  GeoPointSchema,
  SetHandoverVerifierCommandSchema,
} from '../shared/schemas.ts';

type JsonRecord = Record<string, unknown>;

const DELIVERY_STATE_VALUES = [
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
] as const;

const PROXIMITY_OUTCOME_VALUES = [
  'WITHIN_RADIUS',
  'OUTSIDE_RADIUS_BLOCKED',
  'OUTSIDE_RADIUS_WARNED',
  'LOW_ACCURACY_UNVERIFIED',
  'MISSING_COORDS_UNVERIFIED',
] as const;

const EVIDENCE_TYPE_VALUES = [
  'PICKUP_PHOTO',
  'DROPOFF_PHOTO',
  'VERIFIED_HANDOVER',
  'FAILED_ATTEMPT_NOTE',
  'RETURN_PROOF',
  'ADMIN_OVERRIDE',
] as const;

const CancelDeliveryResponseSchema = z.object({
  idempotentReplay: z.boolean(),
  deliveryId: z.string().min(1),
  state: z.enum(DELIVERY_STATE_VALUES),
  outcome: z.enum(['CANCELLED', 'CANCEL_REQUESTED', 'CANCEL_REFUSED']),
  policyNote: z.string().min(1),
}).strict();

const SetHandoverVerifierResponseSchema = z.object({
  idempotentReplay: z.boolean(),
  deliveryId: z.string().min(1),
  acceptedGeneration: z.number().int().positive(),
  outcome: z.literal('VERIFIER_SET'),
  wrongCodeAttemptCountPreserved: z.number().int().nonnegative(),
}).strict();

const VerificationEvidenceSummarySchema = z.object({
  id: z.string().min(1),
  type: z.enum(EVIDENCE_TYPE_VALUES),
  contentHashSha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  proximityOutcome: z.enum(PROXIMITY_OUTCOME_VALUES).optional(),
  reviewEligible: z.boolean(),
  capturedAt: z.string().datetime(),
}).strict();

const ReadDeliveryResponseSchema = z.object({
  deliveryId: z.string().min(1),
  dispatchRequestId: z.string().min(1),
  channelId: z.string().min(1),
  state: z.enum(DELIVERY_STATE_VALUES),
  lifecycleCursor: z.number().int().nonnegative(),
  physicalAttemptCount: z.number().int().nonnegative(),
  wrongCodeAttemptCount: z.number().int().nonnegative(),
  handoverVerifiedAt: z.string().datetime().nullable(),
  lastProximityOutcome: z.enum(PROXIMITY_OUTCOME_VALUES).nullable(),
  overrideApplied: z.boolean(),
  attemptsCount: z.number().int().nonnegative(),
  verificationEvidence: z.array(VerificationEvidenceSummarySchema),
  updatedAt: z.string().datetime(),
}).strict();

const ErrorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    correlationId: z.string().min(1),
  }).strict(),
}).strict();

function stripSchemaMeta(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(stripSchemaMeta);
  }
  if (node && typeof node === 'object') {
    const out: JsonRecord = {};
    for (const [k, v] of Object.entries(node as JsonRecord)) {
      if (k === '$schema') continue;
      out[k] = stripSchemaMeta(v);
    }
    return out;
  }
  return node;
}

function toComponentSchema(schema: z.ZodType, description?: string): JsonRecord {
  const raw = stripSchemaMeta(z.toJSONSchema(schema, { unrepresentable: 'any' })) as JsonRecord;
  return description ? { description, ...raw } : raw;
}

function loadFixture(name: string): unknown {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const fixturePath = path.resolve(dir, '..', 'docs', 'api', 'fixtures', name);
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
}

function signatureParameters(): JsonRecord[] {
  return [
    { $ref: '#/components/parameters/XKeyId' },
    { $ref: '#/components/parameters/XTimestamp' },
    { $ref: '#/components/parameters/XSignature' },
  ];
}

function errorResponse(description: string, code: string, message: string): JsonRecord {
  return {
    description,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ErrorResponse' },
        example: {
          error: {
            code,
            message,
            correlationId: 'req_example001',
          },
        },
      },
    },
  };
}

function commonGatedErrors(): JsonRecord {
  return {
    '401': {
      description:
        'DEC-117 HMAC-SHA256 verification or replay check failed (`MISSING_HEADERS`, `INVALID_TIMESTAMP`, `TIMESTAMP_SKEW_EXCEEDED`, `INVALID_SIGNATURE`, or `REPLAY_DETECTED`). Unknown key IDs return generic `INVALID_SIGNATURE`.',
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ErrorResponse' },
          example: {
            error: {
              code: 'INVALID_SIGNATURE',
              message: 'Service request signature rejected (INVALID_SIGNATURE). Live integration remains disabled.',
              correlationId: 'req_example001',
            },
          },
        },
      },
    },
    '500': errorResponse(
      'Unexpected internal server error.',
      'INTERNAL_ERROR',
      'An unexpected server error occurred. Please try again later.'
    ),
    '503': errorResponse(
      'Fail-closed live integration gate. Returned before signature verification and before any database write until contract freeze and explicit owner cutover approval.',
      'LIVE_INTEGRATION_DISABLED',
      'Live Saa9vi Shipping integration is disabled pending Stage 0 contract freeze and owner approval.'
    ),
  };
}

export function buildOpenApiCandidateSpec(): JsonRecord {
  const createRequestFixture = loadFixture('create-delivery.request.json');
  const create202Fixture = loadFixture('create-delivery.response-202.json');
  const create200Fixture = loadFixture('create-delivery.response-200-replay.json');
  const cancelRequestFixture = loadFixture('cancel-delivery.request.json');
  const verifierRequestFixture = loadFixture('set-handover-verifier.request.json');
  const assignedEventFixture = loadFixture('event-envelope.delivery-assigned-v1.json');
  const cancelRefusedEventFixture = loadFixture('event-envelope.delivery-cancel-refused-v1.json');

  return {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'Saa9vi Driver Platform Integration API (Candidate Draft)',
      version: '1.0.0-candidate',
      summary: 'Draft OpenAPI 3.1 contract — NOT FROZEN; live integration disabled (503 LIVE_INTEGRATION_DISABLED).',
      description: [
        '**Status: CANDIDATE / DRAFT — NOT FROZEN.** Companion machine-readable spec to `docs/api/CONTRACT-v1-CANDIDATE.md`.',
        '',
        'All four `/api/integration/v1/*` routes remain fail-closed behind `503 LIVE_INTEGRATION_DISABLED` (before HMAC checks and before any DB write) until Stage 0 contract freeze and explicit owner cutover approval.',
        '',
        '### Request Signing (`DEC-117`)',
        'Canonical 5-segment dot-separated signing string:',
        '`<keyId>.<timestamp>.<METHOD>.<path-with-canonical-query>.<sha256-hex-of-exact-raw-body>`',
        '- `X-Key-Id`: 1–64 chars `[A-Za-z0-9_-]` (unknown key IDs rejected generically).',
        '- `X-Timestamp`: 10-digit Unix seconds (`±300 s` skew).',
        '- `X-Signature`: `v1=<64 lowercase hex>` (HMAC-SHA256, constant-time compare).',
        '- Separate key pairs per direction (outbound commands vs. inbound events); dual-key rotation (`current` + `previous`).',
        '- **Synchronous HTTP responses are unsigned over TLS 1.2+** and echo `dispatchRequestId` where applicable (no legacy `<timestamp>.<rawBody>` response signing).',
        '',
        '### Still Open Before Freeze',
        '- Inbound event signing env var names and signed-push transport URL confirmation.',
        '- Legal sign-off on 30-day handover-verifier purge (`DP-10`).',
        '- `edu-commerce` `ADR-017 §8.3` payload/signing reference alignment.',
        '- Operations staffing confirmation for `SUPERVISED_SINGLE_PARTNER` mode vs. PR 5 `autoDispatch`.',
        '- Explicit owner freeze authorization and GitHub push of accepted `ADR-001`.',
      ].join('\n'),
    },
    servers: [
      {
        url: 'https://{driverPlatformHost}',
        description: 'Placeholder host — live integration is DISABLED (`503 LIVE_INTEGRATION_DISABLED`).',
        variables: {
          driverPlatformHost: {
            default: 'driver-platform.example.invalid',
          },
        },
      },
    ],
    tags: [
      {
        name: 'Commands',
        description: 'Signed outbound commands from Saa9vi Shipping to Saa9vi Driver Platform.',
      },
      {
        name: 'Queries',
        description: 'Signed read-only delivery summaries (no buyer phone/address dump, plaintext code, or verifier digest).',
      },
      {
        name: 'Events (Candidate Webhook)',
        description:
          'Canonical v1 Driver Platform → Saa9vi Shipping event envelopes. Push URL and inbound env var names remain open before freeze.',
      },
    ],
    security: [
      {
        HmacKeyId: [],
        HmacTimestamp: [],
        HmacSignature: [],
      },
    ],
    paths: {
      '/api/integration/v1/deliveries': {
        post: {
          operationId: 'createDelivery',
          tags: ['Commands'],
          summary: 'Accept a new single-leg local delivery dispatch request (`create`)',
          description: [
            'Idempotency key: `dispatchRequestId` (permanently `UNIQUE` on `deliveries.dispatch_request_id`).',
            '- `202 Accepted` (`idempotentReplay: false`): durably accepted in `QUEUED` (sets `dispatchStatus = ACCEPTED` on Saa9vi).',
            '- `200 OK` (`idempotentReplay: true`): exact raw-body hash matches prior accepted request.',
            '- `409 IDEMPOTENCY_CONFLICT`: mismatched raw-body hash, or late replay after 30-day inbox retention where the permanent delivery row already exists.',
            '- Unknown fields (top-level or nested) are rejected by strict validation, including removed legacy fields (`providerLane`, `orderId`, `itemCount`, `requestedAt`).',
          ].join('\n'),
          parameters: signatureParameters(),
          requestBody: {
            required: true,
            description: 'Strict v1 create payload. Retries must resend the byte-identical raw body.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateDeliveryCommand' },
                example: createRequestFixture,
              },
            },
          },
          responses: {
            '200': {
              description: 'Idempotent replay of an already-accepted dispatch request (exact same 6-field shape as `202`).',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CreateDeliveryResponse' },
                  example: create200Fixture,
                },
              },
            },
            '202': {
              description: 'Dispatch request durably accepted (`QUEUED`). Unsigned over TLS 1.2+.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CreateDeliveryResponse' },
                  example: create202Fixture,
                },
              },
            },
            '400': errorResponse(
              'Schema validation failed (`INVALID_CREATE_PAYLOAD`), including unknown fields or non-E.164 phone numbers.',
              'INVALID_CREATE_PAYLOAD',
              'Expected E.164 phone number (e.g. +919876543210)'
            ),
            '409': errorResponse(
              'Reused `dispatchRequestId` with mismatched raw-body SHA-256 hash, or permanent delivery row already exists past 30-day inbox retention.',
              'IDEMPOTENCY_CONFLICT',
              'dispatchRequestId was already used with a different request payload.'
            ),
            '422': errorResponse(
              'No enabled operational zone covers the requested pincode or `distanceKm` exceeds the zone/7 km cap (`OUT_OF_RANGE`).',
              'OUT_OF_RANGE',
              'No enabled operational zone covers pincode 560038.'
            ),
            ...commonGatedErrors(),
          },
        },
      },
      '/api/integration/v1/deliveries/cancel': {
        post: {
          operationId: 'cancelDelivery',
          tags: ['Commands'],
          summary: 'Request cancellation of an existing delivery (`cancel`)',
          description: [
            'One-shot per `dispatchRequestId` (idempotency key: `cancel:${dispatchRequestId}`).',
            '- `QUEUED` / `ASSIGNING`: transitions immediately to `CANCELLED` and emits `DELIVERY_CANCELLED_V1`.',
            '- `ACCEPTED` / `CANCEL_REQUESTED`: acknowledgement-first transition to `CANCEL_REQUESTED` pending Ops/rider decision.',
            '- Non-terminal post-pickup states: returns `outcome: "CANCEL_REFUSED"` and emits `DELIVERY_CANCEL_REFUSED_V1` strictly once with `{ reason, finalRefusal: true }`.',
            '- Terminal states (`DELIVERED`, `RETURNED`, `FAILED`): first-ever cancel returns synchronous `200` with `outcome: "CANCEL_REFUSED"` and emits **no** `DELIVERY_CANCEL_REFUSED_V1` event.',
            '- Already `CANCELLED`: returns `200` with `outcome: "CANCELLED"`.',
          ].join('\n'),
          parameters: signatureParameters(),
          requestBody: {
            required: true,
            description: 'Strict v1 cancel payload. Retries must resend the byte-identical raw body.',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CancelDeliveryCommand' },
                example: cancelRequestFixture,
              },
            },
          },
          responses: {
            '200': {
              description: 'Cancellation outcome or idempotent replay (`idempotentReplay: true`). Unsigned over TLS 1.2+.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CancelDeliveryResponse' },
                  example: {
                    idempotentReplay: false,
                    deliveryId: 'del_example01',
                    state: 'CANCELLED',
                    outcome: 'CANCELLED',
                    policyNote: 'Immediate cancel before rider acceptance.',
                  },
                },
              },
            },
            '400': errorResponse(
              'Schema validation failed (`INVALID_CANCEL_PAYLOAD`).',
              'INVALID_CANCEL_PAYLOAD',
              'Invalid cancel request payload.'
            ),
            '404': errorResponse(
              'No delivery found for `dispatchRequestId` (`DELIVERY_NOT_FOUND`).',
              'DELIVERY_NOT_FOUND',
              'No delivery found for dr_01950f4b-8a22-7c10-9f0e-4b1d2e3f4a5b.'
            ),
            '409': errorResponse(
              'Reused `cancel:${dispatchRequestId}` idempotency key with a different raw-body hash (`IDEMPOTENCY_CONFLICT`). Refusals are final.',
              'IDEMPOTENCY_CONFLICT',
              'Cancel command idempotency key was already used with a different request payload.'
            ),
            ...commonGatedErrors(),
          },
        },
      },
      '/api/integration/v1/handover-verifiers': {
        post: {
          operationId: 'setHandoverVerifier',
          tags: ['Commands'],
          summary: 'Register a peppered handover-code verifier (`setHandoverVerifier`)',
          description: [
            'Idempotency key: `${deliveryId}:gen:${verifierGeneration}`.',
            'Plaintext buyer handover codes are **never** accepted, stored, or logged.',
            '- `DEC-117` Option A construction (`hmac-sha256-pepper-v1`): `HMAC-SHA256(pepper, "saa9vi-handover-v1" 0x1F deliveryId 0x1F verifierGeneration 0x1F saltHex 0x1F code)`.',
            '- `verifierGeneration` must be strictly increasing for new codes.',
            '- Never resets wrong-code attempt counter or lockout (5 tries / 15 min).',
          ].join('\n'),
          parameters: signatureParameters(),
          requestBody: {
            required: true,
            description: 'Strict v1 verifier payload (`algorithmLabel: "hmac-sha256-pepper-v1"`).',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SetHandoverVerifierCommand' },
                example: verifierRequestFixture,
              },
            },
          },
          responses: {
            '200': {
              description: 'Verifier accepted or idempotent replay (`idempotentReplay: true`). Unsigned over TLS 1.2+.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SetHandoverVerifierResponse' },
                  example: {
                    idempotentReplay: false,
                    deliveryId: 'del_example01',
                    acceptedGeneration: 1,
                    outcome: 'VERIFIER_SET',
                    wrongCodeAttemptCountPreserved: 0,
                  },
                },
              },
            },
            '400': errorResponse(
              'Schema validation failed (`INVALID_VERIFIER_PAYLOAD`), e.g. wrong `algorithmLabel` or non-lowercase hex.',
              'INVALID_VERIFIER_PAYLOAD',
              'Invalid verifier payload.'
            ),
            '404': errorResponse(
              'Delivery not found (`DELIVERY_NOT_FOUND`).',
              'DELIVERY_NOT_FOUND',
              'Delivery del_example01 not found.'
            ),
            '409': {
              description:
                '`IDEMPOTENCY_CONFLICT` (same `${deliveryId}:gen:${verifierGeneration}` with different body hash) or `STALE_VERIFIER_GENERATION` (generation `<=` current generation).',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                  examples: {
                    idempotencyConflict: {
                      value: {
                        error: {
                          code: 'IDEMPOTENCY_CONFLICT',
                          message: 'Verifier generation idempotency key was already used with a different request payload.',
                          correlationId: 'req_example001',
                        },
                      },
                    },
                    staleGeneration: {
                      value: {
                        error: {
                          code: 'STALE_VERIFIER_GENERATION',
                          message: 'Verifier generation 1 must be strictly greater than current generation 2.',
                          correlationId: 'req_example001',
                        },
                      },
                    },
                  },
                },
              },
            },
            ...commonGatedErrors(),
          },
        },
      },
      '/api/integration/v1/deliveries/{ref}': {
        get: {
          operationId: 'readDelivery',
          tags: ['Queries'],
          summary: 'Read non-PII delivery status summary (`read`)',
          description:
            'Accepts either `deliveryId` (`del_...`) or `dispatchRequestId` (`dr_...`). Never exposes buyer address/phone dump, plaintext code, or verifier digest.',
          parameters: [
            {
              name: 'ref',
              in: 'path',
              required: true,
              description: 'Driver Platform `deliveryId` or Saa9vi `dispatchRequestId`.',
              schema: { type: 'string', minLength: 1, maxLength: 120 },
              example: 'dr_01950f4b-8a22-7c10-9f0e-4b1d2e3f4a5b',
            },
            ...signatureParameters(),
          ],
          responses: {
            '200': {
              description: 'Read-only delivery summary. Unsigned over TLS 1.2+.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ReadDeliveryResponse' },
                  example: {
                    deliveryId: 'del_example01',
                    dispatchRequestId: 'dr_01950f4b-8a22-7c10-9f0e-4b1d2e3f4a5b',
                    channelId: 'ch_pilot_blr_01',
                    state: 'QUEUED',
                    lifecycleCursor: 1,
                    physicalAttemptCount: 0,
                    wrongCodeAttemptCount: 0,
                    handoverVerifiedAt: null,
                    lastProximityOutcome: null,
                    overrideApplied: false,
                    attemptsCount: 0,
                    verificationEvidence: [],
                    updatedAt: '2027-01-01T12:00:00.000Z',
                  },
                },
              },
            },
            '404': errorResponse(
              'No delivery found for the supplied `ref` (`DELIVERY_NOT_FOUND`).',
              'DELIVERY_NOT_FOUND',
              'No delivery found for dr_01950f4b-8a22-7c10-9f0e-4b1d2e3f4a5b.'
            ),
            ...commonGatedErrors(),
          },
        },
      },
    },
    webhooks: {
      deliveryLifecycleEvent: {
        post: {
          operationId: 'onDeliveryLifecycleEvent',
          tags: ['Events (Candidate Webhook)'],
          summary: 'Canonical v1 lifecycle event pushed from Driver Platform to Saa9vi Shipping',
          description: [
            '**Draft webhook contract — push URL and inbound signing env var names are still open before freeze.**',
            'Signed using the separate inbound `DEC-117` HMAC-SHA256 key pair (`X-Key-Id`, `X-Timestamp`, `X-Signature: v1=...`).',
            '- `DELIVERY_ASSIGNED_V1` is evidence/tracking only; never changes `dispatchStatus`.',
            '- `DELIVERY_RETURNED_V1` is evidence-only until `ADR-011 §8` closes.',
            '- `DELIVERY_CANCEL_REFUSED_V1` fires strictly once per refused non-terminal cancel command with `{ reason, finalRefusal: true }`.',
            '- Driver Platform outbound retries: `5` attempts with exponential backoff before quarantine/DLQ (`10 s` timeout).',
          ].join('\n'),
          parameters: signatureParameters(),
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CanonicalEventEnvelope' },
                examples: {
                  deliveryAssigned: { value: assignedEventFixture },
                  deliveryCancelRefused: { value: cancelRefusedEventFixture },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Event accepted and deduplicated by `eventId`.',
            },
            '401': {
              description: 'Inbound HMAC-SHA256 verification or replay check failed.',
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        HmacKeyId: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Key-Id',
          description: 'Active signing key identifier (1–64 chars `[A-Za-z0-9_-]`).',
        },
        HmacTimestamp: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Timestamp',
          description: '10-digit Unix timestamp in seconds (`±300 s` allowed skew).',
        },
        HmacSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Signature',
          description:
            'DEC-117 signature `v1=<64 lowercase hex>` computed via HMAC-SHA256 over `<keyId>.<timestamp>.<METHOD>.<path-with-canonical-query>.<sha256-hex-of-exact-raw-body>`.',
        },
      },
      parameters: {
        XKeyId: {
          name: 'X-Key-Id',
          in: 'header',
          required: true,
          description: 'Key identifier (`1–64` chars `[A-Za-z0-9_-]`). Unknown key IDs fail generically.',
          schema: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]{1,64}$' },
          example: 'sa9_out_2027_01',
        },
        XTimestamp: {
          name: 'X-Timestamp',
          in: 'header',
          required: true,
          description: '10-digit Unix seconds timestamp within `±300 s` of server clock.',
          schema: { type: 'string', pattern: '^\\d{10}$' },
          example: '1798761600',
        },
        XSignature: {
          name: 'X-Signature',
          in: 'header',
          required: true,
          description: 'Lowercase hex HMAC-SHA256 prefixed with `v1=`.',
          schema: { type: 'string', pattern: '^v1=[0-9a-f]{64}$' },
          example: 'v1=00096fa7aa17044e359ded035627fc47acbd7da2848f55bba9eb266d8c2e8f6b',
        },
      },
      schemas: {
        GeoPoint: toComponentSchema(GeoPointSchema, 'Optional geographic coordinates with optional accuracy in meters.'),
        ContactRef: toComponentSchema(
          ContactRefSchema,
          'Strict pickup/drop contact reference. Phone must already be E.164 (country-code normalization belongs on Saa9vi per DEC-114).'
        ),
        CreateDeliveryCommand: toComponentSchema(
          CreateDeliveryCommandSchema,
          'Candidate v1 DTO for POST /api/integration/v1/deliveries (`DEC-107`–`DEC-114`). Rejects unknown fields including removed `providerLane`, `orderId`, `itemCount`, and `requestedAt`.'
        ),
        CreateDeliveryResponse: toComponentSchema(
          CreateDeliveryResponseSchema,
          'Locked 6-field JSON response shared by both HTTP 202 (new) and HTTP 200 (idempotent replay).'
        ),
        CancelDeliveryCommand: toComponentSchema(
          CancelDeliveryCommandSchema,
          'Candidate v1 DTO for POST /api/integration/v1/deliveries/cancel (one-shot per dispatchRequestId).'
        ),
        CancelDeliveryResponse: toComponentSchema(
          CancelDeliveryResponseSchema,
          'Synchronous response returned by POST /api/integration/v1/deliveries/cancel.'
        ),
        SetHandoverVerifierCommand: toComponentSchema(
          SetHandoverVerifierCommandSchema,
          'Candidate v1 DTO for POST /api/integration/v1/handover-verifiers (`hmac-sha256-pepper-v1`). Never accepts plaintext codes.'
        ),
        SetHandoverVerifierResponse: toComponentSchema(
          SetHandoverVerifierResponseSchema,
          'Synchronous response returned by POST /api/integration/v1/handover-verifiers.'
        ),
        ReadDeliveryResponse: toComponentSchema(
          ReadDeliveryResponseSchema,
          'Non-PII delivery status summary returned by GET /api/integration/v1/deliveries/{ref}.'
        ),
        VerificationEvidenceSummary: toComponentSchema(
          VerificationEvidenceSummarySchema,
          'Summary metadata for an evidence record (no blob URL or buyer PII).'
        ),
        ErrorResponse: toComponentSchema(
          ErrorResponseSchema,
          'Standard JSON error envelope emitted by Express error middleware.'
        ),
        DeliveryAssignedPayload: toComponentSchema(
          DeliveryAssignedPayloadSchema,
          'Evidence/tracking only; never changes dispatchStatus on Saa9vi.'
        ),
        DeliveryPickupConfirmedPayload: toComponentSchema(DeliveryPickupConfirmedPayloadSchema),
        DeliveryOutForDeliveryPayload: toComponentSchema(DeliveryOutForDeliveryPayloadSchema),
        DeliveryAttemptFailedPayload: toComponentSchema(DeliveryAttemptFailedPayloadSchema),
        DeliveryDropoffConfirmedPayload: toComponentSchema(DeliveryDropoffConfirmedPayloadSchema),
        DeliveryReturnedPayload: toComponentSchema(
          DeliveryReturnedPayloadSchema,
          'Evidence-only until ADR-011 defines commercial returns.'
        ),
        DeliveryFailedPayload: toComponentSchema(DeliveryFailedPayloadSchema),
        DeliveryCancelledPayload: toComponentSchema(DeliveryCancelledPayloadSchema),
        DeliveryCancelRefusedPayload: toComponentSchema(
          DeliveryCancelRefusedPayloadSchema,
          'Emitted strictly once per refused non-terminal cancel command.'
        ),
        CanonicalEventEnvelope: toComponentSchema(
          CanonicalEventEnvelopeSchema,
          'Strict discriminated union over all 9 canonical v1 events (`DP-05`).'
        ),
      },
    },
  };
}

export function writeOpenApiCandidateSpec(targetPath?: string): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const outPath = targetPath ?? path.resolve(dir, '..', 'docs', 'api', 'openapi-v1-candidate.json');
  const spec = buildOpenApiCandidateSpec();
  fs.writeFileSync(outPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return outPath;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const written = writeOpenApiCandidateSpec();
  console.log(`Generated draft OpenAPI 3.1 spec at ${written}`);
}
