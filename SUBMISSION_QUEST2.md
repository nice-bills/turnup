# Turnup CKBoost Quest 2 draft

> Note for the author. Fill in your advisor's name and background in Q1. Update Q10 and Q14 once the UI is live and the first hosts have tried it. The deadline is Friday, December 18, 23:59 UTC.

---

### 1. Team update
I build Turnup on my own and write all of the code: the Fiber integration, the CKB contract, the backend and the UI. [Advisor name], who [advisor background, for example runs community events in Jakarta], advises me on organizer needs and go-to-market.

---

### 2. Team name
Turnup

---

### 3. Project overview
Turnup lets event organizers take a small refundable hold from each attendee. The attendee gets the hold back when they show up and loses it when they don't. The pitch is "RSVP for free, unless you flake."

An attendee claims a seat by paying a Fiber hold invoice, for example $5 in CKB. When they scan the rotating QR code at the door, Turnup cancels the hold and they pay nothing. If they cancel before the deadline, Turnup releases the hold and gives the seat to the next person on the waitlist. If they don't show up, Turnup settles the hold and splits the money over Fiber among the people who came, or sends it to the venue.

Each check-in also updates the attendee's Show-Up Score, which is stored in a cell on CKB. Attendees with a strong record pay no hold at any Turnup event. Attendees who often miss events pay double.

---

### 4. Problem or pain point
Free meetups and workshops lose 40 to 60% of their RSVPs to no-shows. A host plans food and space for 100 people, fills the Luma page, puts 60 people on a waitlist, and then 45 people walk in. The host pays for the empty seats, and people on the waitlist who wanted to come stay home.

Current fixes don't work well:
- Free RSVP tools cost the attendee nothing to ignore.
- A paid ticket or card deposit cuts casual attendance. Stripe also keeps about 2.9% plus $0.30 per charge even after a refund, so a free event with $5 deposits loses $45 to $60 to fees. Many attendees in Indonesia and Southeast Asia have no card that works for this.
- No card rail can split $20 of forfeited deposits into $0.80 payouts for 25 attendees.

---

### 5. Value proposition
Organizers get far fewer empty seats without charging people who come or paying refund fees. Attendees pay nothing when they show up, get a share of the deposits of people who didn't, and stop paying holds once their Show-Up Score is high.

---

### 6. Target audience
My first users are organizers of recurring tech and Web3 meetups with 20 to 300 attendees, such as BlockDev chapters, hackathon side events and founder dinners. They see high no-show rates every month, and their attendees already use crypto wallets.

After that, I want to reach small venues that lose money to booking no-shows, such as supper clubs, padel courts and fitness studios.

Turnup is not for stadium concerts, where non-refundable tickets already solve no-shows, or for online webinars, where an empty seat costs nothing.

---

### 7. Market research and size
I sized the market bottom-up from organizers and venues that run seat-limited events.

- **TAM, about $12B to $15B a year.** Event management software plus reservation software for restaurants, studios and sports courts, such as Resy, OpenTable, Mindbody and Playtomic.
- **SAM, about $480M a year.** About 400,000 recurring organizers and small venues in Southeast Asia, the US and Europe, at about $100 a month for RSVP and no-show tools.
- **SOM, $1.8M to $3.0M ARR in 24 months.** 1,500 to 2,500 organizers and venues at an average of $79 a month, plus a 5% fee on no-show money sent to venues. I start with developer and Web3 communities in Indonesia.

The main assumption is that a host running 1 to 4 events a month saves $250 to $1,500 per event in food and space when no-shows drop by 25 to 35 points. At that saving, a $49 to $199 monthly plan pays for itself.

---

### 8. Competition and differentiation
- **Luma, Meetup and Partiful** have good RSVP pages but no deposit.
- **Eventbrite, Stripe and Resy deposits** lose fees on refunds, take days to return money and can't split penalties across attendees.
- **Kickback** let Ethereum communities stake on RSVPs. It showed people wanted this, but every RSVP, check-in and withdrawal cost gas, and users had to claim payouts by hand.

Turnup is different in four ways. A Fiber hold invoice locks and cancels a hold for no fee in milliseconds. Attendees receive their share within seconds without claiming it. In the default mode the organizer earns nothing from no-shows, so they have no reason to mark someone absent. The Show-Up Score lives on CKB, so it follows the attendee to any organizer that uses Turnup.

---

### 9. Product-market fit
Organizers come back because they save money they can measure: fewer empty seats and less wasted food. Attendees come back because they get seats at no cost and, after 5 check-ins, stop paying holds. Neither depends on token rewards.

I will measure fit by the share of hosts who run a second and third event within 60 days, the drop in each host's no-show rate compared with their past Luma events, and how many attendees come to several Turnup events.

---

### 10. Validation and traction
So far I have tested the product, not the market.

- I deployed the `turnup-registry` contract to CKB Testnet and ran real event and Show-Up Score transactions against it.
- On 5 Fiber nodes running `fnn v0.10.1` on Testnet, I locked a hold invoice, cancelled it at check-in for no fee, settled a no-show, and paid out the split to attendees.
- I tried to break the server myself, for example by checking in remotely, double-booking seats and triggering a payout twice, and fixed each problem I found.

I have not run an event with outside attendees yet. Once the UI is live this week, my advisor and I will open a waitlist for meetup hosts and run a first test event with one of them.

---

### 11. User experience, onboarding and go-to-market
The attendee flow has three steps and no crypto words: pay a $5 refundable hold, scan the QR code at the door, pay nothing. Organizers create an event, set the hold and split rule, and open the door screen on a laptop or tablet.

For events more than two days away, the RSVP is free at first and the hold is requested 24 hours before the event, so money isn't locked for weeks. For mainstream users I plan to use Fiber LSPs and passkey wallets so nobody has to run a node.

Go-to-market:
1. **Months 1 to 3.** Work with CKB and BlockDev meetup hosts in Indonesia, starting with my advisor's network and the hosts on the waitlist.
2. **Months 4 to 9.** Ship a Telegram Mini App and a link that works next to Luma, so hosts keep their current channels.
3. **Months 9 to 18.** Move to supper clubs, padel courts and studios once fiat onramps and LSP wallets remove the crypto steps.

---

### 12. Revenue model and sustainability
- **Organizer plans, $49 to $199 a month.** Events up to 30 seats are free. Paid plans add branding, analytics across events, sponsor pools and door staff kiosks.
- **A 5% fee on venue recovery.** When no-show money goes to a venue, Turnup keeps 5%. Attendees who come never pay, and community events that pay no-show money to attendees pay no fee.
- **Sponsor pools.** A sponsor funds a pool that Turnup splits among checked-in attendees, for a 5 to 10% fee.

Running an event costs Turnup under $0.05 in Fiber routing, CKB cells and hosting. Each event shows Turnup to every attendee, and some of them run events of their own.

---

### 13. Fiber use and system design
Turnup uses two Fiber features.

**Hold invoices.** When an attendee RSVPs, the Turnup hub calls `new_invoice` with a `payment_hash` and keeps the preimage. The attendee's payment stays locked in the channel. At check-in or early cancel, the hub calls `cancel_invoice` and the money goes back with no fee. For a no-show, the hub calls `settle_invoice` with the preimage and publishes the preimage so anyone can check it against the hash.

**Keysend payouts.** After settlement, the hub divides the no-show money in whole Shannons and pays each checked-in attendee with `send_payment` and `keysend: true`. Each payment carries `custom_records` with the event ID and the reason.

On CKB, the `turnup-registry` type script stores each event's rules when it is created and an attendance Merkle root when it closes. It also stores each attendee's Show-Up Score and rejects updates that lower a counter, so a no-show can't be erased.

---

### 14. Technical implementation and roadmap
**Stack.**
- Fiber: official `fnn v0.10.1` with a TypeScript RPC client I wrote.
- CKB: a `no_std` Rust type script compiled for RISC-V, deployed with `@ckb-ccc/core`. Code hash `0x70be171f1b8a5f87e59da40c46b24a52563b05409ef47e1dbb22d94e36de35c4`, deploy transaction `0x09b46bdf9bd980cfdd45394963a49ec645ceb169c31482ea9bea401aee4b7808`.
- Backend: TypeScript on Node with SQLite, a REST API and a live event stream.

**Working today.** The contract runs on Testnet, the full hold, cancel, settle and payout flow works on live Fiber nodes, and 72 automated tests pass.

**Before December 18.** A simple web UI for creating events, RSVPing, checking in at the door and viewing the Show-Up Score. A hosted Testnet demo, a short README and a demo video.

**After the hackathon.** Fiber LSP and passkey wallets for mobile users, holds in the USDI stablecoin, and a Telegram Mini App for pilot events.

---

### 15. Security, regulation and key risks
**Security.**
- The door QR code changes every 10 seconds, so a screenshot sent to a friend stops working.
- In the default mode the organizer gets nothing from no-shows. Event rules and the final attendance root are on CKB, where anyone can check them.
- The server never exposes a preimage before its hold settles.
- Holds have a bounded expiry, and long-range events only lock money 24 hours ahead, so channel liquidity isn't tied up.

**Regulation.** Turnup is not gambling, since the attendee decides whether to show up, and not an investment, since the usual result is a $0 charge, like a restaurant no-show hold. Money stays in Fiber channels until settlement, and Turnup holds no fiat balances. Paying forfeited deposits to other attendees may still count as money transmission under OJK and Bank Indonesia rules, US state licenses or MiCA, especially once fiat onramps are added. I want advice from BlockDev, BRI Ventures and MDI Ventures on structuring that payout in Indonesia and on licensed partners for QRIS onramps.
