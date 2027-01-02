# ADR-001: Independent Facts-Only Boundary for Saa9vi Driver Platform

- **Status:** Accepted (owner-ratified 2 January 2027)
- **Date:** 28 December 2026 (accepted 2 January 2027)
- **Repository:** `saa9vi-driver-platform`
- **Approving owner:** `ashishkpaul`
- **Accepted commit SHA:** *record after pushing this change to GitHub `main`*
- **Superseding ADR:** None

## Context

Saa9vi separates local delivery operations from e-commerce order management and commercial dispatch eligibility. The legacy `driver-micro-services` repository is reference-only and does not govern this codebase.

## Decision

1. **Three-system boundary**
   - **Vendure / Saa9vi Commerce** owns Orders, commercial Fulfillments, payments/refunds, commercial transitions, and buyer/seller notifications.
   - **Saa9vi Shipping** owns commercial `DispatchZoneConfig`, `DispatchRequest`, **lane/provider-type selection** (`DEC-107`), handover-code generation (Saa9vi-owned for Pilot #1 Rider PWA per `ADR-017 §8.1`), and mapping verified delivery facts to Vendure.
   - **Saa9vi Driver Platform** owns operational facts only: `OperationalZone`, fleet partners (including any **Saa9vi-owned fleet company** for direct riders, removing the hub-direct special case per `DEC-107`), **partner and driver selection within the local lane**, drivers, availability, offers, assignment, tracking, pickup/delivery evidence, and handover verification.
2. **Workflow scope (`DEC-113`)**: **Direct single-leg local delivery** (`seller → one rider → buyer`, within the `7 km` cap) is the only workflow in v1. Two-leg local hubs and national/inter-city courier shipping are separate, gated designs (a future hub workflow requires its own ADR and a different lane code from Saa9vi's historical `local-hub` code).
3. **Modular monolith**: Start with one modular domain codebase running separate API (`server.ts`) and background worker (`worker.ts`) processes.
4. **Facts-only integration**: Emit canonical versioned events through a transactional outbox; never connect to Vendure, never hold buyer JWTs/Vendure credentials, and never transition a Vendure Fulfillment.
5. **Pending cross-system gates**:
   - Acknowledgement-first cancellation (`CANCEL_REQUESTED`, `DELIVERY_CANCEL_REFUSED_V1`): accepted as Saa9vi's direction in `edu-commerce` `ADR-017 §8 item 8`; formal alignment and contract freeze remain open on this repository (`DP-02`).
   - `DELIVERY_RETURNED_V1` remains evidence-only (`ADR-011 §8` direction accepted in `DEC-116`, nothing built yet; fee bearer, refund SLA, and disputes remain open).
   - Privacy masking (15 min) and purge (30 days) remain proposed pending Legal approval.
   - Fees, commissions, rider payouts, and settlements are out of scope (`ADR-018`).

## Acceptance Governance
Accepted by repository owner (`ashishkpaul`) on 2 January 2027 (commit SHA to be recorded after push to GitHub `main`). Acceptance of `ADR-001` alone does **not** authorize live Saa9vi Shipping integration (`503 LIVE_INTEGRATION_DISABLED` stays enforced); `docs/api/CONTRACT-v1.md` freeze and all external production cutover gates remain separate requirements.
