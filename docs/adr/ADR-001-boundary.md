# ADR-001: Independent Facts-Only Boundary for Saa9vi Driver Platform

- **Status:** Proposed (awaiting repository owner sign-off)
- **Date:** 28 December 2026
- **Repository:** `saa9vi-driver-platform`

## Context

Saa9vi separates local delivery operations from e-commerce order management and commercial dispatch eligibility. The legacy `driver-micro-services` repository is reference-only and does not govern this codebase.

## Decision

1. **Three-system boundary**
   - **Vendure / Saa9vi Commerce** owns Orders, commercial Fulfillments, payments/refunds, commercial transitions, and buyer/seller notifications.
   - **Saa9vi Shipping** owns commercial `DispatchZoneConfig`, `DispatchRequest`, provider selection, handover-code generation, and mapping verified delivery facts to Vendure.
   - **Saa9vi Driver Platform** owns operational facts only: `OperationalZone`, fleet partners, drivers, availability, offers, assignment, tracking, pickup/delivery evidence, and handover verification.
2. **Modular monolith**: Start with one modular domain codebase running separate API (`server.ts`) and background worker (`worker.ts`) processes.
3. **Facts-only integration**: Emit canonical versioned events through a transactional outbox; never connect to Vendure, never hold buyer JWTs/Vendure credentials, and never transition a Vendure Fulfillment.
4. **Pending cross-system gates**:
   - Acknowledgement-first cancellation (`CANCEL_REQUESTED`, `DELIVERY_CANCEL_REFUSED_V1`) remains pending formal amendment to Saa9vi ADR-017 §8 item 8.
   - `DELIVERY_RETURNED_V1` remains evidence-only until Saa9vi ADR-011 defines the commercial return workflow.
   - Privacy masking (15 min) and purge (30 days) remain proposed pending Legal approval.
   - Fees, commissions, rider payouts, and settlements are out of scope (ADR-018).

## Acceptance Governance
When formally accepted, record the approving owner, acceptance date, accepted commit SHA, and any superseding ADR. Acceptance of `ADR-001` alone does **not** authorize live Saa9vi Shipping integration; `docs/api/CONTRACT-v1.md` freeze and all external production cutover gates remain separate requirements.
