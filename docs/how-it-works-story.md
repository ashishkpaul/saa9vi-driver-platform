# How `edu-commerce` and Saa9vi Driver Platform Work Together (A Real-World Story)

> **Status note (2 January 2027):** This story explains the **approved v1 design** (`saa9vi-driver-platform/ADR-001` **Accepted**, `DEC-107`–`DEC-117`). Today, live orders are still blocked by the **`503 LIVE_INTEGRATION_DISABLED`** safety switch while PR 3, the Driver Platform `v1=` signing update, `CONTRACT-v1.md` freeze, shared DB migration `0002`, Secret Manager keys, and Legal/Ops pilot checks finish. No strict "30–45 minute instant delivery" ETA or live checkout quote is promised in v1 (`DEC-106`, `DEC-108`).

---

## Meet the Cast

- **Priya** — a student ordering a lab kit and textbook bundle from her phone.
- **BrightBooks Stationers** — a local seller enrolled in Saa9vi's local delivery zone.
- **`edu-commerce` (Vendure + Saa9vi Shipping)** — the **shopkeeper & dispatcher**. Owns orders, payments, buyer emails, commercial rules, and the secret 6-digit handover code.
- **`saa9vi-driver-platform`** — the **operations room**. Owns zones, fleet partners, riders, live tracking, offers, pickup/dropoff proof, and OTP verification. It **never** sees Vendure passwords, buyer logins, order totals, or refunds.
- **Arjun** — a local rider using the **Saa9vi Rider PWA** (Pilot #1 fleet).

Think of it like a restaurant and an independent local courier office next door: the restaurant takes your order and payment, hands a sealed parcel and a sealed instruction slip through the window, and the courier delivers the parcel and slips back signed receipts. Neither reaches into the other's cash register.

---

## The Main Story: One 4.2 km Local Delivery

### Chapter 1 — Priya Places an Order
At 2:00 PM, Priya buys a ₹650 lab kit from **BrightBooks Stationers**, **4.2 km** from her hostel.

1. **`edu-commerce`** checks the payment, splits the order to BrightBooks' seller channel, and checks its **authoritative commercial zone config**:
   - Is BrightBooks enrolled and approved for local delivery? Yes.
   - Is Priya's pincode inside the zone and within **`<= 7 km`**? Yes (`4.2 km`).
   - *(If Priya lived 40 km away, `edu-commerce` would never send this order to the Driver Platform—it owns lane selection per `DEC-107`.)*
2. **`edu-commerce`** prepares a strict, minimal dispatch request (`schemaVersion: 1`, `DEC-109`–`DEC-111`):
   - Generates an opaque request ID like **`dr_8f3c...`** (`DEC-116` — never a raw database ID).
   - Uses prefixed opaque refs (`ful_...`, `ch_...`).
   - Converts Priya's bare 10-digit mobile (`9876543210`) to **`+919876543210`** (`DEC-114` — bare `0...` or `91...` without `+` stay refused in pilot v1).
   - Joins her address lines with `", "` (refused if over 240 characters—never silently truncated).
   - Drops legacy fields like `orderId`, `itemCount`, and `requestedAt`, and omits `providerLane` (`DEC-107`).

### Chapter 2 — The Sealed Envelope Crosses the Border
Before calling `POST /api/integration/v1/deliveries`, `edu-commerce` computes the SHA-256 hash of the **exact JSON bytes** (`payloadSha256`) and signs the request using **`DEC-117`**:

- **5-segment canonical string:**  
  `<keyId>.<timestamp>.<method>.<path-with-canonical-query>.<sha256-hex-of-raw-body>`
- **Header:** `X-Signature: v1=<64 lowercase hex>` (separate key pairs for outbound commands vs. inbound events; 90-day rotation; ≤ 1-hour revocation; `±300 s` timestamp window).

The Driver Platform verifies the signature in constant time, checks its **PostgreSQL replay store** and **`OperationalZone`** (the second allowlist—defense in depth per `DEC-112`), saves the delivery durably as `QUEUED`, and replies:

- **`202 Accepted`** (or **`200 OK`** if it's an exact retry).

That receipt means *"we durably accepted the job."* `edu-commerce` marks `dispatchStatus = ACCEPTED`. **(No rider has even tapped Accept yet—and that's intentional.)**

### Chapter 3 — Finding Arjun
Now the Driver Platform takes over operations (`DEC-107`):

- It checks which **approved fleet partners** cover BrightBooks' zone (even Saa9vi's own riders belong to a Saa9vi-owned fleet partner—no special bypass).
- In **supervised pilot mode**, an Operations coordinator starts the offer. When **`autoDispatch`** (PR 5) is turned on later with managed Redis (`DP-11d`), the worker ranks online, non-`BUSY` riders by partner daily capacity and heartbeat freshness, sends timed offer waves, reassigns on expiry, and escalates to Ops if nobody accepts.
- **Arjun** taps **Accept** on the Rider PWA. The Driver Platform emits **`DELIVERY_ASSIGNED_V1`** via its transactional outbox.
- **`edu-commerce`** records that as **tracking evidence only**—it does *not* overwrite `dispatchStatus` (`DEC-106`, `DEC-111`).

### Chapter 4 — Pickup & the Secret 6-Digit Code
Arjun arrives at BrightBooks Stationers, collects the parcel, and taps **Confirm Pickup**.

1. Driver Platform emits **`DELIVERY_PICKUP_CONFIRMED_V1`**.
2. Now—and not earlier—**`edu-commerce`** generates Priya's random 6-digit handover code (e.g., **`482913`**) using `crypto.randomInt(100000, 1000000)` (`ADR-017 §8.1`).
3. Priya sees **`482913`** on her authenticated **Order page** and in her **email** (no SMS registration needed for the pilot).
4. **`edu-commerce`** does **NOT** send `482913` to the Driver Platform. Instead, using the shared **Option A Secret Manager pepper** (`DEC-117`), it computes:
   ```text
   HMAC-SHA256(pepper, "saa9vi-handover-v1" 0x1F deliveryId 0x1F verifierGeneration 0x1F saltHex 0x1F "482913")
   ```
   and sends only the resulting hash, `saltHex`, `verifierGeneration: 1`, expiry, and `algorithmLabel: "hmac-sha256-pepper-v1"` to `POST /api/integration/v1/handover-verifiers`.
5. **Arjun never sees `482913` or the hash.** Neither do Operations staff.

### Chapter 5 — At Priya's Doorstep
Arjun rides 4.2 km to Priya's hostel gate.

1. Priya checks the lab kit box and reads **`482913`** aloud to Arjun.
2. Arjun types `482913` into his Rider PWA.
3. The Driver Platform recomputes the HMAC using the pepper in Secret Manager, compares it in **constant time**, confirms it matches, and checks GPS proximity as a supplementary signal.
4. It records **`VERIFIED_HANDOVER`** evidence and emits **`DELIVERY_DROPOFF_CONFIRMED_V1`**.
5. **`edu-commerce`** verifies the signed event, persists it in its inbox, and marks the fulfillment **Delivered**.
6. Because the **full quantity** of Priya's OrderLine is now delivered (`DEC-116`, `ADR-011 §7`), Priya can leave a review.
7. *(Once Legal approves `DP-10`:)* Priya's exact drop address and phone are masked on Arjun's Rider PWA after **15 minutes**, and operational verifier rows are purged **30 days** after the terminal state.

---

## Five Real-World "What If" Stories

### 1. "Oops, BrightBooks fixed a typo in the address mid-retry!"
Suppose the network blinks during the first `POST /deliveries` attempt, and BrightBooks edits Priya's flat number before the retry runs.
- In C2b, `edu-commerce` compares the rebuilt bytes against **`payloadSha256`** saved at the first send.
- Because the hash changed, the worker **refuses to resend** and marks the request `FAILED` with **`PAYLOAD_CHANGED`** so an operator can review it.
- Even if a stale duplicate ever hit the Driver Platform with different bytes under the same `dr_...` key, the permanent `UNIQUE` constraint returns **`409 IDEMPOTENCY_CONFLICT`**—never a duplicate rider dispatch.

### 2. "Priya cancels after Arjun already picked up the parcel!"
Priya hits **Cancel** at 2:20 PM while Arjun is halfway to her hostel.
- `edu-commerce` sends an acknowledgement-first cancel (`POST /deliveries/cancel`).
- Because Arjun already picked up the parcel, the Driver Platform **refuses** the cancel and emits **`DELIVERY_CANCEL_REFUSED_V1`** **strictly once** (`DEC-111`).
- That refusal is final for that `dispatchRequestId`—a second cancel request with different content gets `409`, preventing double-cancel chaos.

### 3. "Arjun fat-fingers the 6-digit code 5 times!"
- Each wrong code increments a **delivery-wide** counter.
- After **5 wrong entries**, the delivery **locks for 15 minutes** and alerts Operations.
- Even if Priya clicks **Resend Code** (`verifierGeneration` bumps to `2`), the lockout counter **never resets**—blocking brute-force guessing.

### 4. "Priya isn't at her hostel, and the parcel goes back to BrightBooks!"
Arjun attempts delivery, cannot reach Priya, and returns the box to BrightBooks.
- Driver Platform emits **`DELIVERY_RETURNED_V1`**.
- Under **`DEC-116` (`ADR-011 §8`)**, that event is **evidence only**. It **never** auto-cancels the order, **never** blindly auto-restocks inventory (`Shipped → Cancelled`), and **never** auto-refunds money.
- BrightBooks physically receives the box, checks its condition, explicitly restocks it if undamaged, and triggers any refund through the seller's own Razorpay `createRefund`. *(Who bears the delivery fee, the refund SLA, and dispute rules are still open.)*

### 5. "The Driver Platform worker crashes right before reporting dropoff!"
- Every state change and its outgoing event are written inside **one PostgreSQL transaction** (transactional outbox).
- When the worker restarts, it picks up unpublished events safely using `SKIP LOCKED`, retries with bounded exponential backoff, and quarantines repeated failures for Ops instead of silently losing Priya's delivery receipt.

---

## Who Owns What? (Quick Reference)

| Responsibility | `edu-commerce` (Vendure + Shipping) | `saa9vi-driver-platform` |
|---|---|---|
| Orders, payments, Razorpay refunds | **Owner** | Never touches |
| Seller/buyer logins & JWTs | **Owner** | Never holds |
| Commercial zone eligibility & lane choice (`<= 7 km` local vs. courier) | **Owner** (`DEC-107`) | Defense-in-depth `OperationalZone` only |
| Fleet partner & rider selection within the local lane | Never picks | **Owner** (`DEC-107`) |
| 6-digit OTP generation & buyer email/order page | **Owner** (`ADR-017 §8.1`) | Never sees plaintext code |
| Handover OTP verification & 5-try / 15-min lockout | Sends HMAC verifier only | **Owner** (`DEC-117` Option A) |
| Delivery facts, tracking, proof, return fact | Consumes verified signed events | **Owner** (facts-only outbox) |
| Reviews, return condition check, restock, refund | **Owner** (`DEC-116`, `ADR-011 §8`) | Never triggers |
| Fees, commissions, rider payouts | Out of scope for Driver Platform | **Out of scope (`ADR-018`)** |

---

## Where We Are Today (Quick Snapshot)

- **Done / Confirmed:** `ADR-001` facts-only boundary **Accepted** (`2 Jan 2027`); `DEC-107`–`DEC-117` aligned; Option A Secret Manager pepper procedure approved; Saa9vi-owned OTP confirmed for Pilot #1 (Rider PWA); `edu-commerce` CI + branch protection live; Driver Platform PR 1, PR 2, PR 4, and PR 5 implemented.
- **Still ahead before flipping `503 LIVE_INTEGRATION_DISABLED` off:** Driver Platform **PR 3** (`hmac-sha256-pepper-v1`), updating Driver Platform request signing to `X-Signature: v1=<64 lowercase hex>`, `edu-commerce` **C2b** & **PR D**, `CONTRACT-v1.md` freeze, shared DB migration `0002` (`DP-11a`), managed Redis (`DP-11d`), Legal privacy/retention approval (`DP-10`), `ADR-011 §8` return policy details (`DP-09`), and owner cutover sign-off.
