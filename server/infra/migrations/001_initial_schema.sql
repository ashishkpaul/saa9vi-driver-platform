-- Saa9vi Driver Platform — Proposed Initial PostgreSQL Schema (Reference Migration 001)
-- Status: Reference only — NOT executed in Demo / Mock Mode.
-- Requires owner approval of PostgreSQL provider, migration tooling, and Legal retention rules.

CREATE TABLE IF NOT EXISTS regions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS operational_zones (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  region_id TEXT NOT NULL REFERENCES regions(id),
  name TEXT NOT NULL,
  description TEXT,
  pincodes TEXT[] NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  local_distance_cap_km NUMERIC(4,2) NOT NULL CHECK (local_distance_cap_km <= 7.0),
  max_delivery_attempts INTEGER NOT NULL DEFAULT 2,
  max_pin_accuracy_m INTEGER NOT NULL DEFAULT 100,
  center_lat DOUBLE PRECISION NOT NULL,
  center_lng DOUBLE PRECISION NOT NULL,
  radius_km NUMERIC(4,2) NOT NULL DEFAULT 7.0,
  active_capacity_limit INTEGER NOT NULL DEFAULT 40,
  working_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5,6}',
  working_hours_start TEXT NOT NULL DEFAULT '08:00',
  working_hours_end TEXT NOT NULL DEFAULT '21:00',
  blackout_dates TEXT[] NOT NULL DEFAULT '{}',
  assigned_manager_ids TEXT[] NOT NULL DEFAULT '{}',
  -- Reference only; never replaces Saa9vi commercial DispatchZoneConfig
  saa9vi_dispatch_zone_ref TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS fleet_partners (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  legal_name TEXT NOT NULL,
  verification_state TEXT NOT NULL CHECK (verification_state IN ('PENDING_REVIEW','APPROVED','SUSPENDED','REJECTED')),
  zone_ids TEXT[] NOT NULL,
  daily_capacity INTEGER NOT NULL,
  contact_ref TEXT NOT NULL,
  compliance_ref TEXT NOT NULL,
  application_notes TEXT,
  internal_notes TEXT,
  status_reason TEXT,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  suspended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS partner_documents (
  id TEXT PRIMARY KEY,
  partner_id TEXT NOT NULL REFERENCES fleet_partners(id),
  type TEXT NOT NULL,
  reference_code TEXT NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS drivers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone_masked TEXT NOT NULL,
  vehicle_label TEXT NOT NULL,
  partner_id TEXT REFERENCES fleet_partners(id),
  zone_ids TEXT[] NOT NULL,
  verification_state TEXT NOT NULL CHECK (verification_state IN ('PENDING_REVIEW','APPROVED','SUSPENDED','DOCUMENTS_EXPIRED')),
  status_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS platform_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('SUPER_ADMIN','REGIONAL_ADMIN','ZONE_ADMIN','PARTNER_ADMIN','RIDER')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_region_ids TEXT[] NOT NULL DEFAULT '{}',
  assigned_zone_ids TEXT[] NOT NULL DEFAULT '{}',
  partner_id TEXT REFERENCES fleet_partners(id),
  driver_id TEXT REFERENCES drivers(id),
  can_override BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at TIMESTAMPTZ,
  invited_by TEXT,
  status_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  dispatch_request_id TEXT NOT NULL UNIQUE,
  saa9vi_fulfillment_ref TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  saa9vi_zone_id TEXT NOT NULL,
  operational_zone_id TEXT NOT NULL REFERENCES operational_zones(id),
  provider_lane TEXT NOT NULL CHECK (provider_lane IN ('LOCAL_HUB','LOCAL_FLEET_PARTNER')),
  state TEXT NOT NULL,
  distance_km NUMERIC(5,2) NOT NULL,
  pickup_json JSONB NOT NULL,
  drop_json JSONB NOT NULL,
  drop_masked_at TIMESTAMPTZ,
  drop_purge_scheduled_at TIMESTAMPTZ,
  acceptance_window_expires_at TIMESTAMPTZ NOT NULL,
  assigned_driver_id TEXT REFERENCES drivers(id),
  assigned_partner_id TEXT REFERENCES fleet_partners(id),
  current_verifier_generation INTEGER NOT NULL DEFAULT 0,
  physical_attempt_count INTEGER NOT NULL DEFAULT 0,
  max_delivery_attempts INTEGER NOT NULL DEFAULT 2,
  wrong_code_attempt_count INTEGER NOT NULL DEFAULT 0,
  handover_locked_until TIMESTAMPTZ,
  handover_verified_at TIMESTAMPTZ,
  last_proximity_outcome TEXT,
  override_applied BOOLEAN NOT NULL DEFAULT FALSE,
  lifecycle_cursor INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS handover_verifiers (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id),
  generation INTEGER NOT NULL,
  salt_hex TEXT NOT NULL,
  verifier_hex TEXT NOT NULL,
  algorithm_label TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (delivery_id, generation)
);

CREATE TABLE IF NOT EXISTS command_inbox (
  command_id TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash_sha256 TEXT NOT NULL,
  signature_status TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  delivery_id TEXT,
  outcome_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  UNIQUE (operation, idempotency_key)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  event_id UUID PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id),
  envelope_json JSONB NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_records (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  is_override BOOLEAN NOT NULL DEFAULT FALSE,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deliveries_zone_state ON deliveries(operational_zone_id, state);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_records(target_type, target_id);
