import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import {
  computeAttendanceMerkleRoot,
  generateHoldSecret,
  generateRotatingQr,
  randomHex32,
  verifyPreimage,
} from '@turnup/shared';
import type {
  CkbAnchorEventParams,
  CkbClient,
  CkbFinalizeEventParams,
  CkbTxReceipt,
  CkbUpdateReputationParams,
  DemoParticipant,
  FiberCurrency,
  FiberEngine,
  FiberInvoiceStatus,
  FiberPaymentResult,
  Hex,
  HoldInvoiceResult,
  NodeBalanceSnapshot,
} from '@turnup/shared';
import {
  TurnupDatabase,
  TurnupError,
  TurnupService,
  createTurnupHttpServer,
} from '../src/index.js';

const HOST_PUBKEY = `0x${'11'.repeat(32)}` as Hex;
const HUB_PUBKEY = `0x${'22'.repeat(32)}` as Hex;
const A_PUBKEY = `0x${'aa'.repeat(32)}` as Hex;
const B_PUBKEY = `0x${'bb'.repeat(32)}` as Hex;
const C_PUBKEY = `0x${'cc'.repeat(32)}` as Hex;
const D_PUBKEY = `0x${'dd'.repeat(32)}` as Hex;

interface TestInvoice {
  paymentHash: Hex;
  paymentPreimage: Hex;
  amountShannons: string;
  invoiceAddress: string;
  status: FiberInvoiceStatus;
}

class TestFiberEngine implements FiberEngine {
  readonly mode = 'simulated' as const;
  readonly currency: FiberCurrency = 'Fibt';
  readonly invoices = new Map<Hex, TestInvoice>();
  readonly cancelCalls: Hex[] = [];
  readonly settleCalls: Array<{ paymentHash: Hex; paymentPreimage: Hex }> = [];
  readonly payoutsSent: Array<{
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
  }> = [];
  holdInvoiceCount = 0;
  private invoiceCounter = 0;
  private payoutCounter = 0;
  readonly participants: DemoParticipant[] = [
    {
      id: 'hub',
      name: 'Turnup Hub',
      role: 'hub',
      pubkey: HUB_PUBKEY,
      ckbAddress: 'ckt1hub',
    },
    {
      id: 'host',
      name: 'Venue Host',
      role: 'host',
      pubkey: HOST_PUBKEY,
      ckbAddress: 'ckt1host',
    },
    {
      id: 'node_a1',
      name: 'Alice',
      role: 'attendee',
      pubkey: A_PUBKEY,
      ckbAddress: 'ckt1alice',
    },
    {
      id: 'node_b1',
      name: 'Bob',
      role: 'attendee',
      pubkey: B_PUBKEY,
      ckbAddress: 'ckt1bob',
    },
    {
      id: 'node_c1',
      name: 'Cara',
      role: 'attendee',
      pubkey: C_PUBKEY,
      ckbAddress: 'ckt1cara',
    },
  ];

  async createHoldInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
    finalExpiryDeltaMs?: number;
  }): Promise<HoldInvoiceResult> {
    this.holdInvoiceCount++;
    const { paymentHash, paymentPreimage } = generateHoldSecret();
    const invoiceAddress = `fiber-hold-${++this.invoiceCounter}`;
    const status: FiberInvoiceStatus = 'Open';
    this.invoices.set(paymentHash, {
      paymentHash,
      paymentPreimage,
      amountShannons: params.amountShannons,
      invoiceAddress,
      status,
    });
    return {
      paymentHash,
      paymentPreimage,
      invoiceAddress,
      amountShannons: params.amountShannons,
      status,
      expiresAt: Date.now() + 3_600_000,
    };
  }

  async payHoldInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: 'Success' | 'Failed' }> {
    const invoice = this.invoices.get(params.paymentHash);
    if (!invoice) throw new Error(`Unknown invoice ${params.paymentHash}`);
    invoice.status = 'Received';
    return { status: 'Received', paymentStatus: 'Success' };
  }

  async getInvoiceStatus(paymentHash: Hex): Promise<FiberInvoiceStatus> {
    const invoice = this.invoices.get(paymentHash);
    if (!invoice) throw new Error(`Unknown invoice ${paymentHash}`);
    return invoice.status;
  }

  async cancelHoldInvoice(paymentHash: Hex): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const invoice = this.invoices.get(paymentHash);
    if (!invoice) throw new Error(`Unknown invoice ${paymentHash}`);
    invoice.status = 'Cancelled';
    this.cancelCalls.push(paymentHash);
    return { status: 'Cancelled', latencyMs: 37 };
  }

  async settleHoldInvoice(params: {
    paymentHash: Hex;
    paymentPreimage: Hex;
  }): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const invoice = this.invoices.get(params.paymentHash);
    if (!invoice) throw new Error(`Unknown invoice ${params.paymentHash}`);
    this.settleCalls.push({ ...params });
    invoice.status = 'Paid';
    return { status: 'Paid', latencyMs: 52 };
  }

  async sendPayout(params: {
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
  }): Promise<FiberPaymentResult> {
    this.payoutsSent.push({ ...params });
    this.payoutCounter++;
    const hash = `0x${this.payoutCounter.toString(16).padStart(64, 'f')}` as Hex;
    return {
      paymentHash: hash,
      paymentPreimage: null,
      status: 'Success',
      feeShannons: '0',
      latencyMs: 21 + this.payoutCounter,
    };
  }

  async getClusterSnapshot(): Promise<NodeBalanceSnapshot[]> {
    return this.participants.map((p) => ({
      nodeId: p.id,
      name: p.name,
      role: p.role,
      pubkey: p.pubkey,
      localBalanceShannons: '500000000',
      remoteBalanceShannons: '500000000',
      pendingHoldShannons: '0',
      channelCount: 1,
      connected: true,
    }));
  }

  getParticipants(): DemoParticipant[] {
    return this.participants;
  }
}

class TestCkbClient implements CkbClient {
  readonly mode = 'offline' as const;
  readonly contractCodeHash = `0x${'ab'.repeat(32)}` as Hex;
  readonly anchorCalls: CkbAnchorEventParams[] = [];
  readonly anchorReceipts: CkbTxReceipt[] = [];
  readonly finalizeCalls: CkbFinalizeEventParams[] = [];
  readonly reputationCalls: CkbUpdateReputationParams[] = [];
  private counter = 0;

  private nextHash(): Hex {
    this.counter++;
    return `0x${this.counter.toString(16).padStart(64, '0')}` as Hex;
  }

  private receipt(): CkbTxReceipt {
    const txHash = this.nextHash();
    return {
      txHash,
      explorerUrl: this.getExplorerTxUrl(txHash),
      mode: 'offline',
      cellDataHex: '0x1234',
    };
  }

  async anchorEvent(params: CkbAnchorEventParams): Promise<CkbTxReceipt> {
    this.anchorCalls.push({ ...params });
    const receipt = this.receipt();
    this.anchorReceipts.push(receipt);
    return receipt;
  }

  async finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt> {
    this.finalizeCalls.push({ ...params });
    return this.receipt();
  }

  async updateReputation(params: CkbUpdateReputationParams): Promise<CkbTxReceipt> {
    this.reputationCalls.push({ ...params });
    return this.receipt();
  }

  getExplorerTxUrl(txHash: Hex): string {
    return `https://explorer.nervos.org/transaction/${txHash}`;
  }

  async getStatus() {
    return {
      mode: this.mode,
      rpcUrl: 'http://127.0.0.1:8114',
      tipBlockNumber: '100',
      contractDeployed: true,
      contractCodeHash: this.contractCodeHash,
      deployerAddress: null,
    };
  }
}

interface TestContext {
  db: TurnupDatabase;
  fiber: TestFiberEngine;
  ckb: TestCkbClient;
  service: TurnupService;
  clock: { now: number };
}

function createContext(startNow = 1_700_000_000_000): TestContext {
  const db = new TurnupDatabase(':memory:');
  const fiber = new TestFiberEngine();
  const ckb = new TestCkbClient();
  const clock = { now: startNow };
  const service = new TurnupService({ db, fiber, ckb, now: () => clock.now });
  return { db, fiber, ckb, service, clock };
}

async function createBasicEvent(
  ctx: TestContext,
  overrides: Partial<{
    capacity: number;
    stakeShannons: string;
    splitMode: 'attendee_pool' | 'venue_recovery' | 'sponsor_boosted';
    sponsorPoolShannons: string;
    title: string;
  }> = {},
) {
  return ctx.service.createEvent({
    title: overrides.title ?? 'Demo Night',
    description: 'Test event',
    venue: 'Main Hall',
    hostId: 'host',
    hostName: 'Venue Host',
    hostPubkey: HOST_PUBKEY,
    capacity: overrides.capacity ?? 10,
    stakeShannons: overrides.stakeShannons ?? '1000',
    sponsorPoolShannons: overrides.sponsorPoolShannons,
    splitMode: overrides.splitMode ?? 'attendee_pool',
  });
}

function attendee(index: 'a' | 'b' | 'c' | 'd') {
  const map = {
    a: { attendeeId: 'alice', attendeeName: 'Alice', attendeePubkey: A_PUBKEY, attendeeCkbAddress: 'ckt1alice' },
    b: { attendeeId: 'bob', attendeeName: 'Bob', attendeePubkey: B_PUBKEY, attendeeCkbAddress: 'ckt1bob' },
    c: { attendeeId: 'cara', attendeeName: 'Cara', attendeePubkey: C_PUBKEY, attendeeCkbAddress: 'ckt1cara' },
    d: { attendeeId: 'dan', attendeeName: 'Dan', attendeePubkey: D_PUBKEY, attendeeCkbAddress: 'ckt1dan' },
  } as const;
  return map[index];
}

async function checkInViaDoor(ctx: TestContext, eventId: string, attendeeId: string, qrToken?: string) {
  const qr = ctx.service.getLiveDoorQr(eventId, ctx.clock.now);
  return ctx.service.checkInAttendee({
    eventId,
    attendeeId,
    qrToken: qrToken ?? qr.encoded,
    nowMs: ctx.clock.now,
  });
}

// ============================================================================
// 1. Event creation + CKB L1 anchor
// ============================================================================

test('createEvent validates input, stores CKB anchor tx, emits telemetry', async () => {
  const ctx = createContext();
  try {
    await assert.rejects(
      () =>
        ctx.service.createEvent({
          title: '',
          venue: 'Hall',
          hostPubkey: HOST_PUBKEY,
          capacity: 5,
          stakeShannons: '1000',
          splitMode: 'attendee_pool',
        }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 400,
    );

    await assert.rejects(
      () =>
        ctx.service.createEvent({
          title: 'Bad Stake',
          venue: 'Hall',
          hostPubkey: HOST_PUBKEY,
          capacity: 5,
          stakeShannons: '0',
          splitMode: 'attendee_pool',
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'VALIDATION_ERROR',
    );

    const event = await createBasicEvent(ctx, { capacity: 3, stakeShannons: '5000' });
    assert.equal(event.status, 'open');
    assert.match(event.id, /^evt_/);
    assert.ok(event.qrSecret.length > 10);
    assert.equal(event.ckbCreateTxHash, ctx.ckb.anchorReceipts[0]?.txHash);
    assert.equal(ctx.ckb.anchorCalls.length, 1);
    assert.equal(ctx.ckb.anchorCalls[0]?.eventId, event.id);
    assert.equal(ctx.ckb.anchorCalls[0]?.stakeShannons, '5000');

    const stored = ctx.service.getEventDetails(event.id);
    assert.equal(stored.event.ckbCreateTxHash, event.ckbCreateTxHash);
    assert.equal(stored.event.splitMode, 'attendee_pool');
    assert.equal('qrSecret' in stored.event, false);

    const telemetry = ctx.service.getRecentTelemetry(10);
    assert.deepEqual(
      telemetry.map((t) => t.kind),
      ['event_created', 'ckb_event_anchored'],
    );
    assert.equal(ctx.service.listEvents().length, 1);
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 2. Capacity + Waitlist + Early Cancel ($0) + Waitlist Auto-Swap
// ============================================================================

test('capacity waitlist, $0 early cancel, duplicate prevention, and waitlist auto-swap', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, { capacity: 1, stakeShannons: '2000' });

    const alice = await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      autoPayFromNodeId: 'node_a1',
    });
    assert.equal(alice.status, 'held');
    assert.equal(alice.invoiceStatus, 'Received');
    assert.equal(alice.requiredStakeShannons, '2000');
    assert.ok(alice.paymentHash);
    assert.equal('paymentPreimage' in alice, false);

    const alicePreimage = ctx.db.getRsvp(alice.id)?.paymentPreimage;
    assert.ok(alicePreimage);

    // Duplicate active RSVP rejected
    await assert.rejects(
      () => ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('a') }),
      (err: unknown) => err instanceof TurnupError && err.code === 'DUPLICATE_RSVP' && err.statusCode === 409,
    );

    // Capacity reached -> waitlist
    const bob = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('b') });
    assert.equal(bob.status, 'waitlisted');
    assert.equal(bob.waitlistPosition, 1);
    assert.equal(bob.paymentHash, null);
    assert.equal(bob.requiredStakeShannons, '2000');

    const cara = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('c') });
    assert.equal(cara.status, 'waitlisted');
    assert.equal(cara.waitlistPosition, 2);

    // Early cancel Alice -> cancels Hold Invoice at $0, promotes Bob
    const cancelResult = await ctx.service.cancelRsvpEarly(alice.id);
    assert.equal(cancelResult.rsvp.status, 'cancelled_early');
    assert.equal(cancelResult.rsvp.invoiceStatus, 'Cancelled');
    assert.deepEqual(ctx.fiber.cancelCalls, [alice.paymentHash]);
    assert.equal(ctx.fiber.invoices.get(alice.paymentHash!)?.status, 'Cancelled');

    // Bob promoted with a fresh Hold Invoice, Cara renumbered to position 1
    assert.ok(cancelResult.promoted);
    assert.equal(cancelResult.promoted.attendeeId, 'bob');
    assert.equal(cancelResult.promoted.status, 'pending_hold');
    assert.equal(cancelResult.promoted.waitlistPosition, null);
    assert.equal(cancelResult.promoted.requiredStakeShannons, '2000');
    assert.ok(cancelResult.promoted.paymentHash);
    assert.notEqual(cancelResult.promoted.paymentHash, null);
    assert.equal(cancelResult.promoted.invoiceStatus, 'Open');
    assert.equal(ctx.fiber.holdInvoiceCount, 2);

    const details = ctx.service.getEventDetails(event.id);
    const caraAfter = details.rsvps.find((r) => r.attendeeId === 'cara');
    assert.equal(caraAfter?.status, 'waitlisted');
    assert.equal(caraAfter?.waitlistPosition, 1);
    assert.equal(details.stats.occupiedSeats, 1);
    assert.equal(details.stats.waitlistedCount, 1);

    // Early cancel Bob -> promotes Cara, Bob's promoted hold invoice cancelled
    const secondCancel = await ctx.service.cancelRsvpEarly(cancelResult.promoted.id);
    assert.equal(secondCancel.rsvp.status, 'cancelled_early');
    assert.ok(secondCancel.promoted);
    assert.equal(secondCancel.promoted.attendeeId, 'cara');
    assert.equal(secondCancel.promoted.status, 'pending_hold');
    assert.equal(secondCancel.promoted.waitlistPosition, null);
    assert.equal(ctx.fiber.holdInvoiceCount, 3);

    // Early cancel deadline enforcement
    const closedEvent = await createBasicEvent(ctx, { capacity: 5, stakeShannons: '1000' });
    const dan = await ctx.service.rsvpForEvent({
      eventId: closedEvent.id,
      ...attendee('d'),
      autoPayFromNodeId: 'node_a1',
    });
    ctx.clock.now = closedEvent.earlyCancelDeadlineAt + 1;
    await assert.rejects(
      () => ctx.service.cancelRsvpEarly(dan.id),
      (err: unknown) =>
        err instanceof TurnupError &&
        err.statusCode === 400 &&
        err.message.includes('Early cancel deadline has passed'),
    );
    const forced = await ctx.service.cancelRsvpEarly(dan.id, { force: true });
    assert.equal(forced.rsvp.status, 'cancelled_early');

    // Reputation early cancel count updated
    const bobRep = ctx.service.getReputation('bob');
    assert.equal(bobRep.earlyCancelCount, 1);
    const aliceRep = ctx.service.getReputation('alice');
    assert.equal(aliceRep.earlyCancelCount, 1);

    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('rsvp_waitlisted'));
    assert.ok(kinds.includes('rsvp_waitlist_promoted'));
    assert.ok(kinds.includes('hold_cancelled_zero_fee'));
    assert.ok(kinds.includes('rsvp_cancelled_early'));
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 3. Anti-screenshot Rotating QR Check-In
// ============================================================================

test('rotating QR rejects expired/wrong-event/tampered tokens and cancels Hold at $0 on valid check-in', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1500' });
    const otherEvent = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1500' });

    const alice = await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      autoPayFromNodeId: 'node_a1',
    });
    assert.equal(alice.status, 'held');

    const qr = ctx.service.getLiveDoorQr(event.id, ctx.clock.now);
    assert.equal(qr.eventId, event.id);

    // Expired token (3 windows ahead, outside ±1 grace)
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          qrToken: qr.encoded,
          nowMs: ctx.clock.now + 30_000,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'INVALID_QR_TOKEN',
    );

    // Wrong event token (valid HMAC for another event)
    const wrongEventQr = generateRotatingQr(otherEvent.id, otherEvent.qrSecret, ctx.clock.now);
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          qrToken: wrongEventQr.encoded,
          nowMs: ctx.clock.now,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'INVALID_QR_TOKEN',
    );

    // Wrong secret token
    const forgedQr = generateRotatingQr(event.id, 'attacker-secret', ctx.clock.now);
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          qrToken: forgedQr.token,
          nowMs: ctx.clock.now,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'INVALID_QR_TOKEN',
    );

    // Tampered token
    const tampered = qr.token.slice(0, -1) + (qr.token.endsWith('0') ? '1' : '0');
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          qrToken: tampered,
          nowMs: ctx.clock.now,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'INVALID_QR_TOKEN',
    );

    // Valid token within grace (+10s) succeeds and cancels Hold Invoice at $0
    const result = await ctx.service.checkInAttendee({
      eventId: event.id,
      attendeeId: 'alice',
      qrToken: qr.encoded,
      nowMs: ctx.clock.now + 10_000,
    });
    assert.equal(result.rsvp.status, 'checked_in');
    assert.ok(result.rsvp.checkedInAt);
    assert.ok(result.rsvp.checkinReceiptSig);
    assert.equal(result.rsvp.checkinReceiptSig, result.receiptSig);
    assert.equal(result.rsvp.invoiceStatus, 'Cancelled');
    assert.equal(ctx.fiber.invoices.get(alice.paymentHash!)?.status, 'Cancelled');
    assert.deepEqual(ctx.fiber.cancelCalls, [alice.paymentHash]);
    assert.equal(ctx.fiber.settleCalls.length, 0);

    // Event auto-opened check-in state
    const details = ctx.service.getEventDetails(event.id);
    assert.equal(details.event.status, 'checkin_open');

    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('hold_cancelled_zero_fee'));
    assert.ok(kinds.includes('checkin_verified'));
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 4. Settlement in all 3 split modes + preimage privacy + Merkle root
// ============================================================================

test('attendee_pool settlement conserves Shannons, reveals preimage after settle, commits deterministic Merkle root', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, {
      capacity: 3,
      stakeShannons: '1001',
      splitMode: 'attendee_pool',
    });

    const alice = await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      autoPayFromNodeId: 'node_a1',
    });
    const bob = await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('b'),
      autoPayFromNodeId: 'node_a1',
    });
    const cara = await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('c'),
      autoPayFromNodeId: 'node_a1',
    });

    await checkInViaDoor(ctx, event.id, 'alice');
    await checkInViaDoor(ctx, event.id, 'bob');

    const caraPreimage = ctx.db.getRsvp(cara.id)?.paymentPreimage;
    assert.ok(caraPreimage);

    // Preimage hidden before settlement
    const before = ctx.service.getEventDetails(event.id);
    const caraBefore = before.rsvps.find((r) => r.attendeeId === 'cara');
    assert.equal(caraBefore?.status, 'held');
    assert.equal(caraBefore?.revealedPreimage, null);
    assert.equal('paymentPreimage' in (caraBefore ?? {}), false);

    const settled = await ctx.service.closeAndSettleEvent(event.id);
    const ges = settled.event;
    assert.equal(ges.status, 'settled');
    assert.ok(ges.settledAt);
    assert.equal(ges.totalForfeitedShannons, '1001');
    assert.equal(ges.totalDistributedShannons, '1001');
    assert.equal(ges.protocolFeeShannons, '0');

    // No-show hold settled with preimage
    assert.equal(ctx.fiber.settleCalls.length, 1);
    assert.equal(ctx.fiber.settleCalls[0]?.paymentHash, cara.paymentHash);
    assert.equal(ctx.fiber.settleCalls[0]?.paymentPreimage, caraPreimage);

    // Preimage revealed after settle and verifies against hash
    const caraAfter = settled.rsvps.find((r) => r.attendeeId === 'cara');
    assert.equal(caraAfter?.status, 'no_show_settled');
    assert.equal(caraAfter?.revealedPreimage, caraPreimage);
    assert.equal(verifyPreimage(caraAfter!.revealedPreimage!, cara.paymentHash!), true);

    // BigInt split: 1001 / 2 -> 501 first, 500 second
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    const bobRsvp = settled.rsvps.find((r) => r.attendeeId === 'bob');
    assert.equal(aliceRsvp?.status, 'checked_in');
    assert.equal(bobRsvp?.status, 'checked_in');
    assert.equal(aliceRsvp?.payoutReceivedShannons, '501');
    assert.equal(bobRsvp?.payoutReceivedShannons, '500');
    assert.equal(caraAfter?.payoutReceivedShannons, '0');

    const payoutSum = settled.payouts.reduce((s, p) => s + BigInt(p.amountShannons), 0n);
    assert.equal(payoutSum, 1001n);
    assert.equal(settled.payouts.length, 2);
    assert.ok(settled.payouts.every((p) => p.status === 'success' && p.reason === 'attendee_reward'));
    assert.equal(ctx.fiber.payoutsSent.length, 2);

    // Deterministic Merkle root
    const expectedRoot = computeAttendanceMerkleRoot(
      settled.rsvps.map((r) => ({
        attendeeId: r.attendeeId,
        attendeePubkey: r.attendeePubkey,
        status: r.status,
        paymentHash: r.paymentHash,
      })),
    );
    assert.equal(ges.attendanceMerkleRoot, expectedRoot);
    assert.equal(ctx.ckb.finalizeCalls.length, 1);
    assert.equal(ctx.ckb.finalizeCalls[0]?.attendanceMerkleRoot, expectedRoot);
    assert.equal(ctx.ckb.finalizeCalls[0]?.previousTxHash, ges.ckbCreateTxHash);
    assert.equal(ctx.ckb.finalizeCalls[0]?.checkedInCount, 2);
    assert.equal(ctx.ckb.finalizeCalls[0]?.noShowCount, 1);
    assert.ok(ges.ckbSettleTxHash);

    // Reputation updated + CKB reputation cells
    const aliceRep = ctx.service.getReputation('alice');
    const bobRep = ctx.service.getReputation('bob');
    const caraRep = ctx.service.getReputation('cara');
    assert.equal(aliceRep.attendedCount, 1);
    assert.equal(aliceRep.totalEarnedShannons, '501');
    assert.equal(bobRep.attendedCount, 1);
    assert.equal(bobRep.totalEarnedShannons, '500');
    assert.equal(caraRep.noShowCount, 1);
    assert.equal(caraRep.totalForfeitedShannons, '1001');
    assert.equal(caraRep.reliabilityScore, 0);
    assert.equal(caraRep.tier, 'standard');
    assert.equal(ctx.ckb.reputationCalls.length, 3);
    assert.ok(aliceRep.ckbReputationTxHash);
    assert.ok(caraRep.ckbReputationTxHash);

    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('noshow_hold_settled'));
    assert.ok(kinds.includes('payout_sent'));
    assert.ok(kinds.includes('ckb_reputation_updated'));
    assert.ok(kinds.includes('ckb_proof_committed'));
    assert.ok(kinds.includes('event_settled'));

    // Settling again rejected
    await assert.rejects(
      () => ctx.service.closeAndSettleEvent(event.id),
      (err: unknown) => err instanceof TurnupError && err.code === 'EVENT_ALREADY_SETTLED',
    );
  } finally {
    ctx.db.close();
  }
});

test('attendee_pool falls back to 95% host / 5% protocol fee when nobody checks in', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1001',
      splitMode: 'attendee_pool',
    });
    await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      autoPayFromNodeId: 'node_a1',
    });
    const settled = await ctx.service.closeAndSettleEvent(event.id);
    // protocol = floor(1001*500/10000) = 50, host = 951
    assert.equal(settled.event.protocolFeeShannons, '50');
    assert.equal(settled.event.totalDistributedShannons, '1001');
    const hostPayout = settled.payouts.find((p) => p.reason === 'venue_recovery');
    const feePayout = settled.payouts.find((p) => p.reason === 'protocol_fee');
    assert.equal(hostPayout?.amountShannons, '951');
    assert.equal(hostPayout?.recipientPubkey, HOST_PUBKEY);
    assert.equal(feePayout?.amountShannons, '50');
    assert.equal(feePayout?.recipientPubkey, HUB_PUBKEY);
    // Hub must NOT send a Fiber self-payment for protocol fee (only host payout sent over Fiber)
    assert.equal(ctx.fiber.payoutsSent.length, 1);
    assert.equal(ctx.fiber.payoutsSent[0]?.targetPubkey, HOST_PUBKEY);
  } finally {
    ctx.db.close();
  }
});

test('venue_recovery settlement sends 95% to host and 5% protocol fee', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1001',
      splitMode: 'venue_recovery',
    });
    await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      autoPayFromNodeId: 'node_a1',
    });
    await checkInViaDoor(ctx, event.id, 'alice');
    await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('b'),
      autoPayFromNodeId: 'node_a1',
    });
    // Bob no-shows
    const settled = await ctx.service.closeAndSettleEvent(event.id);
    assert.equal(settled.event.totalForfeitedShannons, '1001');
    assert.equal(settled.event.protocolFeeShannons, '50');
    assert.equal(settled.event.totalDistributedShannons, '1001');
    const hostPayout = settled.payouts.find((p) => p.reason === 'venue_recovery');
    const feePayout = settled.payouts.find((p) => p.reason === 'protocol_fee');
    assert.equal(hostPayout?.amountShannons, '951');
    assert.equal(hostPayout?.recipientPubkey, HOST_PUBKEY);
    assert.equal(feePayout?.amountShannons, '50');
    assert.equal(feePayout?.recipientPubkey, HUB_PUBKEY);
    // Hub must NOT send a Fiber self-payment for protocol fee (only host payout sent over Fiber)
    assert.equal(ctx.fiber.payoutsSent.length, 1);
    assert.equal(ctx.fiber.payoutsSent[0]?.targetPubkey, HOST_PUBKEY);
    // Checked-in Alice gets nothing in venue_recovery mode (no forfeited attendee split)
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    assert.equal(aliceRsvp?.payoutReceivedShannons, '0');
    const total = settled.payouts.reduce((s, p) => s + BigInt(p.amountShannons), 0n);
    assert.equal(total, 1001n);
  } finally {
    ctx.db.close();
  }
});

test('sponsor_boosted settlement splits sponsor pool + forfeited stakes across checked-in attendees', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, {
      capacity: 3,
      stakeShannons: '1001',
      sponsorPoolShannons: '500',
      splitMode: 'sponsor_boosted',
    });
    await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      autoPayFromNodeId: 'node_a1',
    });
    await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('b'),
      autoPayFromNodeId: 'node_a1',
    });
    await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('c'),
      autoPayFromNodeId: 'node_a1',
    });
    await checkInViaDoor(ctx, event.id, 'alice');
    await checkInViaDoor(ctx, event.id, 'bob');
    // Cara no-shows

    const settled = await ctx.service.closeAndSettleEvent(event.id);
    assert.equal(settled.event.totalForfeitedShannons, '1001');
    // (500 + 1001) = 1501 -> 751 first, 750 second
    assert.equal(settled.event.totalDistributedShannons, '1501');
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    const bobRsvp = settled.rsvps.find((r) => r.attendeeId === 'bob');
    assert.equal(aliceRsvp?.payoutReceivedShannons, '751');
    assert.equal(bobRsvp?.payoutReceivedShannons, '750');
    const total = settled.payouts.reduce((s, p) => s + BigInt(p.amountShannons), 0n);
    assert.equal(total, 1501n);
    assert.equal(settled.payouts.length, 2);
    // Sponsor share included in attendee rewards
    const sponsorOnlyEvent = await createBasicEvent(ctx, {
      capacity: 1,
      stakeShannons: '1001',
      sponsorPoolShannons: '300',
      splitMode: 'sponsor_boosted',
    });
    await ctx.service.rsvpForEvent({
      eventId: sponsorOnlyEvent.id,
      ...attendee('d'),
      autoPayFromNodeId: 'node_a1',
    });
    await checkInViaDoor(ctx, sponsorOnlyEvent.id, 'dan');
    const sponsorSettled = await ctx.service.closeAndSettleEvent(sponsorOnlyEvent.id);
    assert.equal(sponsorSettled.payouts.length, 1);
    assert.equal(sponsorSettled.payouts[0]?.reason, 'sponsor_bonus');
    assert.equal(sponsorSettled.payouts[0]?.amountShannons, '300');
    assert.equal(sponsorSettled.event.totalDistributedShannons, '300');
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 5. Reputation tier progression: VIP 0x and Flaker 2x
// ============================================================================

test('reputation reaches VIP (0x deposit, no Hold Invoice) after 5 verified check-ins', async () => {
  const ctx = createContext();
  try {
    for (let i = 0; i < 5; i++) {
      const event = await createBasicEvent(ctx, {
        capacity: 2,
        stakeShannons: '1000',
        title: `Event ${i + 1}`,
      });
      const rsvp = await ctx.service.rsvpForEvent({
        eventId: event.id,
        ...attendee('a'),
        autoPayFromNodeId: 'node_a1',
      });
      assert.equal(rsvp.status, 'held');
      await checkInViaDoor(ctx, event.id, 'alice');
      await ctx.service.closeAndSettleEvent(event.id);
    }

    const rep = ctx.service.getReputation('alice');
    assert.equal(rep.attendedCount, 5);
    assert.equal(rep.noShowCount, 0);
    assert.equal(rep.reliabilityScore, 100);
    assert.equal(rep.tier, 'vip');
    assert.equal(rep.stakeMultiplier, 0);

    const holdCountBefore = ctx.fiber.holdInvoiceCount;
    const vipEvent = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      title: 'VIP Night',
    });
    const vipRsvp = await ctx.service.rsvpForEvent({
      eventId: vipEvent.id,
      ...attendee('a'),
    });
    assert.equal(vipRsvp.status, 'vip_confirmed');
    assert.equal(vipRsvp.reputationTier, 'vip');
    assert.equal(vipRsvp.stakeMultiplier, 0);
    assert.equal(vipRsvp.requiredStakeShannons, '0');
    assert.equal(vipRsvp.paymentHash, null);
    assert.equal(vipRsvp.invoiceAddress, null);
    assert.equal(ctx.fiber.holdInvoiceCount, holdCountBefore);

    const cancelCallsBeforeVipCheckin = ctx.fiber.cancelCalls.length;
    const checkin = await checkInViaDoor(ctx, vipEvent.id, 'alice');
    assert.equal(checkin.rsvp.status, 'checked_in');
    // No Hold Invoice to cancel for VIP
    assert.equal(ctx.fiber.cancelCalls.length, cancelCallsBeforeVipCheckin);

    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('rsvp_vip_confirmed'));
  } finally {
    ctx.db.close();
  }
});

test('reputation becomes Flaker (2x deposit) after repeated no-shows', async () => {
  const ctx = createContext();
  try {
    // First no-show: still standard (total < 2)
    const event1 = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'E1' });
    await ctx.service.rsvpForEvent({
      eventId: event1.id,
      ...attendee('b'),
      autoPayFromNodeId: 'node_a1',
    });
    await ctx.service.closeAndSettleEvent(event1.id);
    let rep = ctx.service.getReputation('bob');
    assert.equal(rep.noShowCount, 1);
    assert.equal(rep.tier, 'standard');
    assert.equal(rep.stakeMultiplier, 1);

    // Second no-show: flaker 2x
    const event2 = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'E2' });
    await ctx.service.rsvpForEvent({
      eventId: event2.id,
      ...attendee('b'),
      autoPayFromNodeId: 'node_a1',
    });
    await ctx.service.closeAndSettleEvent(event2.id);
    rep = ctx.service.getReputation('bob');
    assert.equal(rep.noShowCount, 2);
    assert.equal(rep.attendedCount, 0);
    assert.equal(rep.reliabilityScore, 0);
    assert.equal(rep.tier, 'flaker');
    assert.equal(rep.stakeMultiplier, 2);
    assert.equal(rep.totalForfeitedShannons, '2000');

    // Third event: required stake is 2x
    const event3 = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'E3' });
    const flakerRsvp = await ctx.service.rsvpForEvent({
      eventId: event3.id,
      ...attendee('b'),
    });
    assert.equal(flakerRsvp.status, 'pending_hold');
    assert.equal(flakerRsvp.reputationTier, 'flaker');
    assert.equal(flakerRsvp.stakeMultiplier, 2);
    assert.equal(flakerRsvp.requiredStakeShannons, '2000');
    assert.ok(flakerRsvp.paymentHash);
    assert.equal(
      ctx.fiber.invoices.get(flakerRsvp.paymentHash!)?.amountShannons,
      '2000',
    );
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 6. External payment sync
// ============================================================================

test('syncExternalHoldPayment transitions pending_hold to held once invoice is Received', async () => {
  const ctx = createContext();
  try {
    const event = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000' });
    const rsvp = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('a') });
    assert.equal(rsvp.status, 'pending_hold');
    const syncedBefore = await ctx.service.syncExternalHoldPayment(rsvp.id);
    assert.equal(syncedBefore.status, 'pending_hold');

    // Simulate external wallet paying the invoice
    const invoice = ctx.fiber.invoices.get(rsvp.paymentHash!);
    assert.ok(invoice);
    invoice.status = 'Received';

    const synced = await ctx.service.syncExternalHoldPayment(rsvp.id);
    assert.equal(synced.status, 'held');
    assert.equal(synced.invoiceStatus, 'Received');
    assert.ok(synced.holdLockedAt);
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 7. Real HTTP server + SSE telemetry
// ============================================================================

test('HTTP server exposes REST endpoints, CORS, errors, and live SSE telemetry', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service, {
    sseKeepAliveMs: 500,
    sseBacklogLimit: 10,
  });
  let abortSse: AbortController | null = null;

  try {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    // OPTIONS preflight CORS
    const preflight = await fetch(`${base}/api/health`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);

    // Health
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; fiberMode: string; ckbMode: string };
    assert.equal(health.ok, true);
    assert.equal(health.fiberMode, 'simulated');
    assert.equal(health.ckbMode, 'offline');

    // Create event
    const createRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'HTTP Test Night',
        description: 'Served via REST',
        venue: 'Test Venue',
        hostId: 'host',
        hostName: 'Venue Host',
        hostPubkey: HOST_PUBKEY,
        capacity: 2,
        stakeShannons: '2000',
        splitMode: 'attendee_pool',
      }),
    });
    assert.equal(createRes.status, 201);
    const createBody = (await createRes.json()) as { event: { id: string; ckbCreateTxHash: string } };
    const eventId = createBody.event.id;
    assert.ok(createBody.event.ckbCreateTxHash);

    // List + detail
    const listRes = await fetch(`${base}/api/events`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { events: Array<{ id: string }> };
    assert.equal(listBody.events.length, 1);

    // 404 mapping
    const missingRes = await fetch(`${base}/api/events/does-not-exist`);
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as { code: string };
    assert.equal(missingBody.code, 'EVENT_NOT_FOUND');

    // Malformed JSON -> 400
    const badRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badRes.status, 400);

    // Open SSE stream and read backlog
    abortSse = new AbortController();
    const sseRes = await fetch(`${base}/api/telemetry/stream`, {
      headers: { Accept: 'text/event-stream' },
      signal: abortSse.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    let streamBuffer = '';
    const readUntil = async (needle: string, timeoutMs = 4000): Promise<void> => {
      if (streamBuffer.includes(needle)) return;
      const deadline = Date.now() + timeoutMs;
      while (!streamBuffer.includes(needle)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for SSE payload "${needle}". Got: ${streamBuffer.slice(-500)}`);
        }
        let timeoutHandle: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error(`SSE read timeout for "${needle}"`)),
            remaining,
          );
        });
        const result = await Promise.race([reader.read(), timeoutPromise]).finally(() => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        });
        if (result.done) break;
        if (result.value) streamBuffer += decoder.decode(result.value, { stream: true });
      }
      if (!streamBuffer.includes(needle)) {
        throw new Error(`SSE stream ended before "${needle}"`);
      }
    };

    await readUntil('ckb_event_anchored');
    assert.ok(streamBuffer.includes('event: telemetry'));

    // RSVP via REST with one-click autoPay
    const rsvpRes = await fetch(`${base}/api/events/${eventId}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...attendee('a'),
        autoPayFromNodeId: 'node_a1',
      }),
    });
    assert.equal(rsvpRes.status, 201);
    const rsvpBody = (await rsvpRes.json()) as {
      rsvp: { id: string; status: string; paymentPreimage?: unknown };
    };
    assert.equal(rsvpBody.rsvp.status, 'held');
    assert.equal(rsvpBody.rsvp.paymentPreimage, undefined);

    // Live SSE event arrives
    await readUntil('rsvp_hold_locked');

    // Fetch live rotating QR
    const qrRes = await fetch(`${base}/api/events/${eventId}/qr`);
    assert.equal(qrRes.status, 200);
    const qrBody = (await qrRes.json()) as { qr: { encoded: string; token: string } };
    assert.ok(qrBody.qr.encoded);

    // Check-in via REST
    const checkinRes = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendeeId: 'alice', qrToken: qrBody.qr.encoded }),
    });
    assert.equal(checkinRes.status, 200);
    const checkinBody = (await checkinRes.json()) as { rsvp: { status: string; checkinReceiptSig: string } };
    assert.equal(checkinBody.rsvp.status, 'checked_in');
    assert.ok(checkinBody.rsvp.checkinReceiptSig);
    await readUntil('checkin_verified');

    // Settle via REST
    const settleRes = await fetch(`${base}/api/events/${eventId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(settleRes.status, 200);
    const settleBody = (await settleRes.json()) as {
      event: { status: string; attendanceMerkleRoot: string };
      rsvps: Array<{ attendeeId: string; revealedPreimage: string | null }>;
    };
    assert.equal(settleBody.event.status, 'settled');
    assert.ok(settleBody.event.attendanceMerkleRoot);
    assert.equal(settleBody.rsvps[0]?.revealedPreimage, null);
    await readUntil('event_settled');

    // Reputation endpoints
    const repRes = await fetch(`${base}/api/reputation/alice`);
    assert.equal(repRes.status, 200);
    const repBody = (await repRes.json()) as { reputation: { attendedCount: number } };
    assert.equal(repBody.reputation.attendedCount, 1);

    const repListRes = await fetch(`${base}/api/reputation`);
    assert.equal(repListRes.status, 200);
    const repListBody = (await repListRes.json()) as { reputation: unknown[] };
    assert.equal(repListBody.reputation.length, 1);

    // Inspector endpoint
    const inspectorRes = await fetch(`${base}/api/inspector`);
    assert.equal(inspectorRes.status, 200);
    const inspectorBody = (await inspectorRes.json()) as {
      fiberMode: string;
      participants: unknown[];
      cluster: unknown[];
      ckb: { mode: string };
    };
    assert.equal(inspectorBody.fiberMode, 'simulated');
    assert.equal(inspectorBody.participants.length, 5);
    assert.equal(inspectorBody.ckb.mode, 'offline');

    // Cancel/sync endpoints sanity: cancel unknown -> 404
    const cancelMissing = await fetch(`${base}/api/rsvps/missing/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(cancelMissing.status, 404);

    abortSse.abort();
    abortSse = null;
  } finally {
    abortSse?.abort();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    ctx.db.close();
  }
});

test('HTTP cancel and sync endpoints work end-to-end', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service);
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const createRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Cancel Test',
        venue: 'Hall',
        hostPubkey: HOST_PUBKEY,
        capacity: 1,
        stakeShannons: '1000',
        splitMode: 'venue_recovery',
      }),
    });
    const { event } = (await createRes.json()) as { event: { id: string } };

    const rsvpRes = await fetch(`${base}/api/events/${event.id}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(attendee('a')),
    });
    const { rsvp } = (await rsvpRes.json()) as { rsvp: { id: string; status: string } };
    assert.equal(rsvp.status, 'pending_hold');

    // Sync before payment keeps pending_hold
    const syncRes = await fetch(`${base}/api/rsvps/${rsvp.id}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(syncRes.status, 200);
    const syncBody = (await syncRes.json()) as { rsvp: { status: string } };
    assert.equal(syncBody.rsvp.status, 'pending_hold');

    // Cancel early at $0
    const cancelRes = await fetch(`${base}/api/rsvps/${rsvp.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as {
      rsvp: { status: string };
      promoted: unknown;
    };
    assert.equal(cancelBody.rsvp.status, 'cancelled_early');
    assert.equal(cancelBody.promoted, null);
    assert.equal(ctx.fiber.cancelCalls.length, 1);

    // Payload too large -> 413
    const bigRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ junk: 'x'.repeat(2 * 1024 * 1024) }),
    });
    assert.equal(bigRes.status, 413);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    ctx.db.close();
  }
});
