# Turnup: CKBoost Quest 3 submission pack

Show Me the Use Case: Fiber Network Product Hackathon. Final deliverables. Submissions close **Friday 18 December 2026, 23:59 UTC**.

> Notes for the author (delete before pasting):
> - The form field names in the last section follow the deliverables list on the hackathon announcement. Match them to the actual CKBoost form when it opens.

---

## 1. One-liner

Turnup lets meetup and workshop hosts take a small refundable deposit for free RSVPs: show up and it costs you $0, skip and your deposit goes to the people who came.

**Built on Fiber Network and Nervos CKB**
- **Fiber Network (`fnn v0.10.1`):** holds each guest's refundable deposit as a Hold Invoice. Showing up cancels it in **3 ms at $0 fee**. Skipping settles it in **2 ms**, and split payouts reach the guests who came in **112 ms**.
- **Nervos CKB (5.4 KB Rust RISC-V contract, live on Testnet):** locks each event's rules, its final attendance Merkle root (a single fingerprint of who came), and each guest's portable, tamper-proof Show-Up Passport on chain.

## 2. Elevator pitch

Free events lose a large share of their RSVPs to no-shows. Hosts buy food for people who never arrive, and the waitlist stays home.

With Turnup, a guest locks a small deposit to hold a seat. At the door they scan a QR code that changes every 10 seconds, and the deposit is released. They paid nothing. If they skip, their deposit is split among the guests who came, or helps cover the venue.

It works because a Fiber Hold Invoice can lock money and then undo the lock in milliseconds for $0. No refund, no card fee, no escrow to trust.

---

## 3. Problem

Who has it: people who run free or cheap events with limited seats. Tech meetups, workshops, supper clubs, study groups, community dinners and small venues that take bookings.

What happens: a free RSVP costs nothing to ignore. Organizers commonly report that 40 to 60% of free RSVPs never show. The host plans food and space for 80, the event shows "full" with a waitlist, and 40 people walk in. The host pays for empty seats. People on the waitlist who wanted to come stayed home.

Why current fixes fail:

- **Free RSVP tools** have no cost for flaking.
- **Paid tickets** fix no-shows but scare off casual guests, and the event is no longer free.
- **Card deposits** keep a processing fee even after a refund, so a free event loses money on every guest who does show up. Many guests also have no card that works for this.
- **No card network** can split $20 of missed deposits into $0.80 payouts for 25 people.

## 4. Solution

1. **Hold a seat.** The guest presses and holds the RSVP button (one second, so nobody books by accident) and pays a small Fiber Hold Invoice. The money is locked, not taken.
2. **Show up and scan.** The door screen shows a QR code that rotates every 10 seconds. The guest scans it with their phone camera. Turnup cancels the hold. The guest paid $0.
3. **Or skip.** When doors close, Turnup settles the holds of guests who never came and pays them out using the host's rule:
   - **Split among guests who showed:** missed deposits are shared equally by the people who came.
   - **Cover the venue:** 95% to the host or venue, 5% Turnup fee.
   - **Sponsor top-up:** a sponsor funds a welcome pool, and pool plus missed deposits are split among guests who came.

Around that core:

- **Automatic waitlist.** An early cancel, or an unpaid hold that expires after 10 minutes, moves the next person up.
- **Show-Up Passport.** Each guest's record is stored on CKB and works at every Turnup event. After 5 verified check-ins with 90% or better attendance, the guest RSVPs with no deposit. Guests who often skip pay double.
- **Proof for every guest.** When an event closes, a Merkle root (a short fingerprint of who came and who didn't) is written on CKB, and any guest can check their own result against it.

## 5. Why only Fiber and CKB can do this

**The deposit has to be free to undo, instantly, every time.** Most guests do show up. If releasing their deposit costs a fee or takes days, the system punishes the people it is meant to reward.

- A **Fiber Hold Invoice** locks the guest's payment inside the payment channel without completing it. Turnup either cancels it (money never left the guest, no fee) or settles it by revealing a secret. Measured on live Fiber Testnet: **cancel in 3 ms at $0**, settle in 2 ms.
- **Tiny split payouts** are normal on Fiber. A no-show deposit reached a guest who came **112 ms** after settle, with a fee of 0. Card rails cannot send $0.80 to 25 people.
- **CKB cells hold the rules and the reputation.** A 5.4 KB Rust contract on CKB Testnet makes each event's rules fixed once anchored, lets an event close only once, and lets a guest's attendance counts only go up. A guest's Show-Up Passport is portable to any host because it lives on chain, not in one organizer's database.

---

## 6. Verified Testnet proof and links

- **Repository:** https://github.com/nice-bills/turnup
- **Live app:** https://getturnup.onrender.com
- **Video:** https://youtu.be/CxOCib5Q7GE

**Contract on CKB Testnet (Pudge)**

- `turnup-registry`, 5,472 bytes, hash type `data2`
- Code hash: `0x70be171f1b8a5f87e59da40c46b24a52563b05409ef47e1dbb22d94e36de35c4`
- Deploy: https://pudge.explorer.nervos.org/transaction/0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808
- Source: `packages/ckb/contracts/turnup-registry`

**Contract in use** (`scripts/prove-ckb-testnet.mjs`)

- Event anchored: https://pudge.explorer.nervos.org/transaction/0x06f44c1e2a739939da2f3a01ffded71d43571e220f0023ccd80ccf17a03dd77b
- Event finalized with Merkle root: https://pudge.explorer.nervos.org/transaction/0xe5e0f173de4a9b136709d5bd9cc4f1ea3315cbd34a168ad89e6cda0885d3b28e
- Reputation created: https://pudge.explorer.nervos.org/transaction/0x2b08dee39719f70bf55382201f649be995d6eaeb43fa5d6d04b8ee2de5ff6893
- Reputation updated after restart: https://pudge.explorer.nervos.org/transaction/0xa40ce14f577636ba306c42d9735fcdfb6de120ea8855649dca7304e8ef82d264

**Fiber, live 5-node `fnn v0.10.1` Testnet cluster** (`scripts/prove-fiber-testnet.mjs`)

- Hold paid then cancelled: 3 ms, $0 fee, balance 400 to 400 CKB
- Hold paid then settled: 2 ms
- Keysend split payout: 112 ms, fee 0 (Alice 400 to 410 CKB, Bob 400 to 390 CKB)

**Full app end to end** (`scripts/prove-live-e2e.mjs`): one Turnup server on the live Fiber cluster and the CKB contract together.

- Event anchored: https://pudge.explorer.nervos.org/transaction/0xb9d86193f9acab8008cd44be7f5a64456067e58e856e1233eb542083690c7303
- Alice checks in with the rotating QR: $0 Fiber cancel
- Bob skips, his deposit is split to Alice: 116 ms keysend, +5 / -5 CKB exact
- Alice reputation: https://pudge.explorer.nervos.org/transaction/0x01dc6c0a551cdce4cf672c7f3dfee257266b96ac813016010b6060ba9f17172c
- Bob reputation: https://pudge.explorer.nervos.org/transaction/0x59a8df5a81ab76121c2b7b9b22faaf23e3515a8263534876253972d5f4948cec
- Event finalized, Merkle proof verified: https://pudge.explorer.nervos.org/transaction/0x0e0d2c3160a24eab0b5e6e6796b5cbf927642dd1742d49e1fa26aff2506fdc86
- Sponsor event (5 CKB sponsor pool paid by standard Fiber invoice, early cancel promotes the waitlist): https://pudge.explorer.nervos.org/transaction/0x7eed9e0ea3e2bdc366054eebf8c1893f299f3152bb3f9e1e2aefd2710930ebb0

All ten transactions above returned `committed` from the CKB Testnet RPC on 17 December 2026.

**Tests:** 112 automated tests pass. 17 Rust contract tests, 6 shared, 12 fiber, 14 ckb, 35 server, 28 web.

**What is live and what is simulated**

- Live: the CKB contract and cells, Fiber Hold Invoices, $0 cancels, settles and keysend payouts through the Turnup server.
- Simulated: the zero-setup local sandbox uses a Fiber simulator and an offline CKB copy. In the Testnet sandbox, guest wallets are the cluster's own demo nodes, paid with one tap.
- Not built yet: paying from a guest's own phone wallet (see the mainnet path below).

---

## 7. Adoption and mainnet path

**First users.** Hosts of recurring tech and crypto meetups with 20 to 300 guests. They feel no-shows every month, their guests already use wallets, and one host runs many events, so one sign-up brings repeat use.

**How they find it.** Through the event communities they already post in: Nervos and Fiber community events first, then other developer meetup groups and hackathon side events. Every Turnup event page is seen by every guest, so each event advertises the next one.

**Why they switch.** They keep free RSVPs, stop paying for empty seats, and guests who come lose nothing. Reliable guests earn deposit-free RSVPs, which gives them a reason to want the next host to use Turnup too.

**Next groups.** Workshops and study groups with fixed seats. Then small venues that lose money to booking no-shows: supper clubs, studios, courts.

**How a real guest uses it on an iPhone, no terminal:**

1. Today, on Testnet: the hold invoice is shown as a QR code and a copyable string. The rotating door QR already opens a normal web link, so the guest scans it with the iPhone camera in Safari and is checked in.
2. For mainnet: the hold invoice becomes a standard `fiber:` payment link QR, so any Fiber wallet on the phone can pay it with one tap.
3. Guests without a Fiber wallet: the plan is an in-browser Fiber node (Fiber's browser WASM build, expected with Fiber v0.11) backed by a JoyID passkey and a hosted LSP (a service that keeps a phone's payment channel reachable). The guest signs with Face ID and never sees a seed phrase. This is the plan, not shipped.

**Money.** Hosts start free. Revenue comes from the 5% fee on the "cover the venue" rule, then a monthly plan for venues and hosts who run many events.

**Roadmap after the hackathon**

1. Hosted deploy with the live Testnet cluster, and first pilot events with real hosts.
2. Guest payment from a real phone wallet (`fiber:` links, then browser WASM plus passkey).
3. Mainnet with stablecoin deposits, so a $5 hold stays $5.
4. Calendar and event-page integrations, so a host can add Turnup to an event they already listed.

---

## 8. Demo video: 3-minute script and shot list

Target 2:45 so there is spare time. Recorded on the live Testnet sandbox (`node scripts/dev-live-sandbox.mjs`), screen at phone-readable zoom, plus one real iPhone camera shot.

| Time | On screen | Voiceover (spoken) |
|---|---|---|
| 0:00-0:15 | Empty chairs at a meetup, then a sign-up page showing "80 going". | "You host a free meetup. Eighty people RSVP. You order food for eighty. Forty show up. The rest never said a word." |
| 0:15-0:30 | Turnup logo, then the event room with its seats. | "Turnup fixes that. Guests put down a small deposit to hold a seat. Show up, and it costs you nothing. Skip, and your deposit goes to the people who came." |
| 0:30-0:50 | Host view: create "Thursday Builders Meetup", 20 seats, 10 CKB hold, pick "Split among guests who showed". Click Create. The telemetry line shows the CKB anchor tx. | "I'm the host. I set twenty seats, a ten CKB deposit, and pick the rule: missed deposits get split among the people who came. The event's rules are now written on the CKB blockchain, so I can't change them later." |
| 0:50-1:15 | Guest view as Alice. Press and hold the RSVP button until the ring fills. The hold invoice appears. Tap "Pay from Testnet wallet". Status turns to Held. Repeat quickly as Bob. | "Alice presses and holds to RSVP. That's a Fiber Hold Invoice. Her money is locked in the payment channel, but it hasn't been taken. Bob does the same." |
| 1:15-1:25 | Event full. Charlie RSVPs and lands on the waitlist. | "The room's full, so Charlie goes on the waitlist." |
| 1:25-1:55 | Door screen on a laptop, QR visibly changing. Cut to a real iPhone: camera app pointed at the screen, tap the link, Safari opens, "Checked in, $0" appears. Back to the inspector: Alice's balance unchanged. | "At the door, this code changes every ten seconds, so a screenshot in the group chat is useless. Alice scans it with her normal iPhone camera. Checked in. Turnup cancelled her hold in a few milliseconds. She paid exactly zero." |
| 1:55-2:20 | Host taps "Close doors and settle". Settlement panel: Bob marked no-show, payout to Alice shown, telemetry shows settle and keysend. Inspector balances: Alice up, Bob down. | "Bob never came. When doors close, Turnup settles Bob's hold and sends his deposit to Alice. That payout took about a tenth of a second, with no fee. No card network can send amounts this small to this many people." |
| 2:20-2:35 | Explorer tab: the event finalize tx on pudge.explorer.nervos.org, then the Passport tab showing Alice's count go up. | "The result is written on CKB: who came, who didn't, and each guest's show-up record. After five check-ins with a clean record, Alice RSVPs with no deposit at all, at any Turnup event." |
| 2:35-2:50 | Repo page, then the end card: "Turnup. Free RSVPs people show up for." plus repo URL and live URL. | "Turnup. Built on Fiber and CKB, running on Testnet today. Try it at the link below." |

Production notes:

- No slides during 0:30 to 2:35. It is the real app on Testnet.
- The iPhone shot is filmed with a second phone or screen-recorded on the iPhone. Keep the rotating QR visible in the same frame for a second before the scan.
- Burn in captions. Many judges watch muted.

---

## 9. YouTube

**Title options** (under 70 characters):

1. Turnup: free RSVPs people actually show up for (Fiber on CKB)
2. Show up and pay $0. Skip and pay the people who came
3. Turnup: no-show deposits on Fiber Hold Invoices

**Description**

```
Turnup lets meetup and workshop hosts take a small refundable deposit for free RSVPs. Show up and scan the door QR: you pay $0. Skip: your deposit is split among the guests who came, or covers the venue.

Built for the Show Me the Use Case: Fiber Network Product Hackathon (Nervos, CKBoost Quest 3).

How it works:
- The deposit is a Fiber Hold Invoice. The money is locked, not taken.
- Check-in cancels the hold in milliseconds for $0 (3 ms on Fiber Testnet).
- No-show holds are settled and split to guests who came (112 ms keysend, 0 fee).
- A 5.4 KB Rust contract on CKB Testnet anchors each event and stores each guest's show-up record.

Live app: https://getturnup.onrender.com
Code: https://github.com/nice-bills/turnup
Contract deploy: https://pudge.explorer.nervos.org/transaction/0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808

Chapters
0:00 The no-show problem
0:15 What Turnup does
0:30 Host creates an event
0:50 Guests RSVP with a Fiber Hold Invoice
1:15 Waitlist
1:25 iPhone scans the rotating door QR, $0 cancel
1:55 No-show deposit split over Fiber
2:20 Proof on CKB and the Show-Up Passport
2:35 Try it
```

**Tags:** Fiber Network, Nervos, CKB, CKBoost, hold invoice, event RSVP, no-shows, meetups, payments, hackathon

**Thumbnail**

- Text: **"Show up. Pay $0."** (large), small line under it: "Skip, and pay the people who came".
- Image: a phone held up to the rotating door QR on the left, with a green "Checked in, $0" toast; the right side mostly empty dark background so the text reads at phone size.
- 1280x720, one accent color, no logos except a small Turnup wordmark in a corner.

---

## 10. X / Twitter

**Launch post**

```
Free RSVPs are free to ignore. Hosts buy food for 80 and 40 show up.

Turnup: guests lock a small deposit to hold a seat. Scan the door QR and you pay $0. Skip and your deposit goes to the people who came.

Built on Fiber Hold Invoices + @NervosNetwork CKB. Live on Testnet.

https://youtu.be/CxOCib5Q7GE
```

**Thread (4 posts)**

1/
```
The trick is a Fiber Hold Invoice. Your payment is locked in the channel, not taken. When you check in, Turnup cancels it. Measured on Fiber Testnet: 3 ms, $0 fee, balance back to the exact same number.
```

2/
```
If you skip, Turnup settles your hold and splits it to the guests who came. On Testnet the payout reached the other guest 112 ms later, fee 0. Try sending $0.80 to 25 people with a card.
```

3/
```
The door QR changes every 10 seconds, so a screenshot in the group chat is dead on arrival. Scan it with a normal phone camera and you're in.
```

4/
```
Your show-up record lives in a cell on CKB, enforced by a 5.4 KB Rust contract. 5 clean check-ins and you RSVP with no deposit at any Turnup event.

Code + Testnet tx links: https://github.com/nice-bills/turnup
```

Check the official handles before posting.

---

## 11. CKBoost Quest 3 form answers

**Project name**
Turnup

**Team name and members**
Turnup. Solo builder: I wrote all of it, including the Fiber integration, the CKB contract, the server and the web app.

**Project summary**
Turnup lets meetup and workshop hosts take a small refundable deposit for free RSVPs. A guest holds a seat by paying a Fiber Hold Invoice. At the door they scan a QR code that rotates every 10 seconds, and Turnup cancels the hold: they paid $0. If they skip, the hold is settled and split among the guests who came, or sent to the venue, or added to a sponsor pool. Each guest's attendance is stored in a CKB cell, and guests with 5 clean check-ins RSVP with no deposit.

**Target audience, market research, product-market fit and user acquisition**
First users are hosts of recurring tech and crypto meetups with 20 to 300 guests. They see no-shows every month and their guests already use wallets. Next are workshops and study groups with fixed seats, then small venues that lose money to booking no-shows, such as supper clubs and studios. Product fit: the host keeps free RSVPs but stops paying for empty seats, and guests who show up lose nothing. Acquisition: start with Nervos and Fiber community events, then other developer meetup groups and hackathon side events. Every guest sees Turnup at check-in, so each event markets the next. Market sizing is in my Quest 2 answers.

**Hosted product interface**
https://getturnup.onrender.com

**Video demonstration**
https://youtu.be/CxOCib5Q7GE

**Technical breakdown, including how the project uses Fiber**
Every seat deposit is a Fiber Hold Invoice created through `fnn v0.10.1` JSON-RPC (`new_invoice` with only a `payment_hash`). When the guest pays, the invoice shows `Received`: the funds are locked, not taken. Check-in or an early cancel calls `cancel_invoice`, which undoes the lock at $0 (3 ms on Testnet). A no-show calls `settle_invoice` with the preimage (2 ms), then the server sends keysend payouts with `custom_records` to each guest who came (112 ms, fee 0). Sponsor pools are paid with a standard Fiber invoice. On CKB, a 5.4 KB `no_std` Rust contract (`turnup-registry`, RISC-V) enforces 128-byte event cells (rules fixed at creation, one-time close with a Merkle root of attendance) and 80-byte reputation cells (counts only go up, issuer-only updates). The server (Node 26, SQLite) handles seat locks, the waitlist, a 10-second rotating HMAC door QR, crash-safe settlement that never double-pays, and live updates. 112 automated tests pass, and three scripts prove the flow on live Testnet. Live: contract, cells, Fiber holds, cancels, settles and payouts. Simulated: the zero-setup local sandbox, and guest wallets in the Testnet sandbox are demo nodes. Code: https://github.com/nice-bills/turnup

**Future roadmap and go-to-market**
1. Hosted deploy and first pilot events with real hosts. 2. Payment from a guest's own phone wallet: `fiber:` payment link QR first, then an in-browser Fiber node with a JoyID passkey and a hosted LSP, so guests pay with Face ID and no seed phrase. 3. Mainnet with stablecoin deposits. 4. Integrations with the event pages and calendars hosts already use. Revenue: a 5% fee on "cover the venue" payouts, then a monthly plan for hosts and venues that run many events.

**AI allowance claim**
Author to decide. Up to $20 may be claimed with receipts.

---

## 12. Final CKBoost form (the 4 real fields)

**1. Project pitch**

Turnup is for people who host free meetups and workshops and are tired of half their RSVPs not showing up. Guests hold a seat with a small refundable deposit on Fiber Network. Show up and scan the door code, and you pay $0. Skip, and your deposit goes to the people who came.

**2. Demo video**

https://youtu.be/CxOCib5Q7GE (1:48)

The video follows one event from start to finish:

1. **Host creates an event.** They set the seats, the deposit (5 CKB) and who gets the deposits of people who skip. These rules are saved on Nervos CKB and can't be changed later.
2. **Guest RSVPs.** They press and hold for one second, then pay a Fiber Hold Invoice. *Fiber:* the money is locked in the guest's own channel, not taken.
3. **Guest arrives.** They scan the host's door code, which changes every 10 seconds so screenshots don't work. *Fiber:* the hold is cancelled and the guest pays $0 (3 ms, no fee, measured on Testnet).
4. **Host settles the event.** *Fiber:* deposits from no-shows are collected and split between the guests who came (2 ms to settle, 112 ms for payouts on Testnet). Each guest's Show-Up Passport updates on CKB. Five clean check-ins earn a seat with no deposit.
5. **Proof.** The Inspector shows the live Fiber Testnet nodes, the CKB contract and a real transaction on the CKB explorer.

**Mocked steps:** steps 1 to 4 were recorded on the local sandbox (a built-in Fiber simulator and an offline copy of CKB) so the recording is clean and repeatable. It is the same app code as the live site. The timings in the video were measured on live Fiber Testnet (transaction links are in the README). The Inspector and explorer shots are from the live site. Guests are demo characters, and their wallets are Fiber nodes I run, because there is no Fiber wallet for phones yet.

**3. Hosted demo and testing instructions**

https://getturnup.onrender.com

It runs on live Fiber Testnet (5 `fnn v0.10.1` nodes) and a CKB Testnet contract. No wallet or signup needed, and it works on a phone.

1. **Event tab:** choose a guest at the top (for example Alice), then press and hold the button for one second to RSVP.
2. Tap **Pay from Testnet wallet**. Your seat now shows as locked. **Release seat, free** cancels it at $0.
3. **Check in:** open the **Door** tab on a laptop and scan its code with the phone you RSVPed on. On one device, tap **Scan & release $0 hold** on the Door tab, or **Arrived** next to the guest on the **Host** tab.
4. **Host tab:** tap **Close doors now**, then **Settle event**. Guests who came get paid, and the **Passport** tab shows their updated record.
5. Tap **Inspector** (top right) to see live node status, invoice states and transaction links.

To make your own event, go to **Host → New event**. This is a shared public sandbox, so other people may be clicking around at the same time.

Code: https://github.com/nice-bills/turnup

**4. What works now and what comes next**

**Works today, live on Testnet:** hosts create events with their own rules (deposit, seats, where no-show deposits go, start and close times, free-cancel deadline). Guests press and hold to RSVP and pay a Fiber Hold Invoice. Check-in at the door cancels the hold at $0, and so does an early cancel. There is a waitlist and a sponsor pool that sponsors fund through a Fiber invoice. Settlement splits no-show deposits to the guests who came. Show-Up Passports are stored on CKB, and five clean check-ins earn a no-deposit seat. 112 automated tests pass.

**Mocked or incomplete:** guests pay from Fiber nodes I run, using the one-tap Testnet wallet button, because there is no Fiber wallet for phones yet. The public demo has no host accounts, so anyone can act as host. It runs on Testnet with CKB only, not mainnet or stablecoins.

**Since Quest 2:** at Quest 2 I had the CKB contract and the Fiber hold, cancel, settle and payout flow working with 72 tests, but no interface. Since then I built the phone-first web app, the hosted live Testnet demo, the one-tap Testnet wallet, the waitlist, sponsor pools, no-deposit seats for reliable guests, and the Inspector. Tests went from 72 to 112. When I tested on my own phone, I found that guests opening the Door tab thought they needed a code of their own. Now guests see "Point your camera at the host's screen", and only the host's screen shows the code. I haven't run an event with outside guests yet.

**Next:**
1. Run pilot events with real meetup hosts, starting in the Nervos and BlockDev community. I'll measure show-up rates against free RSVPs and whether guests accept a deposit.
2. Let guests pay from their own phone: a `fiber:` payment link first, then a Fiber node in the browser with a JoyID passkey and a hosted LSP, so paying takes Face ID and no seed phrase.
3. Launch on mainnet with stablecoin deposits.
4. Connect to Luma and Telegram so hosts keep the tools they already use.
