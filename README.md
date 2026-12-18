# Turnup

**Free RSVPs that people actually show up for.**

Turnup is for people who run small events: meetups, workshops, supper clubs, study groups and small venues. Guests put down a small refundable deposit to hold a seat. If they come, it costs them nothing. If they skip, their deposit goes to the people who came, or to the venue.

**Built on Fiber Network and Nervos CKB**
- **Fiber Network (`fnn v0.10.1`):** holds each guest's refundable deposit as a Hold Invoice. Showing up cancels it in **3 ms at $0 fee**. Skipping settles it in **2 ms**, and split payouts reach the guests who came in **112 ms**.
- **Nervos CKB (5.4 KB Rust RISC-V contract, live on Testnet):** locks each event's rules, its final attendance Merkle root (a single fingerprint of who came), and each guest's portable, tamper-proof Show-Up Passport on chain.

![The event room: every seat is a cell, guests press and hold to RSVP](docs/screenshots/event-room.png)

## The problem

Free RSVPs cost nothing to ignore. Organizers of free meetups and workshops often see 40 to 60% of RSVPs never arrive. A host orders food for 80, the waitlist is full, and 40 people walk in. The host pays for the empty chairs, and the people on the waitlist who wanted to come stayed home.

Paid tickets fix no-shows but scare off casual guests. Card deposits lose money on every refund, and no card network can split $20 of missed deposits into small payouts for 25 people.

## How it works

1. **Hold a seat.** A guest presses and holds the RSVP button, then locks a small deposit (say $5). The money stays theirs. It is only paused.
2. **Show up and scan.** At the door, a screen shows a QR code that changes every 10 seconds. The guest scans it with their phone camera. The deposit is released. They paid $0.
3. **Or don't.** When doors close, deposits from guests who never came are collected and paid out in seconds, using the rule the host picked.

If a guest cancels before the deadline, they also pay nothing, and the next person on the waitlist gets the seat automatically.

![The door screen: a QR code that rotates every 10 seconds, so a screenshot shared in a group chat stops working](docs/screenshots/door-qr.png)

## What hosts and guests get

- **Three payout rules, picked by the host:**
  - **Split among guests who showed.** Every missed deposit is shared equally by the people who came. Showing up can pay you.
  - **Cover the venue.** 95% of missed deposits go to the host or venue to cover food and space (5% is the Turnup fee).
  - **Sponsor top-up.** A sponsor adds a welcome pool, and the pool plus missed deposits are split among guests who came.
- **Press-and-hold RSVP.** A one-second hold instead of a tap, so nobody books a seat by accident.
- **Rotating door QR.** A new code every 10 seconds. A screenshot passed around a group chat is useless a few seconds later.
- **Automatic waitlist.** When a seat frees up (an early cancel or an unpaid hold that expires after 10 minutes), the next person moves up on their own.
- **Show-Up Passport.** Your attendance record follows you to every Turnup event. After 5 verified check-ins with 90% or better attendance, you RSVP with no deposit at all. Guests who often skip pay a double deposit.

![After the event: no-show deposits split to the guests who came](docs/screenshots/host-settled.png)

## Live demo

Try Turnup live on Testnet (no wallet or terminal required): **[https://getturnup.onrender.com](https://getturnup.onrender.com)**

Watch the 2-minute demo: **[https://youtu.be/CxOCib5Q7GE](https://youtu.be/CxOCib5Q7GE)**

It runs against our live 5-node `fnn v0.10.1` Fiber Testnet cluster and deployed CKB Testnet contract, with a 1-tap **Pay from Testnet wallet** button on every Hold Invoice. Or run it locally in one command (see [Run it](#run-it)).

## Why Fiber and Nervos CKB

Turnup runs on two pieces of the Nervos network.

**Fiber** is a fast payment network built on top of Nervos CKB, similar to Bitcoin's Lightning Network. Payments move in milliseconds and cost close to nothing.

**CKB** is the Nervos blockchain itself. It stores small pieces of data called *cells*, and a cell can carry a small program (a *contract*) that sets rules for how that data may change.

### The deposit is a Fiber Hold Invoice, not an escrow

A normal escrow takes your money and promises to give it back later. A refund is a second payment, with its own fees and its own trust.

A Fiber **Hold Invoice** works differently. The guest pays the invoice, but the money stops halfway: it is locked in the payment channel and has not reached Turnup yet. Turnup then makes one of two calls:

- **Cancel** (guest showed up or cancelled in time): the lock is undone and the money never left the guest. No refund, no fee. On the live Fiber Testnet this took **3 ms**, with balances back to the exact same number.
- **Settle** (guest did not show): Turnup reveals the secret that completes the payment. On Testnet this took **2 ms**, and the split payout to a guest who came arrived **112 ms** later.

A $0 cancel in milliseconds is what makes deposits fair to the people who come. Card rails and plain escrow cannot do this without charging someone for a refund.

### What lives on CKB

A 5.4 KB Rust contract (`turnup-registry`, compiled for the RISC-V CPU that CKB runs) is deployed on CKB Testnet. It enforces:

- **Event cells** (128 bytes): each event's rules are anchored when it is created. When it is closed, the event moves from `Open` to `Settled` once, and records a Merkle root (a short fingerprint of who came and who didn't), so any guest can prove their own result.
- **Reputation cells** (80 bytes): each guest's Show-Up record. Counts can only go up, so nobody can quietly erase a no-show.
- Only the authorized issuer can create, update or remove these cells, and capacity rules are checked on chain.

## Proof it works

Every transaction below is on the public CKB Testnet (Pudge) and was checked as `committed` on December 17, 2026.

**Contract**

| What | Link |
|---|---|
| `turnup-registry` deploy (5,472 bytes, `data2`) | [0x09b46bdf...4b7808](https://pudge.explorer.nervos.org/transaction/0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808) |
| Code hash | `0x70be171f1b8a5f87e59da40c46b24a52563b05409ef47e1dbb22d94e36de35c4` |

**Contract running on chain** (from [`scripts/prove-ckb-testnet.mjs`](scripts/prove-ckb-testnet.mjs))

| Step | Transaction |
|---|---|
| Event anchored (`Open`) | [0x06f44c1e...3dd77b](https://pudge.explorer.nervos.org/transaction/0x06f44c1e2a739939da2f3a01ffded71d43571e220f0023ccd80ccf17a03dd77b) |
| Event finalized (`Open` to `Settled` + Merkle root) | [0xe5e0f173...d3b28e](https://pudge.explorer.nervos.org/transaction/0xe5e0f173de4a9b136709d5bd9cc4f1ea3315cbd34a168ad89e6cda0885d3b28e) |
| Reputation cell created | [0x2b08dee3...ff6893](https://pudge.explorer.nervos.org/transaction/0x2b08dee39719f70bf55382201f649be995d6eaeb43fa5d6d04b8ee2de5ff6893) |
| Reputation cell updated after a restart | [0xa40ce14f...82d264](https://pudge.explorer.nervos.org/transaction/0xa40ce14f577636ba306c42d9735fcdfb6de120ea8855649dca7304e8ef82d264) |

**Fiber on a live 5-node Testnet cluster** (`fnn v0.10.1`, from [`scripts/prove-fiber-testnet.mjs`](scripts/prove-fiber-testnet.mjs))

| Step | Result |
|---|---|
| Hold paid, then cancelled | **3 ms**, $0 fee, balance 400 to 400 CKB |
| Hold paid, then settled | **2 ms** |
| No-show split sent to a guest who came (keysend) | **112 ms**, fee 0, Alice 400 to 410 CKB, Bob 400 to 390 CKB |

**Full app, end to end** (from [`scripts/prove-live-e2e.mjs`](scripts/prove-live-e2e.mjs)): one Turnup server wired to the live Fiber cluster and the CKB contract at the same time.

| Step | Transaction or result |
|---|---|
| Event anchored | [0xb9d86193...0c7303](https://pudge.explorer.nervos.org/transaction/0xb9d86193f9acab8008cd44be7f5a64456067e58e856e1233eb542083690c7303) |
| Alice scans the door QR | $0 Fiber cancel |
| Bob skips, his deposit is split to Alice | 116 ms keysend, +5 / -5 CKB exact |
| Alice's reputation updated | [0x01dc6c0a...f7172c](https://pudge.explorer.nervos.org/transaction/0x01dc6c0a551cdce4cf672c7f3dfee257266b96ac813016010b6060ba9f17172c) |
| Bob's reputation updated | [0x59a8df5a...948cec](https://pudge.explorer.nervos.org/transaction/0x59a8df5a81ab76121c2b7b9b22faaf23e3515a8263534876253972d5f4948cec) |
| Event finalized, Merkle proof verified | [0x0e0d2c31...fdc86](https://pudge.explorer.nervos.org/transaction/0x0e0d2c3160a24eab0b5e6e6796b5cbf927642dd1742d49e1fa26aff2506fdc86) |
| Sponsor event anchored, 5 CKB sponsor pool paid by Fiber invoice, early cancel moves the waitlist | [0x7eed9e0e...930ebb0](https://pudge.explorer.nervos.org/transaction/0x7eed9e0ea3e2bdc366054eebf8c1893f299f3152bb3f9e1e2aefd2710930ebb0) |

**112 automated tests pass:** 17 Rust contract tests, plus 95 TypeScript tests (6 shared, 12 fiber, 14 ckb, 35 server, 28 web).

## Run it

You need Node 26 (Turnup uses the built-in `node:sqlite`) and pnpm.

### 1. Local sandbox (no setup, simulated payments)

```bash
pnpm install && pnpm build && pnpm start
```

Open `http://localhost:3001`. This mode uses a built-in Fiber simulator and an offline CKB copy, so you can click through every screen without a wallet or a node. The flows and rules are the same code the live mode runs.

### 2. Tests

```bash
pnpm test
cd packages/ckb/contracts/turnup-registry && cargo test
```

### 3. Live Testnet (real Fiber nodes and the real CKB contract)

```bash
node scripts/dev-live-sandbox.mjs   # starts 5 fnn v0.10.1 nodes, opens channels, serves the app on :3001
node scripts/prove-live-e2e.mjs     # runs the full flow above against Testnet and prints every tx hash
```

This needs a few things a fresh clone does not have:

- a CKB Testnet key with Testnet CKB from the [Pudge faucet](https://faucet.nervos.org/), saved at `data/deployer.key`
- the `fnn` binary in `fnn-bin/` and the node list in `nodes.testnet.json`
- `pnpm build` run first (the script loads `packages/server/dist`)

The script prints a desktop URL and a phone URL for the same Wi-Fi, so you can scan the door QR with a real phone.

## What is live and what is simulated

- **Live on Testnet:** the CKB contract, event and reputation cells, Fiber Hold Invoices, $0 cancels, settles and keysend payouts, all through the Turnup server.
- **Simulated:** the local sandbox in step 1. Guest wallets in the Testnet sandbox are the cluster's own demo nodes, paid with one tap, because there is no public Fiber wallet for phones yet.
- **Not built yet:** paying from a guest's own phone wallet. See the mainnet path in [SUBMISSION_QUEST3.md](SUBMISSION_QUEST3.md).

## Where things live

| Package | What it does |
|---|---|
| [`packages/shared`](packages/shared) | Types, rotating QR codes, Merkle proofs |
| [`packages/fiber`](packages/fiber) | `fnn v0.10.1` client, Hold Invoices, payouts, simulator, 5-node cluster scripts |
| [`packages/ckb`](packages/ckb) | The Rust contract ([`contracts/turnup-registry`](packages/ckb/contracts/turnup-registry)), cell encoding, Testnet client |
| [`packages/server`](packages/server) | Event rules, waitlist, check-in, settlement, REST and live updates |
| [`packages/web`](packages/web) | The app: event room, door screen, host view, passport |

More detail: [ARCHITECTURE.md](ARCHITECTURE.md).
