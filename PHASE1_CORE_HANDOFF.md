# Turnup Core (Phase 1) Complete Handoff

Status: **Core complete, dual-reviewed (Round 1 + Confirming Round 2 by Claude Opus 5.5, all C1-C11 and B1-B3 closed), 72/72 tests passing, and 100% live-proven end-to-end (`@turnup/server` HTTP API + 5-node funded `fnn v0.10.1` Fiber channels + public CKB Testnet CKB-VM contract running together).**

## Live Public CKB Testnet & Fiber Proofs
- **Deployed RISC-V Type Script (`turnup-registry`, 5,472 bytes, `data2`, immutable lock):**
  - `codeHash`: `0x70be171f1b8a5f87e59da40c46b24a52563b05409ef47e1dbb22d94e36de35c4`
  - Deploy TX: `https://pudge.explorer.nervos.org/transaction/0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808`
  - Metadata: [deployment.testnet.json](/home/bills/code/turnup/packages/ckb/deployment.testnet.json)
- **Live CKB-VM Verified Transactions ([prove-ckb-testnet.mjs](/home/bills/code/turnup/scripts/prove-ckb-testnet.mjs)):**
  - Event Anchor (`Open`): `https://pudge.explorer.nervos.org/transaction/0x06f44c1e2a739939da2f3a01ffded71d43571e220f0023ccd80ccf17a03dd77b`
  - Event Finalize (`Open -> Settled` + Merkle Root): `https://pudge.explorer.nervos.org/transaction/0xe5e0f173de4a9b136709d5bd9cc4f1ea3315cbd34a168ad89e6cda0885d3b28e`
  - Reputation Create: `https://pudge.explorer.nervos.org/transaction/0x2b08dee39719f70bf55382201f649be995d6eaeb43fa5d6d04b8ee2de5ff6893`
  - Reputation Update (post-restart outpoint recovery + monotonicity): `https://pudge.explorer.nervos.org/transaction/0xa40ce14f577636ba306c42d9735fcdfb6de120ea8855649dca7304e8ef82d264`
- **Live 5-Node Funded `fnn v0.10.1` Testnet Cluster ([prove-fiber-testnet.mjs](/home/bills/code/turnup/scripts/prove-fiber-testnet.mjs)):**
  - 4 dual-funded `ChannelReady` Testnet channels (`host`, `alice`, `bob`, `charlie` <-> `hub`), 400 CKB spendable each side.
  - Alice Hold Invoice paid (`Received`) -> `cancel_invoice` in **3ms** with **$0.00 fee** exact rollback (`400 -> 400 CKB`).
  - Bob Hold Invoice paid (`Received`) -> `settle_invoice(preimage)` in **2ms** (`Paid`) -> Hub -> Alice keysend payout with `custom_records` in **112ms** (`fee=0`, `0xa85bf33fb846ca1aa317d3342c88c6b29fb954654e89fc6ba003d4226c8b10f3`, Alice `400 -> 410 CKB`, Bob `400 -> 390 CKB`).

- **Full Live End-to-End Server Proof ([prove-live-e2e.mjs](/home/bills/code/turnup/scripts/prove-live-e2e.mjs)):**
  - Single `@turnup/server` HTTP instance wired simultaneously to live 5-node Testnet `fnn v0.10.1` cluster + public CKB Testnet `turnup-registry` contract.
  - Flow A (`attendee_pool`): Event Anchor (`0xb9d86193f9acab8008cd44be7f5a64456067e58e856e1233eb542083690c7303`) -> Alice & Bob live Fiber holds + Charlie waitlist -> Alice rotating QR check-in ($0 Fiber cancel) -> Settle Bob no-show + 116ms keysend payout to Alice (`+5 CKB` / `-5 CKB` exact) -> Alice Reputation TX (`0x01dc6c0a551cdce4cf672c7f3dfee257266b96ac813016010b6060ba9f17172c`) + Bob Reputation TX (`0x59a8df5a81ab76121c2b7b9b22faaf23e3515a8263534876253972d5f4948cec`) + Event Finalize TX (`0x0e0d2c3160a24eab0b5e6e6796b5cbf927642dd1742d49e1fa26aff2506fdc86`) + Merkle inclusion proof verified.
  - Flow B (`sponsor_boosted`): Event Anchor (`0x7eed9e0ea3e2bdc366054eebf8c1893f299f3152bb3f9e1e2aefd2710930ebb0`) -> live standard Fiber invoice sponsor funding (5 CKB) -> Charlie early cancel ($0 Fiber cancel + Alice auto-promoted from waitlist with live Hold Invoice).

## Packages
- `@turnup/shared` ([packages/shared](/home/bills/code/turnup/packages/shared)): Domain types, strict 33-byte compressed pubkey validation, strict `sha256Hex`, 10-second rotating HMAC-SHA256 QR, collision-free binary Merkle tree + verifiable inclusion proofs. (6/6 tests)
- `@turnup/fiber` ([packages/fiber](/home/bills/code/turnup/packages/fiber)): `fnn v0.10.1` JSON-RPC client, `LiveFiberEngine` (Hold Invoices with `payment_hash` + `sha256`, standard invoices for sponsor funding, zero-fee `cancel_invoice`, `settle_invoice`, keysend payouts with `onDispatched` inflight tracking, `getPaymentStatus`, 16h-14d TLC clamp), `SimulatedFiberEngine` with `exportState`/`importState`, and 5-node Testnet cluster scripts. (10/10 tests + live `fnn v0.10.1` binary smoke test verified on public CKB Testnet)
- `@turnup/ckb` ([packages/ckb](/home/bills/code/turnup/packages/ckb)): 5.4 KB `no_std` RISC-V CKB Type Script (`turnup-registry`) enforcing 128-byte Event Cells, 80-byte monotonic Reputation Cells, 65-byte issuer-authorized args, capacity bounds, and authorized-only burn; `@ckb-ccc/core` Testnet client with on-chain outpoint recovery and offline persistence. (17/17 Rust tests + 11/11 TS tests including live Testnet RPC)
- `@turnup/server` ([packages/server](/home/bills/code/turnup/packages/server)): Node 26 `node:sqlite` WAL persistence, per-event async mutex, pre-Fiber atomic seat reservation, hashed `hostToken`/`kioskToken`/`rsvpSecret`/`identityToken` auth, 10-minute unpaid hold sweeper + waitlist auto-swap, 4-phase crash-safe resumable settlement, zero-double-pay inflight payout guards, admin-only demo clock, REST + SSE telemetry and QR streams. (27/27 tests including all C1-C10 and B1-B3 exploit regressions)

## Core HTTP & SSE API Surface (Ready for Phase 2 UX/UI)
- `GET /api/health`
- `GET /api/inspector` (Fiber cluster balances, public participants without RPC URLs, CKB status, recent telemetry)
- `GET /api/telemetry/stream` (SSE with numeric `id: <seq>`, `Last-Event-ID` resume, `?eventId=` filter)
- `POST /api/admin/clock` (requires `TURNUP_DEMO_MODE=1` + admin token; sets `{ offsetMs }`)
- `GET /api/events`, `GET /api/events/by-slug/:slug`, `POST /api/events` (returns `{ event, hostToken, kioskToken }`)
- `GET /api/events/:id` (public view by default; full host view with `hostToken`)
- `POST /api/events/:id/sponsor/fund` (host token; pays/verifies standard Fiber invoice)
- `POST /api/events/:id/rsvp` (returns `{ rsvp, rsvpSecret, identityToken? }`; `autoPayFromNodeId` requires demo mode + admin token + matching node pubkey)
- `GET /api/rsvps/:id` (`rsvpSecret` or `hostToken`), `POST /api/rsvps/:id/sync`, `POST /api/rsvps/:id/cancel` (`rsvpSecret` before deadline, or `hostToken` with `force`)
- `GET /api/events/:id/qr`, `GET /api/events/:id/qr/stream` (SSE; requires `kioskToken` or `hostToken`)
- `POST /api/events/:id/checkin` (requires `rsvpSecret` or kiosk/host override; enforces doors-open to cutoff window)
- `GET /api/events/:id/settlement/preview`, `POST /api/events/:id/settle`, `POST /api/events/:id/settle/resume`, `POST /api/events/:id/cancel` (host token)
- `POST /api/payouts/:id/retry` (host token; checks `getPaymentStatus` first, refuses blind double-send on inflight/unknown without `confirmResend: true`)
- `GET /api/events/:id/proof/:rsvpId` (verifiable Merkle inclusion proof)
- `GET /api/reputation`, `GET /api/reputation/:pubkeyOrId`
