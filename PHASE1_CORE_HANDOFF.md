# Turnup Core (Phase 1) Complete Handoff

Status: **Core complete, dual-reviewed (Round 1 + Confirming Round 2 by Claude Opus 5.5, all C1-C11 and B1-B3 closed), 71/71 tests passing.**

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
