CREATE TABLE "assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"driver_id" text NOT NULL,
	"partner_id" text,
	"assigned_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"release_reason" text,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_records" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"reason" text NOT NULL,
	"correlation_id" text NOT NULL,
	"summary" text NOT NULL,
	"is_override" boolean DEFAULT false NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" text NOT NULL,
	"auth_provider" text DEFAULT 'FIREBASE' NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	CONSTRAINT "auth_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "backup_records" (
	"id" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"operation" text DEFAULT 'EXPORT' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"size_bytes" integer NOT NULL,
	"checksum_sha256" text NOT NULL,
	"record_counts_json" jsonb NOT NULL,
	"note" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "command_inbox" (
	"command_id" text PRIMARY KEY NOT NULL,
	"operation" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash_sha256" text NOT NULL,
	"signature_status" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"status" text NOT NULL,
	"delivery_id" text,
	"outcome_code" text,
	"error_message" text,
	"attempts" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"dispatch_request_id" text NOT NULL,
	"saa9vi_fulfillment_ref" text NOT NULL,
	"channel_id" text NOT NULL,
	"saa9vi_zone_id" text NOT NULL,
	"operational_zone_id" text NOT NULL,
	"provider_lane" text NOT NULL,
	"state" text NOT NULL,
	"distance_km" numeric(5, 2) NOT NULL,
	"pickup_json" jsonb NOT NULL,
	"drop_json" jsonb NOT NULL,
	"drop_masked_at" timestamp with time zone,
	"drop_purge_scheduled_at" timestamp with time zone,
	"acceptance_window_expires_at" timestamp with time zone NOT NULL,
	"constraints_note" text,
	"assigned_driver_id" text,
	"assigned_partner_id" text,
	"current_verifier_generation" integer DEFAULT 0 NOT NULL,
	"physical_attempt_count" integer DEFAULT 0 NOT NULL,
	"max_delivery_attempts" integer DEFAULT 2 NOT NULL,
	"wrong_code_attempt_count" integer DEFAULT 0 NOT NULL,
	"handover_locked_until" timestamp with time zone,
	"handover_verified_at" timestamp with time zone,
	"last_proximity_outcome" text,
	"failure_reason" text,
	"cancel_reason" text,
	"return_reason" text,
	"override_applied" boolean DEFAULT false NOT NULL,
	"lifecycle_cursor" integer DEFAULT 1 NOT NULL,
	"state_history_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deliveries_dispatch_request_id_unique" UNIQUE("dispatch_request_id")
);
--> statement-breakpoint
CREATE TABLE "delivery_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"driver_id" text NOT NULL,
	"outcome" text NOT NULL,
	"reason_code" text NOT NULL,
	"notes" text NOT NULL,
	"timestamp" timestamp with time zone NOT NULL,
	"evidence_id" text
);
--> statement-breakpoint
CREATE TABLE "delivery_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"type" text NOT NULL,
	"object_key" text NOT NULL,
	"content_hash_sha256" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"source" text NOT NULL,
	"notes" text,
	"proximity_outcome" text,
	"distance_from_drop_m" double precision,
	"review_eligible" boolean DEFAULT true NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"retention_expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "driver_offers" (
	"id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"driver_id" text NOT NULL,
	"zone_id" text NOT NULL,
	"offered_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone,
	"outcome" text NOT NULL,
	"decline_reason" text
);
--> statement-breakpoint
CREATE TABLE "drivers" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"phone_masked" text NOT NULL,
	"vehicle_label" text NOT NULL,
	"partner_id" text,
	"zone_ids" text[] NOT NULL,
	"verification_state" text NOT NULL,
	"documents_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drivers_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "fake_shipping_inbox" (
	"dispatch_request_id" text PRIMARY KEY NOT NULL,
	"fulfillment_ref" text NOT NULL,
	"channel_id" text NOT NULL,
	"delivery_id" text,
	"last_known_driver_state" text,
	"received_event_ids" text[] DEFAULT '{}' NOT NULL,
	"last_event" text,
	"simulated_plaintext_code" text,
	"simulated_verifier_generation" integer DEFAULT 0 NOT NULL,
	"note" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet_partners" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"display_name" text NOT NULL,
	"legal_name" text NOT NULL,
	"verification_state" text NOT NULL,
	"zone_ids" text[] NOT NULL,
	"daily_capacity" integer NOT NULL,
	"contact_ref" text NOT NULL,
	"compliance_ref" text NOT NULL,
	"application_notes" text,
	"internal_notes" text,
	"documents_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status_reason" text,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"suspended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fleet_partners_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "handover_verifiers" (
	"id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"generation" integer NOT NULL,
	"salt_hex" text NOT NULL,
	"verifier_hex" text NOT NULL,
	"algorithm_label" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operational_zones" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"region_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"pincodes" text[] NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"local_distance_cap_km" numeric(4, 2) NOT NULL,
	"max_delivery_attempts" integer DEFAULT 2 NOT NULL,
	"max_pin_accuracy_m" integer DEFAULT 100 NOT NULL,
	"center_lat" double precision NOT NULL,
	"center_lng" double precision NOT NULL,
	"radius_km" numeric(4, 2) DEFAULT '7.00' NOT NULL,
	"active_capacity_limit" integer DEFAULT 40 NOT NULL,
	"working_days" smallint[] DEFAULT '{1,2,3,4,5,6}' NOT NULL,
	"working_hours_start" text DEFAULT '07:00' NOT NULL,
	"working_hours_end" text DEFAULT '22:00' NOT NULL,
	"blackout_dates" text[] DEFAULT '{}' NOT NULL,
	"assigned_manager_ids" text[] DEFAULT '{}' NOT NULL,
	"saa9vi_dispatch_zone_ref" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operational_zones_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"envelope_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"next_retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	"locked_by" text,
	"last_error" text,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"settings_json" jsonb NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_users" (
	"id" text PRIMARY KEY NOT NULL,
	"uid" text,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"assigned_region_ids" text[] DEFAULT '{}' NOT NULL,
	"assigned_zone_ids" text[] DEFAULT '{}' NOT NULL,
	"partner_id" text,
	"driver_id" text,
	"can_override" boolean DEFAULT false NOT NULL,
	"last_login_at" timestamp with time zone,
	"invited_by" text,
	"status_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_users_uid_unique" UNIQUE("uid"),
	CONSTRAINT "platform_users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "quarantined_events" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"source" text NOT NULL,
	"delivery_id" text,
	"reason" text NOT NULL,
	"payload_hash_sha256" text NOT NULL,
	"signature_result" text NOT NULL,
	"review_status" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolution_note" text,
	"resolved_by" text,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "reconciliation_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"ran_at" timestamp with time zone NOT NULL,
	"checked_commands" integer NOT NULL,
	"checked_deliveries" integer NOT NULL,
	"checked_outbox" integer NOT NULL,
	"issues_json" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "regions" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "regions_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "seen_signatures" (
	"replay_key" text PRIMARY KEY NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settings_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"section" text NOT NULL,
	"actor_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"reason" text NOT NULL,
	"summary" text NOT NULL,
	"changed_keys" text[] DEFAULT '{}' NOT NULL,
	"snapshot_json" jsonb NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracking_samples" (
	"id" text PRIMARY KEY NOT NULL,
	"delivery_id" text NOT NULL,
	"driver_id" text NOT NULL,
	"location_json" jsonb NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "worker_heartbeats" (
	"worker_id" text PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_cycle_at" timestamp with time zone,
	"last_status" text DEFAULT 'HEALTHY' NOT NULL,
	"last_summary_json" jsonb,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_partner_id_fleet_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."fleet_partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_platform_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."platform_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_operational_zone_id_operational_zones_id_fk" FOREIGN KEY ("operational_zone_id") REFERENCES "public"."operational_zones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_assigned_driver_id_drivers_id_fk" FOREIGN KEY ("assigned_driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_assigned_partner_id_fleet_partners_id_fk" FOREIGN KEY ("assigned_partner_id") REFERENCES "public"."fleet_partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_evidence" ADD CONSTRAINT "delivery_evidence_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_offers" ADD CONSTRAINT "driver_offers_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_offers" ADD CONSTRAINT "driver_offers_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "driver_offers" ADD CONSTRAINT "driver_offers_zone_id_operational_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."operational_zones"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drivers" ADD CONSTRAINT "drivers_partner_id_fleet_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."fleet_partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handover_verifiers" ADD CONSTRAINT "handover_verifiers_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_zones" ADD CONSTRAINT "operational_zones_region_id_regions_id_fk" FOREIGN KEY ("region_id") REFERENCES "public"."regions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_users" ADD CONSTRAINT "platform_users_partner_id_fleet_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."fleet_partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_users" ADD CONSTRAINT "platform_users_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_samples" ADD CONSTRAINT "tracking_samples_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_samples" ADD CONSTRAINT "tracking_samples_driver_id_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."drivers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_audit_target" ON "audit_records" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "idx_auth_sessions_user" ON "auth_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_auth_sessions_active" ON "auth_sessions" USING btree ("user_id","revoked_at","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_command_op_key" ON "command_inbox" USING btree ("operation","idempotency_key");--> statement-breakpoint
CREATE INDEX "idx_deliveries_zone_state" ON "deliveries" USING btree ("operational_zone_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_verifier_delivery_gen" ON "handover_verifiers" USING btree ("delivery_id","generation");--> statement-breakpoint
CREATE INDEX "idx_outbox_pending" ON "outbox_events" USING btree ("status","next_retry_at","locked_at");