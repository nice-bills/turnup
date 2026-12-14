# Turnup — Core Architecture Specification

**Tagline:** *RSVP for free — unless you flake.*  
Programmable commitment & attendance rail built full-stack on **Nervos CKB L1** and **Fiber Network L2**.

---

## 1. Core Protocol Flows

### A. Event Creation + CKB L1 Anchor
1. Host defines event metadata, capacity, stake amount (in Shannons, e.g. `100 CKB = 10_000_000_000` Shannons, or UDT/USDI), check-in cutoff time, and split mode:
   - `attendee_pool` (*"Show Up & Get Paid"*): 100% of forfeited no-show stakes split equally to checked-in attendees.
   - `venue_recovery`: 95% streams to the host/venue, 5% protocol fee.
   - `sponsor_boosted`: Sponsor-funded welcome pool + 100% of forfeited stakes split to checked-in attendees.
2. Event rules hash is anchored in a **CKB L1 Event Commitment Cell** governed by `turnup-registry` (Rust `no_std` RISC-V Type Script on CKB Testnet).

### B. RSVP with Fiber Hold Invoice + Reputation Multiplier
1. Attendee requests RSVP. Turnup queries their **Portable Show-Up Score** (CKB L1 Reputation Cell + local cache):
   - **VIP (`attended >= 5 && reliability >= 90%`)**: `0x` deposit (free VIP seat, no Hold Invoice needed).
   - **Standard (`new` or `reliability >= 60%`)**: `1x` stake Hold Invoice.
   - **Flaker (`total >= 2 && reliability < 60%`)**: `2x` stake Hold Invoice.
2. If capacity is full -> attendee enters the **Waitlist** (no funds locked).
3. For a held seat, Hub generates `preimage` (32 random bytes, stored encrypted/privately on server) and `paymentHash = sha256(preimage)`.
4. Hub calls `fnn` RPC `new_invoice`:
   - `payment_hash`: `0x<sha256>` (NO `payment_preimage` -> **Hold Invoice**)
   - `hash_algorithm`: `"sha256"`
   - `currency`: `"Fibt"` (testnet) / `"Fibd"` (devnet)
   - `amount`: `0x<hex_shannons>`
   - `expiry` / `final_expiry_delta`: hex values (note `final_expiry_delta` min 16h = `57600000ms`, max 14d).
5. Attendee node (or external Fiber wallet) pays invoice via `send_payment({ invoice })`.
6. Hub polls `get_invoice({ payment_hash })` until status === `"Received"` (TLC locked in suspense!). RSVP status becomes `held`.

### C. Early Cancellation + Waitlist Auto-Swap
- Before the cancellation deadline, an attendee can release their seat.
- Hub calls `cancel_invoice({ payment_hash })` -> TLC releases back to attendee with **$0 fee**.
- First waitlisted attendee is automatically promoted and offered a Hold Invoice window.

### D. Anti-Screenshot Rotating QR Check-In (Door)
1. Venue kiosk displays a rotating QR token generated every 10 seconds:
   `token = HMAC-SHA256(event.qrSecret, "${eventId}:${windowIndex}")` (verified with ±1 window grace = 20s tolerance).
2. Attendee scans/submits QR token -> server verifies HMAC & RSVP state (`held` or `vip_confirmed`).
3. For `held` RSVPs: Hub immediately calls `cancel_invoice({ payment_hash })` -> TLC rolls back in <200ms (**$0.00 charged**).
4. Attendee receives a signed cryptographic Check-In Receipt; RSVP status becomes `checked_in`.

### E. Event Close, No-Show Settlement, Instant Fiber Splits & CKB L1 Proof
1. After check-in cutoff, Host (or scheduler) triggers `closeAndSettleEvent(eventId)`.
2. For every RSVP still in `held` (no-shows):
   - Hub calls `settle_invoice({ payment_hash, payment_preimage })` -> locked TLCs settle to Hub!
   - RSVP status becomes `no_show_settled`.
3. Hub computes exact integer Shannon splits according to `splitMode`:
   - `attendee_pool`: divides total forfeited pool evenly across all `checked_in` attendees (remainder goes to first attendee or protocol dust).
   - `venue_recovery`: 95% to host node pubkey, 5% protocol fee kept by Hub.
   - `sponsor_boosted`: `(sponsorPool + forfeitedPool)` split evenly across `checked_in` attendees.
   - Edge case: if `checked_in.length === 0` in `attendee_pool`, forfeited stakes route 95% to host / 5% protocol (or refund if 0 attendance).
4. Hub executes real Fiber `send_payment` (`keysend: true`, with `custom_records` tagging `eventId` & `payoutType`) to each recipient node pubkey.
5. Server builds the deterministic **Attendance Merkle Root** over all sorted `(attendeeId, finalStatus, paymentHash)` leaves and commits the final `Settled` Event Cell + **Show-Up Score Reputation Cell** updates on **CKB Testnet** via `@turnup/ckb`.

---

## 2. Package Boundaries (Strict Ownership)

- `packages/shared` — Shared TypeScript interfaces, canonical constants, SHA-256 preimage helpers, rotating HMAC QR helpers, deterministic Merkle root helper.
- `packages/fiber` — Official `fnn v0.10.1` JSON-RPC client, Hold Invoice & Multi-Split Engine (`LiveFiberEngine`), deterministic in-memory simulator (`SimulatedFiberEngine`), plus `fnn` download & 5-node cluster orchestration scripts.
- `packages/ckb` — Real Rust `no_std` RISC-V CKB Type Script (`contracts/turnup-registry`), binary cell codecs, `@ckb-ccc/core` Testnet anchoring/reputation client (`LiveCkbClient` + `OfflineCkbClient`), and Testnet contract deployer.
- `packages/server` — Node 26 `node:sqlite` WAL persistence, `TurnupService` state machine, REST + SSE telemetry HTTP server, and full end-to-end integration tests.
