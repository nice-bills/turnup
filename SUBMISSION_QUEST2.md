# Turnup: CKBoost Quest 2 ("Share your project details") Draft

> Note: Remember CKBoost's warning ("Do not submit unedited AI-generated answers"): personalize any details in Q1/Q2/Q10 with your own voice/experience, and update Q10 & Q14 once the UI, live Modal/Testnet deployment, and any organizer validation chats are complete before Friday Dec 18 23:59 UTC.

---

### 1. Team update
N/A: Solo builder (`@nice_bills`, full-stack & protocol engineering covering Fiber Network integration, CKB RISC-V contract development, backend state machine, and product design).

---

### 2. Team name
Turnup

---

### 3. Project overview
**Turnup** is a programmable commitment and no-show shield for real-world events, community meetups, and seat-limited bookings: built full-stack on **Fiber Network** and **Nervos CKB**.

Its pitch in one line: **RSVP for free: unless you flake.**

- **For event organizers, meetup hosts, and venues:** Create an event with a seat cap, a small refundable attendance hold (e.g., $5 in CKB/USDI), a rotating anti-screenshot check-in QR at the door, and a split rule (reward attendees who show up, recover venue costs, or add a sponsor welcome pool).
- **For attendees:** Lock a refundable Fiber Hold Invoice to claim a seat. Show up and scan the rotating QR at the door -> the hold cancels in under a second for **$0.00 fee**. Cancel before the deadline -> instant $0 release and the next person on the waitlist is auto-promoted. Flake -> your hold settles automatically and splits instantly over Fiber to the people who actually showed up (or to the venue).
- **Portable Show-Up Score (CKB L1):** Every verified check-in builds an on-chain reliability score on Nervos CKB. Reliable attendees (5+ shows, >=90% reliability) earn VIP status with **$0 deposit** across any Turnup organizer; chronic flakers face a **2x deposit** automatically.

---

### 4. Problem or pain point
Free and low-cost events have a brutal **40-60% no-show problem** across developer meetups, hackathons, workshops, and community gatherings: and appointment/seat-based venues (supper clubs, restaurants, sports/padel courts, clinics) routinely lose **15-30%** of capacity to empty seats.

- **Cost to organizers & venues:** A community host running a 100-person meetup budgets $1,000-$3,000 for venue and food, sees 100 RSVPs sell out on Luma/Meetup, puts 60 real people on the waitlist, and then only 45 people actually walk in. Small venues (restaurants, padel courts, studios) lose $1,000-$5,000/month in unrecoverable empty slots.
- **Why current workarounds fail:**
  1. *Free RSVP tools (Luma, Meetup, Eventbrite Free):* Zero skin in the game, so people hoard spots "just in case."
  2. *Paid tickets or refundable card deposits (Stripe, Eventbrite, Resy):* Charging $5 kills casual attendance. Worse, **Stripe charges a non-refundable ~2.9% + $0.30 fee even when you refund every attendee who shows up**: burning ~$45-$60 on a 100-person "free" event just to hold and release $5 deposits: plus card chargebacks, 5-7 day refund delays, and high friction in emerging markets where many attendees lack international credit cards.
  3. *Manual redistribution is impossible:* No Web2 rail lets an organizer instantly split $20 of no-show penalties into $0.50-$2.00 micro-payouts across 25 attendees who showed up.

---

### 5. Value proposition
Organizers cut no-shows from ~50% to under 10% without losing money on refund fees or charging attendees who actually show up. Attendees get guaranteed seats, **$0 cost when they attend**, and even earn instant cashback when others flake: while building a portable Show-Up Score that unlocks zero-deposit VIP access everywhere.

---

### 6. Target audience
**Primary beachhead (Wedge):**
- **Community & developer event organizers** running recurring 20-300 person events (Web3/tech meetups such as BlockDev Indonesia, hackathon side-events, founder dinners, indie workshops, and Luma hosts) who face 40-60% no-show rates and already care about catering/venue waste and fair waitlist access.
- **Secondary expansion venues:** Independent restaurants/supper clubs, padel/pickleball courts, and boutique fitness/coaching studios dealing with recurring booking no-shows.

**Who is NOT our intended user:**
- Large stadium concerts or paid-ticket festivals (already solved by primary non-refundable ticketing like Ticketmaster/Loket).
- Passive online webinars where marginal per-seat physical cost is zero.

---

### 7. Market research and size
Our sizing uses a bottom-up model anchored on recurring seat-limited events and bookable venues rather than top-down global ticketing totals:

- **TAM (Global Event Management + Booking/Reservation No-Show Software): ~$12B-$15B/year**
  - Global event management software (~$8B+) plus restaurant, wellness, studio, and sports-court reservation platforms (Resy, OpenTable, ClassPass, Mindbody, Playtomic).
- **SAM (Tech/Community Events, Indie Workshops, Supper Clubs & Boutique Venues in SEA + Global Web3/Tech Hubs): ~$480M/year**
  - ~400,000 active recurring organizers & small seat-limited venues across Southeast Asia, US, and Europe paying ~$100/month ($1,200/yr) for booking/RSVP reliability tooling and no-show recovery.
- **SOM (24-month realistic target: Web3/Dev Meetups, Hackathon Side Events & SEA Boutique Venues): ~$1.8M-$3.0M ARR**
  - Capturing 1,500-2,500 active recurring organizers/venues (starting with Web3 & tech developer communities across Indonesia/SEA and global crypto conference side-events) at ~$79/mo average SaaS + 5% protocol share on settled venue-recovery no-show pools.

**Key assumptions:**
- Recurring hosts run 1-4 events/month; reducing no-shows by 25-35 percentage points saves $250-$1,500/event in wasted food/venue spend, making a $49-$199/mo tool an obvious ROI.
- Stablecoin/Fiber wallet adoption is highest first among tech/Web3 builders, giving us a zero-education beachhead before abstracting wallets with passkey/LSP onboarding for mainstream venues.

---

### 8. Competition and differentiation
**Current alternatives:**
- *Luma / Meetup / Partiful:* Great RSVP UX, zero financial accountability; no-shows remain 40-60%.
- *Eventbrite / Stripe Deposits / Resy:* Card-based holds burn non-refundable ~3% + $0.30 processing fees on refunds, trigger chargeback disputes, take days to return funds, and can't micro-split penalties across attendees.
- *Kickback (older Ethereum L1 RSVP staking):* Proved demand for event staking in Ethereum communities, **but** required on-chain L1 gas fees for every RSVP, check-in, and withdrawal, had slow finality, and forced users to claim payouts manually on-chain.

**Why Turnup is hard to copy or replace:**
1. **Zero-fee off-chain Hold Invoices (Fiber L2):** Locking and cancelling a $5 hold costs $0.00 and settles in <200ms: economically impossible on Stripe and far cheaper/faster than L1 smart-contract staking.
2. **Instant multi-recipient splits:** Forfeited stakes stream automatically to checked-in attendees in seconds with zero manual claiming.
3. **Anti-fraud by design:** In Attendee Pool mode, the organizer receives $0 from no-shows (eliminating the incentive to falsely mark someone absent), and check-in uses a 10-second rotating HMAC QR that defeats screenshot sharing.
4. **Portable CKB L1 Reputation Moat:** A user's Show-Up Score lives in a CKB cell governed by our RISC-V Type Script: not siloed in one event platform: creating cross-organizer network effects as reliable attendees unlock $0-deposit VIP seats everywhere.

---

### 9. Product-market fit
**Why users will keep coming back (beyond one-off hype):**
- **Organizer retention is driven by hard dollar savings:** Any host who runs one meetup with Turnup and watches attendance jump from 45% to 85%+ while catering waste disappears has an immediate, measurable reason to use it on every recurring event.
- **Attendee retention is driven by status & zero cost:** Unlike "earn-to-attend" token gimmicks that collapse when rewards dry up, Turnup's core benefit is **fair access to scarce seats at $0 cost**: plus earning permanent **0x-deposit VIP status** on CKB after 5 verified check-ins.
- **How we will measure real PMF:** Repeat host usage rate (% of hosts who run a 2nd and 3rd event within 60 days), drop in no-show rate vs. their prior Luma baseline, and % of attendees who attend multiple Turnup events without any external subsidy.

---

### 10. Validation and traction
During the hackathon we validated the protocol end-to-end against real public CKB Testnet, funded Fiber channels, and adversarial attack testing:
- Built and verified the full core across 4 packages (`@turnup/shared`, `@turnup/fiber`, `@turnup/ckb`, `@turnup/server`) with **71/71 automated tests passing** (17 Rust RISC-V contract tests, 11 CKB TypeScript tests including live Testnet RPC queries, 10 Fiber tests, 6 shared crypto/Merkle tests, and 27 server integration and security tests).
- Deployed our 5.4 KB `turnup-registry` Rust `no_std` RISC-V Type Script to public CKB Testnet (`0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808`) and executed real CKB-VM validated Event Anchor, Event Settle, Reputation Create, and post-restart Reputation Update transactions on-chain.
- Funded a live 5-node official `fnn v0.10.1` Fiber cluster on CKB Testnet with 4 dual-funded `ChannelReady` channels and proved real Hold Invoice locking (`Received`), zero-fee check-in cancellation (**3ms**, exact 0 CKB delta), no-show preimage settlement (**2ms**), and instant keysend split payout with `custom_records` (**112ms**, 0 fee, exact channel balance shift).
- Ran two rounds of adversarial exploit testing against the core server (covering sponsor pool drain, remote check-in spoofing, early-cancel bypass, concurrent overbooking, mid-settlement crash recovery, pubkey impersonation, and payout double-spend retries) and closed every finding with regression tests.
- We have not yet run a live public event with external attendees; before final submission we are shipping the web UI, hosting the live Testnet sandbox, and collecting structured feedback from recurring meetup hosts.

---

### 11. User experience, onboarding and go-to-market
**UX & Onboarding:**
- Keep crypto terminology out of the primary flow: attendees see *"Lock $5 Refundable Seat Hold -> Scan at Door -> $0 Charged"* rather than "open TLC / HTLC preimage."
- **Three-step core flow:** (1) Open event link -> see seat count, stake multiplier from Show-Up Score, and split mode -> lock Hold Invoice in one tap; (2) Arrive at venue -> scan the live 10-second rotating QR at the door -> instant green check-in receipt + $0 hold release; (3) Event closes -> no-show pool splits automatically and CKB Testnet proof link appears.
- For technical transparency (and hackathon judges), a collapsible **Live Fiber & CKB Inspector** shows real-time channel balances, `payment_hash`, TLC hold state, SSE telemetry, and CKB Explorer links.
- For events >48 hours away, Turnup uses a free initial RSVP followed by a 24-hour pre-event Hold Invoice confirmation window so channel TLC liquidity isn't locked for weeks.
- Production onboarding roadmap uses passkey-backed CKB wallets + Fiber LSP (plus Bitcoin Lightning -> Fiber cross-network swaps) so mainstream attendees need zero node setup.

**Go-to-Market Plan:**
1. **Phase 1 (Months 1-3): Developer & Web3 Meetups:** Partner directly with active community organizers (starting with CKB/Nervos meetups, BlockDev Indonesia chapters in Jakarta/Bali, and side-event hosts at major conferences like Token2049) where organizers already feel 50% no-show pain and attendees are wallet-ready.
2. **Phase 2 (Months 4-9): Luma/Telegram Companion Distribution:** Launch a lightweight Telegram Mini App + Luma-compatible RSVP link so hosts don't have to abandon their existing announcement channels; every event attendee becomes a warm lead for the next organizer via their portable Show-Up Score.
3. **Phase 3 (Months 9-18): Mainstream Venues:** Expand to supper clubs, padel courts, and boutique studios in SEA once fiat-to-stablecoin (USDI/RUSD) and LSP passkey wallets abstract away crypto entirely.

---

### 12. Revenue model and sustainability
Turnup does **not** rely on token inflation or unsustainable subsidies. It monetizes through three clean, aligned streams:

1. **Organizer SaaS ($49-$199/month):** Free tier for small community meetups (up to 30 seats); paid tiers unlock custom branding, multi-event analytics, sponsor pool tools, waitlist automation, and team check-in kiosks. (Comparable to Luma Plus at $59/mo and Resy at $249+/mo.)
2. **5% protocol fee strictly on settled Venue Recovery no-show pools:** Attendees who show up always pay **$0.00**. Turnup only earns a 5% fee when a no-show stake settles in `venue_recovery` mode (95% goes to the venue; 0% fee in pure community `attendee_pool` mode to maximize viral adoption).
3. **Sponsored Check-in Pools (B2B):** Event sponsors fund a Fiber welcome pool (e.g., $200 USDI) split automatically among verified attendees at check-in, with Turnup charging a flat campaign setup/platform fee (5-10%).

**Unit economics & assumptions:**
- Marginal infrastructure cost per event (Fiber hub routing + 2 CKB L1 cells + lightweight web/DB hosting) is pennies (<$0.05/event), yielding >85% gross SaaS margins.
- CAC stays low via **product-led viral distribution**: every event exposes 30-200 attendees to Turnup's zero-cost hold + instant cashback experience, turning attendees into future hosts.

---

### 13. Fiber use and system design
Fiber Network is not an interchangeable payment option here: **two specific Fiber primitives make Turnup possible**:

1. **Fiber Hold Invoices (`new_invoice` with `payment_hash` + `hash_algorithm: "sha256"`, preimage withheld):**
   - When an attendee RSVPs, the Turnup Hub creates a Hold Invoice without giving `fnn` the preimage.
   - When the attendee pays, the channel's TLC (Time-Locked Contract) locks in `Received` state off-chain.
   - If the attendee checks in at the door (scanning the rotating 10-second HMAC QR) or cancels before the early-cancel deadline, the Hub calls **`cancel_invoice`** -> `fnn` immediately rolls back the held TLC to the attendee at **$0.00 fee** and sub-second latency.
   - If the attendee flakes past cutoff, the Hub calls **`settle_invoice({ payment_hash, payment_preimage })`** -> the locked TLC settles to the Hub, and the revealed preimage is published so anyone can independently verify `SHA-256(preimage) == payment_hash`.
2. **Instant Multi-Recipient Keysend Splits (`send_payment` with `keysend: true` + `custom_records`):**
   - Immediately after no-show holds settle, the Hub computes exact integer Shannon splits (`attendee_pool`, `venue_recovery`, or `sponsor_boosted`) and streams payouts over Fiber to every checked-in attendee's pubkey within seconds, tagging each transfer with `custom_records` (`0x1: "turnup"`, `0x2: eventId`, `0x3: payoutReason`).
3. **CKB L1 Trust & Reputation Layer (`turnup-registry` RISC-V Type Script):**
   - Anchors immutable Event Commitment Cells (128-byte binary layout: stake, capacity, cutoff, split mode) on creation, transitions `Open -> Settled` with a deterministic SHA-256 Attendance Merkle Root at close, and enforces monotonically non-decreasing Portable Show-Up Score Reputation Cells (80-byte layout) so flakers can never erase no-shows.

---

### 14. Technical implementation and roadmap
**Current stack & CKB/Fiber tooling:**
- **Fiber L2:** Official `fnn v0.10.1` (`new_invoice` Hold Invoices, `get_invoice`, `cancel_invoice`, `settle_invoice`, `send_payment` keysend with `custom_records`, `list_channels`, `open_channel`) + custom TypeScript RPC client (`@turnup/fiber`) + 5-node cluster automation scripts.
- **CKB L1:** Custom **Rust `no_std` RISC-V Type Script** (`turnup-registry`, 5.4 KB compiled to `riscv64imac-unknown-none-elf`, zero external crates, direct CKB-VM syscalls) + `@ckb-ccc/core` Testnet client & deployer (`@turnup/ckb`) + deterministic binary codecs.
- **Core Backend:** TypeScript monorepo (`pnpm`), Node 26 native `node:sqlite` WAL persistence, rotating 10-second HMAC-SHA256 anti-screenshot QR verifier, waitlist auto-swap engine, BigInt exact-conservation payout splitter, and REST + live SSE telemetry API (`@turnup/server`).

**What currently works (verified today):**
- Full core protocol across all 4 packages (`@turnup/shared`, `@turnup/fiber`, `@turnup/ckb`, `@turnup/server`) with **71/71 passing tests** (17 Rust contract tests, 11 CKB TS tests including live Testnet RPC tip queries, 10 Fiber tests, 6 shared crypto tests, 27 Server & full cross-package integration/security tests).
- Deployed `turnup-registry` to public CKB Testnet (`codeHash: 0x70be171f1b8a5f87e59da40c46b24a52563b05409ef47e1dbb22d94e36de35c4`, deploy tx `0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808`) and verified live CKB-VM execution for Event Anchor, Event Finalize, Reputation Create, and post-restart Reputation Update.
- Verified live 5-node funded `fnn v0.10.1` Fiber cluster on CKB Testnet with 4 `ChannelReady` channels executing real Hold Invoice locking, 3ms $0-fee `cancel_invoice`, 2ms `settle_invoice`, and 112ms keysend split payouts with `custom_records`.

**What is currently in progress / remaining before final submission (Dec 18):**
- Full consumer web UI (Event Creation, Public RSVP Page, Door Rotating QR Kiosk, Attendee Show-Up Passport, and Live Fiber & CKB Inspector).
- Public hosting of the web app and live Testnet sandbox + recorded demo video.

**Post-hackathon roadmap:**
- Passkey wallet + Fiber LSP integration (Clasp / CKB KeyWay) for 1-click non-custodial mobile RSVPs.
- Stablecoin (USDI/RUSD) native holds + Bitcoin Lightning <-> Fiber cross-network RSVP holds.
- Telegram Mini App & Luma webhook sync for real community pilot events.

---

### 15. Security, regulation and key risks
**Security & Protocol Risks + Safeguards:**
- *Screenshot/remote check-in cheating:* Mitigated by a 10-second rotating HMAC-SHA256 QR token (with 1-window grace) generated from a server-side `qrSecret` stripped from all public event responses.
- *Organizer collusion / fake no-shows:* Mitigated by making `attendee_pool` (where the host gets $0 from no-shows) the default for community events, plus anchoring immutable rules and the final Attendance Merkle Root on CKB L1 for public auditability.
- *HTLC/TLC channel liquidity lockup:* Mitigated by enforcing `final_expiry_delta` bounds (16h-14d) and using a 24-hour pre-event Hold Invoice confirmation window for events booked weeks in advance.
- *Preimage leakage:* Private preimages are generated server-side, never returned in public API responses while unsettled, and only revealed once a no-show actually settles.

**Regulatory & Legal Considerations:**
- *Not gambling, not an investment security:* Showing up is strictly under the attendee's own control (performance/attendance commitment, not a game of chance) and attendees have zero expectation of investment profit: the primary outcome is a $0 refund, mirroring standard restaurant/hotel no-show cancellation holds.
- *Custody & money transmission (Indonesia / SEA / US / EU):* Using non-custodial Fiber Hold Invoices keeps funds locked in channel TLCs until settlement rather than pooling prepaid fiat balances. In `attendee_pool` mode, redistributed forfeited pools may still require careful structuring across jurisdictions (e.g., OJK/Bank Indonesia payment rules in Indonesia, FinCEN/state MTL in the US, MiCA in the EU): especially around fiat/stablecoin on-ramps and whether the hub acts as a transient routing intermediary vs. custodian.
- *Where we want expert/VC advisor input:* Legal structuring of `attendee_pool` no-show redistribution vs. `venue_recovery` fee-only mode in Indonesia/SEA, plus licensing partnerships for local fiat/QRIS-to-USDI onboarding.
