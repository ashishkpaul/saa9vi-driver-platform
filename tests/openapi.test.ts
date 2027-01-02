import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CanonicalEventEnvelopeSchema,
  CancelDeliveryCommandSchema,
  CreateDeliveryCommandSchema,
  CreateDeliveryResponseSchema,
  SetHandoverVerifierCommandSchema,
} from '../shared/schemas.ts';
import { buildOpenApiCandidateSpec } from '../scripts/generate-openapi-candidate.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SPEC_PATH = path.join(ROOT, 'docs', 'api', 'openapi-v1-candidate.json');
const FIXTURES_DIR = path.join(ROOT, 'docs', 'api', 'fixtures');

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

test('draft OpenAPI 3.1 spec matches generator output without drift', () => {
  const onDisk = readJson(SPEC_PATH);
  const generated = buildOpenApiCandidateSpec();
  assert.deepEqual(onDisk, generated, 'Run `npm run openapi:generate` to sync docs/api/openapi-v1-candidate.json');
});

test('draft OpenAPI 3.1 spec enforces governance, security headers, and strict schema invariants', () => {
  const spec = readJson(SPEC_PATH);
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.jsonSchemaDialect, 'https://json-schema.org/draft/2020-12/schema');

  const info = spec.info as { version: string; summary: string };
  assert.equal(info.version, '1.0.0-candidate');
  assert.match(info.summary, /NOT FROZEN/i);
  assert.match(info.summary, /503 LIVE_INTEGRATION_DISABLED/);

  const paths = spec.paths as Record<string, Record<string, { responses: Record<string, unknown>; parameters?: unknown[] }>>;
  const expectedOps: Array<[string, string]> = [
    ['/api/integration/v1/deliveries', 'post'],
    ['/api/integration/v1/deliveries/cancel', 'post'],
    ['/api/integration/v1/handover-verifiers', 'post'],
    ['/api/integration/v1/deliveries/{ref}', 'get'],
  ];
  for (const [route, method] of expectedOps) {
    const op = paths[route]?.[method];
    assert.ok(op, `Missing operation ${method.toUpperCase()} ${route}`);
    assert.ok(op.responses['401'], `Missing 401 on ${method.toUpperCase()} ${route}`);
    assert.ok(op.responses['503'], `Missing 503 LIVE_INTEGRATION_DISABLED on ${method.toUpperCase()} ${route}`);
    const refs = (op.parameters ?? []).map((p) => (p as { $ref?: string }).$ref);
    assert.ok(refs.includes('#/components/parameters/XKeyId'));
    assert.ok(refs.includes('#/components/parameters/XTimestamp'));
    assert.ok(refs.includes('#/components/parameters/XSignature'));
  }

  // Create route must expose both 202 (new) and 200 (idempotent replay)
  assert.ok(paths['/api/integration/v1/deliveries'].post.responses['202']);
  assert.ok(paths['/api/integration/v1/deliveries'].post.responses['200']);

  const schemas = (spec.components as { schemas: Record<string, Record<string, unknown>> }).schemas;

  // Excluded legacy fields must never appear on CreateDeliveryCommand
  const createProps = schemas.CreateDeliveryCommand.properties as Record<string, unknown>;
  for (const forbidden of ['providerLane', 'orderId', 'itemCount', 'requestedAt']) {
    assert.equal(forbidden in createProps, false, `Legacy field ${forbidden} must not appear in CreateDeliveryCommand`);
  }
  assert.equal(schemas.CreateDeliveryCommand.additionalProperties, false);

  // CreateDeliveryResponse locked to exact 6 fields
  const createRespProps = Object.keys(schemas.CreateDeliveryResponse.properties as Record<string, unknown>).sort();
  assert.deepEqual(createRespProps, [
    'deliveryId',
    'dispatchRequestId',
    'idempotentReplay',
    'lifecycleCursor',
    'operationalZoneCode',
    'state',
  ]);
  assert.equal(schemas.CreateDeliveryResponse.additionalProperties, false);

  // Handover verifier must use hmac-sha256-pepper-v1 and lowercase hex lengths
  const verifierProps = schemas.SetHandoverVerifierCommand.properties as Record<string, Record<string, unknown>>;
  assert.equal(verifierProps.algorithmLabel.const, 'hmac-sha256-pepper-v1');
  assert.equal(verifierProps.saltHex.pattern, '^[0-9a-f]{32}$');
  assert.equal(verifierProps.verifierHex.pattern, '^[0-9a-f]{64}$');

  // Cancel-refused payload must use finalRefusal: true (never stale draft field)
  const cancelRefusedProps = schemas.DeliveryCancelRefusedPayload.properties as Record<string, Record<string, unknown>>;
  assert.equal(cancelRefusedProps.finalRefusal.const, true);
  assert.equal('proposedEventPendingContractFreeze' in cancelRefusedProps, false);

  // Returned event stays evidence-only until ADR-011 closes
  const returnedProps = schemas.DeliveryReturnedPayload.properties as Record<string, Record<string, unknown>>;
  assert.equal(returnedProps.evidenceOnlyPendingAdr011.const, true);

  // All 9 canonical events represented in discriminated union oneOf
  const envelopeVariants = schemas.CanonicalEventEnvelope.oneOf as Array<{ properties: { event: { const: string } } }>;
  assert.equal(envelopeVariants.length, 9);
  const eventNames = envelopeVariants.map((v) => v.properties.event.const).sort();
  assert.deepEqual(eventNames, [
    'DELIVERY_ASSIGNED_V1',
    'DELIVERY_ATTEMPT_FAILED_V1',
    'DELIVERY_CANCELLED_V1',
    'DELIVERY_CANCEL_REFUSED_V1',
    'DELIVERY_DROPOFF_CONFIRMED_V1',
    'DELIVERY_FAILED_V1',
    'DELIVERY_OUT_FOR_DELIVERY_V1',
    'DELIVERY_PICKUP_CONFIRMED_V1',
    'DELIVERY_RETURNED_V1',
  ]);
});

test('all docs/api/fixtures conform to the Zod schemas backing the OpenAPI 3.1 spec', () => {
  assert.ok(CreateDeliveryCommandSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'create-delivery.request.json'))).success);
  assert.ok(CreateDeliveryResponseSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'create-delivery.response-202.json'))).success);
  assert.ok(CreateDeliveryResponseSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'create-delivery.response-200-replay.json'))).success);
  assert.ok(CancelDeliveryCommandSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'cancel-delivery.request.json'))).success);
  assert.ok(SetHandoverVerifierCommandSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'set-handover-verifier.request.json'))).success);
  assert.ok(CanonicalEventEnvelopeSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'event-envelope.delivery-assigned-v1.json'))).success);
  assert.ok(CanonicalEventEnvelopeSchema.safeParse(readJson(path.join(FIXTURES_DIR, 'event-envelope.delivery-cancel-refused-v1.json'))).success);
});
