import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  CHECKIN_EARLY_GRACE_MS,
  DEFAULT_HOLD_PAYMENT_WINDOW_MS,
  MAX_HOLD_TLC_DELTA_MS,
  MIN_HOLD_TLC_DELTA_MS,
  computeAttendanceMerkleRoot,
  generateHoldSecret,
  generateRotatingQr,
  sha256Utf8,
  verifyAttendanceMerkleProof,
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
  StandardInvoiceResult,
} from '@turnup/shared';
import {
  TurnupDatabase,
  TurnupError,
  TurnupService,
  createTurnupHttpServer,
  createTurnupRuntime,
} from '../src/index.js';

const HOST_PUBKEY = `0x02${'11'.repeat(32)}` as Hex;
const HUB_PUBKEY = `0x02${'22'.repeat(32)}` as Hex;
const A_PUBKEY = `0x02${'aa'.repeat(32)}` as Hex;
const B_PUBKEY = `0x02${'bb'.repeat(32)}` as Hex;
const C_PUBKEY = `0x02${'cc'.repeat(32)}` as Hex;
const D_PUBKEY = `0x02${'dd'.repeat(32)}` as Hex;
const M_PUBKEY = `0x03${'ee'.repeat(32)}` as Hex;

function makePubkey(index: number): Hex {
  return `0x02${index.toString(16).padStart(2, '0').repeat(32)}` as Hex;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface TestInvoice {
  paymentHash: Hex;
  paymentPreimage: Hex;
  amountShannons: string;
  invoiceAddress: string;
  status: FiberInvoiceStatus;
  description?: string;
  expirySeconds?: number;
  finalExpiryDeltaMs?: number;
}

interface TestStandardInvoice {
  paymentHash: Hex;
  invoiceAddress: string;
  amountShannons: string;
  status: FiberInvoiceStatus;
}

class TestFiberEngine implements FiberEngine {
  readonly mode = 'simulated' as const;
  readonly currency: FiberCurrency = 'Fibt';
  readonly invoices = new Map<Hex, TestInvoice>();
  readonly standardInvoices = new Map<Hex, TestStandardInvoice>();
  readonly payments = new Map<Hex, FiberPaymentResult>();
  readonly cancelCalls: Hex[] = [];
  readonly settleCalls: Array<{ paymentHash: Hex; paymentPreimage: Hex }> = [];
  readonly payoutsSent: Array<{
    targetPubkey: Hex;
    amountShannons: string;
    customRecords?: Record<string, string>;
  }> = [];
  holdInvoiceCount = 0;
  standardInvoiceCount = 0;
  lastFinalExpiryDeltaMs: number | null = null;
  createHoldDelayMs = 0;
  failNextHoldInvoiceCount = 0;
  payoutFailurePubkeys = new Set<Hex>();
  deliverThenThrowPubkeys = new Set<Hex>();
  throwBeforeDispatchPubkeys = new Set<Hex>();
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
    } as DemoParticipant,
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
    {
      id: 'node_d1',
      name: 'Dan',
      role: 'attendee',
      pubkey: D_PUBKEY,
      ckbAddress: 'ckt1dan',
    },
    {
      id: 'node_m1',
      name: 'Mallory',
      role: 'attendee',
      pubkey: M_PUBKEY,
      ckbAddress: 'ckt1mallory',
    },
  ];

  async createHoldInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
    finalExpiryDeltaMs?: number;
  }): Promise<HoldInvoiceResult> {
    if (this.createHoldDelayMs > 0) await sleep(this.createHoldDelayMs);
    if (this.failNextHoldInvoiceCount > 0) {
      this.failNextHoldInvoiceCount--;
      throw new Error('simulated hold invoice creation failure');
    }
    this.holdInvoiceCount++;
    this.lastFinalExpiryDeltaMs = params.finalExpiryDeltaMs ?? null;
    const { paymentHash, paymentPreimage } = generateHoldSecret();
    const invoiceAddress = `fiber-hold-${++this.invoiceCounter}`;
    const status: FiberInvoiceStatus = 'Open';
    this.invoices.set(paymentHash, {
      paymentHash,
      paymentPreimage,
      amountShannons: params.amountShannons,
      invoiceAddress,
      status,
      description: params.description,
      expirySeconds: params.expirySeconds,
      finalExpiryDeltaMs: params.finalExpiryDeltaMs,
    });
    return {
      paymentHash,
      paymentPreimage,
      invoiceAddress,
      amountShannons: params.amountShannons,
      status,
      expiresAt: Date.now() + (params.expirySeconds ?? 3600) * 1000,
    };
  }

  async createStandardInvoice(params: {
    amountShannons: string;
    description: string;
    expirySeconds?: number;
  }): Promise<StandardInvoiceResult> {
    this.standardInvoiceCount++;
    const paymentHash = `0x${'a'.repeat(63)}${this.standardInvoiceCount.toString(16).slice(-1)}` as Hex;
    const invoiceAddress = `fiber-std-${this.standardInvoiceCount}`;
    const status: FiberInvoiceStatus = 'Open';
    this.standardInvoices.set(paymentHash, {
      paymentHash,
      invoiceAddress,
      amountShannons: params.amountShannons,
      status,
    });
    return {
      paymentHash,
      invoiceAddress,
      amountShannons: params.amountShannons,
      status,
      expiresAt: Date.now() + (params.expirySeconds ?? 3600) * 1000,
    };
  }

  async payStandardInvoiceFromNode(params: {
    payerNodeId: string;
    invoiceAddress: string;
    paymentHash: Hex;
  }): Promise<{ status: FiberInvoiceStatus; paymentStatus: 'Success' | 'Failed' }> {
    const invoice = this.standardInvoices.get(params.paymentHash);
    if (!invoice) throw new Error(`Unknown standard invoice ${params.paymentHash}`);
    invoice.status = 'Paid';
    return { status: 'Paid', paymentStatus: 'Success' };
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
    if (invoice) return invoice.status;
    const standard = this.standardInvoices.get(paymentHash);
    if (standard) return standard.status;
    throw new Error(`Unknown invoice ${paymentHash}`);
  }

  async getPaymentStatus(paymentHash: Hex): Promise<FiberPaymentResult | null> {
    return this.payments.get(paymentHash) ?? null;
  }

  async cancelHoldInvoice(paymentHash: Hex): Promise<{ status: FiberInvoiceStatus; latencyMs: number }> {
    const invoice = this.invoices.get(paymentHash);
    if (!invoice) throw new Error(`Unknown invoice ${paymentHash}`);
    if (invoice.status === 'Cancelled') {
      throw new Error('InvoiceAlreadyCancelled');
    }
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
    onDispatched?: (paymentHash: Hex) => void;
  }): Promise<FiberPaymentResult> {
    this.payoutsSent.push({ ...params });
    if (this.throwBeforeDispatchPubkeys.has(params.targetPubkey)) {
      this.throwBeforeDispatchPubkeys.delete(params.targetPubkey);
      throw new Error('Transport dropped before dispatch confirmation');
    }
    this.payoutCounter++;
    const hash = `0x${this.payoutCounter.toString(16).padStart(64, 'f')}` as Hex;
    params.onDispatched?.(hash);
    if (this.payoutFailurePubkeys.has(params.targetPubkey)) {
      this.payoutFailurePubkeys.delete(params.targetPubkey);
      const failed: FiberPaymentResult = {
        paymentHash: hash,
        paymentPreimage: null,
        status: 'Failed',
        feeShannons: '0',
        latencyMs: 12,
        failedError: 'No route to target peer',
      };
      this.payments.set(hash, failed);
      return failed;
    }
    const result: FiberPaymentResult = {
      paymentHash: hash,
      paymentPreimage: null,
      status: 'Success',
      feeShannons: '0',
      latencyMs: 21 + this.payoutCounter,
    };
    this.payments.set(hash, result);
    if (this.deliverThenThrowPubkeys.has(params.targetPubkey)) {
      this.deliverThenThrowPubkeys.delete(params.targetPubkey);
      throw new Error('Poll RPC error after payment already succeeded');
    }
    return result;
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
  failNextAnchorCount = 0;
  failNextFinalizeCount = 0;
  failNextReputationCount = 0;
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
    if (this.failNextAnchorCount > 0) {
      this.failNextAnchorCount--;
      throw new Error('simulated CKB anchor outage');
    }
    const receipt = this.receipt();
    this.anchorReceipts.push(receipt);
    return receipt;
  }

  async finalizeEventProof(params: CkbFinalizeEventParams): Promise<CkbTxReceipt> {
    this.finalizeCalls.push({ ...params });
    if (this.failNextFinalizeCount > 0) {
      this.failNextFinalizeCount--;
      throw new Error('simulated CKB finalize outage');
    }
    return this.receipt();
  }

  async updateReputation(params: CkbUpdateReputationParams): Promise<CkbTxReceipt> {
    this.reputationCalls.push({ ...params });
    if (this.failNextReputationCount > 0) {
      this.failNextReputationCount--;
      throw new Error('simulated CKB reputation outage');
    }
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
    startsAt: number;
    checkinCutoffAt: number;
    earlyCancelDeadlineAt: number;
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
    startsAt: overrides.startsAt,
    checkinCutoffAt: overrides.checkinCutoffAt,
    earlyCancelDeadlineAt: overrides.earlyCancelDeadlineAt,
  });
}

function attendee(index: 'a' | 'b' | 'c' | 'd' | 'm') {
  const map = {
    a: { attendeeId: 'alice', attendeeName: 'Alice', attendeePubkey: A_PUBKEY, attendeeCkbAddress: 'ckt1alice' },
    b: { attendeeId: 'bob', attendeeName: 'Bob', attendeePubkey: B_PUBKEY, attendeeCkbAddress: 'ckt1bob' },
    c: { attendeeId: 'cara', attendeeName: 'Cara', attendeePubkey: C_PUBKEY, attendeeCkbAddress: 'ckt1cara' },
    d: { attendeeId: 'dan', attendeeName: 'Dan', attendeePubkey: D_PUBKEY, attendeeCkbAddress: 'ckt1dan' },
    m: { attendeeId: 'mallory', attendeeName: 'Mallory', attendeePubkey: M_PUBKEY, attendeeCkbAddress: 'ckt1mallory' },
  } as const;
  return map[index];
}

async function rsvpAuto(
  ctx: TestContext,
  eventId: string,
  index: 'a' | 'b' | 'c' | 'd' | 'm',
) {
  const nodeMap = {
    a: 'node_a1',
    b: 'node_b1',
    c: 'node_c1',
    d: 'node_d1',
    m: 'node_m1',
  } as const;
  return ctx.service.rsvpForEvent({
    eventId,
    ...attendee(index),
    demoAdminVerified: true,
    autoPayFromNodeId: nodeMap[index],
  });
}

async function checkInViaDoor(
  ctx: TestContext,
  eventId: string,
  attendeeId: string,
  rsvpSecret: string,
  qrToken?: string,
) {
  const event = ctx.db.getEvent(eventId)!;
  if (ctx.clock.now < event.startsAt) ctx.clock.now = event.startsAt;
  const qr = ctx.service.getLiveDoorQr(eventId);
  return ctx.service.checkInAttendee({
    eventId,
    attendeeId,
    rsvpSecret,
    qrToken: qrToken ?? qr.encoded,
  });
}

async function settleAtCutoff(ctx: TestContext, eventId: string) {
  const event = ctx.db.getEvent(eventId)!;
  if (ctx.clock.now < event.checkinCutoffAt) ctx.clock.now = event.checkinCutoffAt;
  return ctx.service.closeAndSettleEvent(eventId);
}

// ============================================================================
// 1. Event creation + auth tokens + CKB L1 anchor + input limits
// ============================================================================

test('createEvent validates input, stores hashed auth tokens, anchors on CKB, emits telemetry', async () => {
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
    await assert.rejects(
      () =>
        ctx.service.createEvent({
          title: 'Bad Pubkey',
          venue: 'Hall',
          hostPubkey: '0x01' as Hex,
          capacity: 5,
          stakeShannons: '1000',
          splitMode: 'attendee_pool',
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () =>
        ctx.service.createEvent({
          title: 'Too Big Capacity',
          venue: 'Hall',
          hostPubkey: HOST_PUBKEY,
          capacity: 70000,
          stakeShannons: '1000',
          splitMode: 'attendee_pool',
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'VALIDATION_ERROR',
    );
    await assert.rejects(
      () =>
        ctx.service.createEvent({
          title: 'x'.repeat(141),
          venue: 'Hall',
          hostPubkey: HOST_PUBKEY,
          capacity: 5,
          stakeShannons: '1000',
          splitMode: 'attendee_pool',
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'VALIDATION_ERROR',
    );

    const created = await createBasicEvent(ctx, { capacity: 3, stakeShannons: '5000' });
    const event = created.event;
    assert.equal(event.status, 'open');
    assert.match(event.id, /^evt_/);
    assert.ok(created.hostToken.length > 10);
    assert.ok(created.kioskToken.length > 10);
    assert.notEqual(created.hostToken, created.kioskToken);
    assert.equal('qrSecret' in event, false);
    assert.equal('hostTokenHash' in event, false);
    assert.equal('kioskTokenHash' in event, false);
    assert.equal(event.phase, 'upcoming');
    assert.equal(event.ckbCreateTxHash, ctx.ckb.anchorReceipts[0]?.txHash);
    assert.equal(ctx.ckb.anchorCalls.length, 1);
    assert.equal(ctx.ckb.anchorCalls[0]?.eventId, event.id);
    assert.equal(ctx.ckb.anchorCalls[0]?.stakeShannons, '5000');

    const raw = ctx.db.getEvent(event.id)!;
    assert.ok(raw.qrSecret.length > 10);
    assert.equal(raw.hostTokenHash, sha256Utf8(created.hostToken));
    assert.equal(raw.kioskTokenHash, sha256Utf8(created.kioskToken));
    assert.equal(ctx.service.verifyHostToken(raw, created.hostToken), true);
    assert.equal(ctx.service.verifyHostToken(raw, created.kioskToken), false);
    assert.equal(ctx.service.verifyKioskToken(raw, created.kioskToken), true);

    const stored = ctx.service.getEventDetails(event.id);
    assert.equal(stored.event.ckbCreateTxHash, event.ckbCreateTxHash);
    assert.equal(stored.event.splitMode, 'attendee_pool');
    assert.equal(stored.viewer, 'public');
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

test('anchor failure marks anchor_pending and can be retried cleanly', async () => {
  const ctx = createContext();
  try {
    ctx.ckb.failNextAnchorCount = 1;
    const { event } = await createBasicEvent(ctx);
    assert.equal(event.anchorStatus, 'anchor_pending');
    assert.equal(event.ckbCreateTxHash, null);
    const kinds = ctx.service.getRecentTelemetry(10).map((t) => t.kind);
    assert.ok(kinds.includes('anchor_failed'));
    const retried = await ctx.service.retryAnchor(event.id);
    assert.equal(retried.anchorStatus, 'anchored');
    assert.ok(retried.ckbCreateTxHash);
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 2. Capacity + Waitlist + Early Cancel ($0) + Waitlist Auto-Swap
// ============================================================================

test('capacity waitlist, $0 early cancel with rsvpSecret, duplicate prevention, and waitlist auto-swap', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 1, stakeShannons: '2000' });
    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    const alice = aliceRes.rsvp;
    assert.equal(alice.status, 'held');
    assert.equal(alice.invoiceStatus, 'Received');
    assert.equal(alice.requiredStakeShannons, '2000');
    assert.ok(alice.paymentHash);
    assert.equal('paymentPreimage' in alice, false);
    assert.equal('rsvpSecretHash' in alice, false);
    assert.ok(aliceRes.rsvpSecret.length > 10);
    const rawAlice = ctx.db.getRsvp(alice.id)!;
    assert.equal(rawAlice.rsvpSecretHash, sha256Utf8(aliceRes.rsvpSecret));
    assert.equal(rawAlice.holdDeadlineAt, null);
    assert.ok(rawAlice.paymentPreimage);

    // Duplicate active RSVP rejected (by normalized pubkey)
    await assert.rejects(
      () =>
        ctx.service.rsvpForEvent({
          eventId: event.id,
          ...attendee('a'),
          identityToken: aliceRes.identityToken,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'DUPLICATE_RSVP' && err.statusCode === 409,
    );

    const bobRes = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('b') });
    const bob = bobRes.rsvp;
    assert.equal(bob.status, 'waitlisted');
    assert.equal(bob.waitlistPosition, 1);
    assert.equal(bob.paymentHash, null);
    assert.equal(bob.requiredStakeShannons, '2000');
    assert.ok(bobRes.rsvpSecret.length > 10);

    const caraRes = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('c') });
    assert.equal(caraRes.rsvp.status, 'waitlisted');
    assert.equal(caraRes.rsvp.waitlistPosition, 2);

    // Cancel without rsvpSecret is rejected
    await assert.rejects(
      () => ctx.service.cancelRsvpEarly(alice.id),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 401,
    );

    // Early cancel Alice -> cancels Hold Invoice at $0, promotes Bob
    const cancelResult = await ctx.service.cancelRsvpEarly(alice.id, {
      rsvpSecret: aliceRes.rsvpSecret,
    });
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
    assert.equal(cancelResult.promoted.invoiceStatus, 'Open');
    assert.ok(cancelResult.promoted.holdDeadlineAt);
    assert.equal(ctx.fiber.holdInvoiceCount, 2);

    const details = ctx.service.getEventDetails(event.id);
    const caraAfter = details.rsvps.find((r) => r.attendeeId === 'cara');
    assert.equal(caraAfter?.status, 'waitlisted');
    assert.equal(caraAfter?.waitlistPosition, 1);
    assert.equal(details.stats.occupiedSeats, 1);
    assert.equal(details.stats.waitlistedCount, 1);

    // Early cancel Bob -> promotes Cara, Bob's promoted hold invoice cancelled
    const secondCancel = await ctx.service.cancelRsvpEarly(cancelResult.promoted.id, {
      rsvpSecret: bobRes.rsvpSecret,
    });
    assert.equal(secondCancel.rsvp.status, 'cancelled_early');
    assert.ok(secondCancel.promoted);
    assert.equal(secondCancel.promoted.attendeeId, 'cara');
    assert.equal(secondCancel.promoted.status, 'pending_hold');
    assert.equal(secondCancel.promoted.waitlistPosition, null);
    assert.equal(ctx.fiber.holdInvoiceCount, 3);

    // Early cancel deadline enforcement (service force = host override only)
    const { event: closedEvent } = await createBasicEvent(ctx, { capacity: 5, stakeShannons: '1000' });
    const danRes = await rsvpAuto(ctx, closedEvent.id, 'd');
    ctx.clock.now = closedEvent.earlyCancelDeadlineAt + 1;
    await assert.rejects(
      () => ctx.service.cancelRsvpEarly(danRes.rsvp.id, { rsvpSecret: danRes.rsvpSecret }),
      (err: unknown) =>
        err instanceof TurnupError &&
        err.statusCode === 400 &&
        err.message.includes('Early cancel deadline has passed'),
    );
    const forced = await ctx.service.cancelRsvpEarly(danRes.rsvp.id, { force: true });
    assert.equal(forced.rsvp.status, 'cancelled_early');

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
// 3. Anti-screenshot Rotating QR Check-In + time window + rsvpSecret
// ============================================================================

test('rotating QR rejects expired/wrong-event/tampered tokens, requires rsvpSecret, enforces time window', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1500' });
    const { event: otherEvent } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1500' });

    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    assert.equal(aliceRes.rsvp.status, 'held');
    const rsvp = aliceRes.rsvp;
    const rsvpSecret = aliceRes.rsvpSecret;

    // Check-in before doors open is rejected even with a valid token/secret
    const earlyQr = ctx.service.getLiveDoorQr(event.id);
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          rsvpSecret,
          qrToken: earlyQr.encoded,
        }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 400,
    );

    ctx.clock.now = event.startsAt;
    const qr = ctx.service.getLiveDoorQr(event.id);
    assert.equal(qr.eventId, event.id);

    // Missing rsvpSecret -> 401
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          qrToken: qr.encoded,
        }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 401,
    );

    // Expired token (3 windows ahead, outside +/-1 grace)
    const originalNow = ctx.clock.now;
    ctx.clock.now = originalNow + 30_000;
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          rsvpSecret,
          qrToken: qr.encoded,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'INVALID_QR_TOKEN',
    );
    ctx.clock.now = originalNow;

    // Wrong event token (valid HMAC for another event)
    const wrongEventQr = generateRotatingQr(
      otherEvent.id,
      ctx.db.getEvent(otherEvent.id)!.qrSecret,
      ctx.clock.now,
    );
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: event.id,
          attendeeId: 'alice',
          rsvpSecret,
          qrToken: wrongEventQr.encoded,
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
          rsvpSecret,
          qrToken: forgedQr.token,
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
          rsvpSecret,
          qrToken: tampered,
        }),
      (err: unknown) => err instanceof TurnupError && err.code === 'INVALID_QR_TOKEN',
    );

    // Valid token within grace (+10s) succeeds and cancels Hold Invoice at $0
    ctx.clock.now += 10_000;
    const result = await ctx.service.checkInAttendee({
      eventId: event.id,
      attendeeId: 'alice',
      rsvpSecret,
      qrToken: qr.encoded,
    });
    assert.equal(result.rsvp.status, 'checked_in');
    assert.ok(result.rsvp.checkedInAt);
    assert.ok(result.rsvp.checkinReceiptSig);
    assert.equal(result.rsvp.checkinReceiptSig, result.receiptSig);
    assert.equal(result.rsvp.invoiceStatus, 'Cancelled');
    assert.equal(ctx.fiber.invoices.get(rsvp.paymentHash!)?.status, 'Cancelled');
    assert.deepEqual(ctx.fiber.cancelCalls, [rsvp.paymentHash]);
    assert.equal(ctx.fiber.settleCalls.length, 0);

    const details = ctx.service.getEventDetails(event.id);
    assert.equal(details.event.status, 'checkin_open');

    // After cutoff check-in is rejected
    const { event: lateEvent } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1500' });
    const lateRes = await rsvpAuto(ctx, lateEvent.id, 'b');
    const savedClock = ctx.clock.now;
    ctx.clock.now = lateEvent.checkinCutoffAt + 1;
    const lateQr = ctx.service.getLiveDoorQr(lateEvent.id);
    await assert.rejects(
      () =>
        ctx.service.checkInAttendee({
          eventId: lateEvent.id,
          attendeeId: 'bob',
          rsvpSecret: lateRes.rsvpSecret,
          qrToken: lateQr.encoded,
        }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 400,
    );
    ctx.clock.now = savedClock;

    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('hold_cancelled_zero_fee'));
    assert.ok(kinds.includes('checkin_verified'));
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 4. Settlement in all 3 split modes + preimage privacy + Merkle proofs
// ============================================================================

test('attendee_pool settlement conserves Shannons, reveals preimage after settle, commits deterministic Merkle root and proof', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, {
      capacity: 3,
      stakeShannons: '1001',
      splitMode: 'attendee_pool',
    });

    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    const bobRes = await rsvpAuto(ctx, event.id, 'b');
    const caraRes = await rsvpAuto(ctx, event.id, 'c');

    await checkInViaDoor(ctx, event.id, 'alice', aliceRes.rsvpSecret);
    await checkInViaDoor(ctx, event.id, 'bob', bobRes.rsvpSecret);

    const caraPreimage = ctx.db.getRsvp(caraRes.rsvp.id)?.paymentPreimage;
    assert.ok(caraPreimage);

    const before = ctx.service.getEventDetails(event.id);
    const caraBefore = before.rsvps.find((r) => r.attendeeId === 'cara');
    assert.equal(caraBefore?.status, 'held');
    assert.equal(caraBefore?.revealedPreimage, null);
    assert.equal('paymentPreimage' in (caraBefore ?? {}), false);
    assert.equal('invoiceAddress' in (caraBefore ?? {}), false);
    assert.equal('checkinReceiptSig' in (caraBefore ?? {}), false);

    const hostView = ctx.service.getEventDetails(event.id, { isHost: true });
    assert.equal(hostView.viewer, 'host');
    assert.ok('invoiceAddress' in (hostView.rsvps[0] ?? {}));

    const preview = ctx.service.previewSettlement(event.id);
    assert.equal(preview.checkedInCount, 2);
    assert.equal(preview.potentialNoShowCount, 1);
    assert.equal(preview.forfeitedPoolShannons, '1001');

    const settled = await settleAtCutoff(ctx, event.id);
    const ges = settled.event;
    assert.equal(ges.status, 'settled');
    assert.equal(ges.settlementPhase, 'settled');
    assert.ok(ges.settledAt);
    assert.equal(ges.totalForfeitedShannons, '1001');
    assert.equal(ges.totalDistributedShannons, '1001');
    assert.equal(ges.protocolFeeShannons, '0');

    assert.equal(ctx.fiber.settleCalls.length, 1);
    assert.equal(ctx.fiber.settleCalls[0]?.paymentHash, caraRes.rsvp.paymentHash);
    assert.equal(ctx.fiber.settleCalls[0]?.paymentPreimage, caraPreimage);

    const caraAfter = settled.rsvps.find((r) => r.attendeeId === 'cara');
    assert.equal(caraAfter?.status, 'no_show_settled');
    assert.equal(caraAfter?.revealedPreimage, caraPreimage);
    assert.equal(verifyPreimage(caraAfter!.revealedPreimage!, caraRes.rsvp.paymentHash!), true);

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

    // Deterministic Merkle root includes rsvpId in every leaf
    const expectedRoot = computeAttendanceMerkleRoot(
      settled.rsvps.map((r) => ({
        rsvpId: r.id,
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

    // Proof endpoint verifies one leaf against the committed root
    const proof = ctx.service.getAttendanceProof(event.id, caraRes.rsvp.id);
    assert.equal(proof.verified, true);
    assert.equal(verifyAttendanceMerkleProof(proof.proof), true);
    assert.equal(proof.proof.root, expectedRoot);

    const aliceRep = ctx.service.getReputation(A_PUBKEY);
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

    const unknownRep = ctx.service.getReputation(makePubkey(99));
    assert.equal(unknownRep.attendedCount, 0);
    assert.equal(unknownRep.tier, 'standard');
    assert.equal(unknownRep.stakeMultiplier, 1);
    assert.equal(unknownRep.reliabilityScore, 100);

    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('noshow_hold_settled'));
    assert.ok(kinds.includes('payout_sent'));
    assert.ok(kinds.includes('ckb_reputation_updated'));
    assert.ok(kinds.includes('ckb_proof_committed'));
    assert.ok(kinds.includes('event_settled'));

    await assert.rejects(
      () => ctx.service.closeAndSettleEvent(event.id),
      (err: unknown) => err instanceof TurnupError && err.code === 'EVENT_ALREADY_SETTLED',
    );
  } finally {
    ctx.db.close();
  }
});

test('attendee_pool falls back to 95% host / 5% protocol fee; totalDistributed excludes fee', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1001',
      splitMode: 'attendee_pool',
    });
    await rsvpAuto(ctx, event.id, 'a');
    const settled = await settleAtCutoff(ctx, event.id);
    assert.equal(settled.event.protocolFeeShannons, '50');
    assert.equal(settled.event.totalDistributedShannons, '951');
    const hostPayout = settled.payouts.find((p) => p.reason === 'venue_recovery');
    const feePayout = settled.payouts.find((p) => p.reason === 'protocol_fee');
    assert.equal(hostPayout?.amountShannons, '951');
    assert.equal(hostPayout?.recipientPubkey, HOST_PUBKEY);
    assert.equal(feePayout?.amountShannons, '50');
    assert.equal(feePayout?.recipientPubkey, HUB_PUBKEY);
    assert.equal(feePayout?.status, 'success');
    assert.equal(ctx.fiber.payoutsSent.length, 1);
    assert.equal(ctx.fiber.payoutsSent[0]?.targetPubkey, HOST_PUBKEY);
  } finally {
    ctx.db.close();
  }
});

test('venue_recovery settlement sends 95% to host and 5% protocol fee', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1001',
      splitMode: 'venue_recovery',
    });
    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    await checkInViaDoor(ctx, event.id, 'alice', aliceRes.rsvpSecret);
    await rsvpAuto(ctx, event.id, 'b');
    const settled = await settleAtCutoff(ctx, event.id);
    assert.equal(settled.event.totalForfeitedShannons, '1001');
    assert.equal(settled.event.protocolFeeShannons, '50');
    assert.equal(settled.event.totalDistributedShannons, '951');
    const hostPayout = settled.payouts.find((p) => p.reason === 'venue_recovery');
    const feePayout = settled.payouts.find((p) => p.reason === 'protocol_fee');
    assert.equal(hostPayout?.amountShannons, '951');
    assert.equal(hostPayout?.recipientPubkey, HOST_PUBKEY);
    assert.equal(feePayout?.amountShannons, '50');
    assert.equal(feePayout?.recipientPubkey, HUB_PUBKEY);
    assert.equal(ctx.fiber.payoutsSent.length, 1);
    assert.equal(ctx.fiber.payoutsSent[0]?.targetPubkey, HOST_PUBKEY);
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    assert.equal(aliceRsvp?.payoutReceivedShannons, '0');
    const total = settled.payouts.reduce((s, p) => s + BigInt(p.amountShannons), 0n);
    assert.equal(total, 1001n);
  } finally {
    ctx.db.close();
  }
});

test('sponsor_boosted funded pool splits funded sponsor pool + forfeited stakes across checked-in attendees', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, {
      capacity: 3,
      stakeShannons: '1001',
      sponsorPoolShannons: '500',
      splitMode: 'sponsor_boosted',
    });
    assert.ok(event.sponsorPaymentHash);
    assert.ok(event.sponsorInvoiceAddress);
    assert.equal(event.sponsorFundedShannons, '0');
    const funded = await ctx.service.fundSponsorPool(event.id, { payerNodeId: 'node_a1' });
    assert.equal(funded.funded, true);
    assert.equal(funded.event.sponsorFundedShannons, '500');

    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    const bobRes = await rsvpAuto(ctx, event.id, 'b');
    await rsvpAuto(ctx, event.id, 'c');
    await checkInViaDoor(ctx, event.id, 'alice', aliceRes.rsvpSecret);
    await checkInViaDoor(ctx, event.id, 'bob', bobRes.rsvpSecret);

    const settled = await settleAtCutoff(ctx, event.id);
    assert.equal(settled.event.totalForfeitedShannons, '1001');
    assert.equal(settled.event.totalDistributedShannons, '1501');
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    const bobRsvp = settled.rsvps.find((r) => r.attendeeId === 'bob');
    assert.equal(aliceRsvp?.payoutReceivedShannons, '751');
    assert.equal(bobRsvp?.payoutReceivedShannons, '750');
    const total = settled.payouts.reduce((s, p) => s + BigInt(p.amountShannons), 0n);
    assert.equal(total, 1501n);
    assert.equal(settled.payouts.length, 2);

    const { event: sponsorOnlyEvent } = await createBasicEvent(ctx, {
      capacity: 1,
      stakeShannons: '1001',
      sponsorPoolShannons: '300',
      splitMode: 'sponsor_boosted',
    });
    await ctx.service.fundSponsorPool(sponsorOnlyEvent.id, { payerNodeId: 'node_a1' });
    const danRes = await rsvpAuto(ctx, sponsorOnlyEvent.id, 'd');
    await checkInViaDoor(ctx, sponsorOnlyEvent.id, 'dan', danRes.rsvpSecret);
    const sponsorSettled = await settleAtCutoff(ctx, sponsorOnlyEvent.id);
    assert.equal(sponsorSettled.payouts.length, 1);
    assert.equal(sponsorSettled.payouts[0]?.reason, 'sponsor_bonus');
    assert.equal(sponsorSettled.payouts[0]?.amountShannons, '300');
    assert.equal(sponsorSettled.event.totalDistributedShannons, '300');
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 5. Reputation tier progression: VIP 0x and Flaker 2x (keyed by pubkey)
// ============================================================================

test('reputation reaches VIP (0x deposit, no Hold Invoice) after 5 verified check-ins', async () => {
  const ctx = createContext();
  try {
    let aliceIdentityToken: string | undefined;
    for (let i = 0; i < 5; i++) {
      const { event } = await createBasicEvent(ctx, {
        capacity: 2,
        stakeShannons: '1000',
        title: `Event ${i + 1}`,
      });
      const res = await rsvpAuto(ctx, event.id, 'a');
      if (i === 0) aliceIdentityToken = res.identityToken;
      assert.equal(res.rsvp.status, 'held');
      await checkInViaDoor(ctx, event.id, 'alice', res.rsvpSecret);
      await settleAtCutoff(ctx, event.id);
    }

    const rep = ctx.service.getReputation(A_PUBKEY);
    assert.equal(rep.attendedCount, 5);
    assert.equal(rep.noShowCount, 0);
    assert.equal(rep.reliabilityScore, 100);
    assert.equal(rep.tier, 'vip');
    assert.equal(rep.stakeMultiplier, 0);

    const holdCountBefore = ctx.fiber.holdInvoiceCount;
    const { event: vipEvent } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      title: 'VIP Night',
    });
    const vipRes = await ctx.service.rsvpForEvent({
      eventId: vipEvent.id,
      ...attendee('a'),
      identityToken: aliceIdentityToken,
    });
    assert.equal(vipRes.rsvp.status, 'vip_confirmed');
    assert.equal(vipRes.rsvp.reputationTier, 'vip');
    assert.equal(vipRes.rsvp.stakeMultiplier, 0);
    assert.equal(vipRes.rsvp.requiredStakeShannons, '0');
    assert.equal(vipRes.rsvp.paymentHash, null);
    assert.equal(vipRes.rsvp.invoiceAddress, null);
    assert.equal(ctx.fiber.holdInvoiceCount, holdCountBefore);

    const cancelCallsBeforeVipCheckin = ctx.fiber.cancelCalls.length;
    const checkin = await checkInViaDoor(ctx, vipEvent.id, 'alice', vipRes.rsvpSecret);
    assert.equal(checkin.rsvp.status, 'checked_in');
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
    const { event: event1 } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'E1' });
    const bob1 = await rsvpAuto(ctx, event1.id, 'b');
    await settleAtCutoff(ctx, event1.id);
    let rep = ctx.service.getReputation('bob');
    assert.equal(rep.noShowCount, 1);
    assert.equal(rep.tier, 'standard');
    assert.equal(rep.stakeMultiplier, 1);

    const { event: event2 } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'E2' });
    await rsvpAuto(ctx, event2.id, 'b');
    await settleAtCutoff(ctx, event2.id);
    rep = ctx.service.getReputation(B_PUBKEY);
    assert.equal(rep.noShowCount, 2);
    assert.equal(rep.attendedCount, 0);
    assert.equal(rep.reliabilityScore, 0);
    assert.equal(rep.tier, 'flaker');
    assert.equal(rep.stakeMultiplier, 2);
    assert.equal(rep.totalForfeitedShannons, '2000');

    const { event: event3 } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'E3' });
    const flakerRes = await ctx.service.rsvpForEvent({
      eventId: event3.id,
      ...attendee('b'),
      identityToken: bob1.identityToken,
    });
    assert.equal(flakerRes.rsvp.status, 'pending_hold');
    assert.equal(flakerRes.rsvp.reputationTier, 'flaker');
    assert.equal(flakerRes.rsvp.stakeMultiplier, 2);
    assert.equal(flakerRes.rsvp.requiredStakeShannons, '2000');
    assert.ok(flakerRes.rsvp.paymentHash);
    assert.equal(
      ctx.fiber.invoices.get(flakerRes.rsvp.paymentHash!)?.amountShannons,
      '2000',
    );
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 6. External payment sync + C7 hold TLC window
// ============================================================================

test('syncExternalHoldPayment transitions pending_hold to held once invoice is Received', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000' });
    const res = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('a') });
    assert.equal(res.rsvp.status, 'pending_hold');
    assert.ok(res.rsvp.holdDeadlineAt);
    assert.equal(res.rsvp.holdDeadlineAt! - ctx.clock.now, DEFAULT_HOLD_PAYMENT_WINDOW_MS);
    const syncedBefore = await ctx.service.syncExternalHoldPayment(res.rsvp.id);
    assert.equal(syncedBefore.status, 'pending_hold');

    const invoice = ctx.fiber.invoices.get(res.rsvp.paymentHash!);
    assert.ok(invoice);
    invoice.status = 'Received';

    const synced = await ctx.service.syncExternalHoldPayment(res.rsvp.id);
    assert.equal(synced.status, 'held');
    assert.equal(synced.invoiceStatus, 'Received');
    assert.equal(synced.holdDeadlineAt, null);
    assert.ok(synced.holdLockedAt);
  } finally {
    ctx.db.close();
  }
});

test('C7 hold TLC delta is clamped between 16h and 14d and far-future events reject RSVPs', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000' });
    const res = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('a') });
    assert.ok(res.rsvp.paymentHash);
    assert.ok(ctx.fiber.lastFinalExpiryDeltaMs !== null);
    assert.ok(ctx.fiber.lastFinalExpiryDeltaMs! >= MIN_HOLD_TLC_DELTA_MS);
    assert.ok(ctx.fiber.lastFinalExpiryDeltaMs! <= MAX_HOLD_TLC_DELTA_MS);

    const now = ctx.clock.now;
    const { event: farEvent } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      startsAt: now + 20 * 24 * 60 * 60 * 1000,
      checkinCutoffAt: now + 21 * 24 * 60 * 60 * 1000,
      earlyCancelDeadlineAt: now + 20 * 24 * 60 * 60 * 1000,
    });
    await assert.rejects(
      () => ctx.service.rsvpForEvent({ eventId: farEvent.id, ...attendee('b') }),
      (err: unknown) => err instanceof TurnupError && err.code === 'HOLD_WINDOW_TOO_EARLY' && err.statusCode === 400,
    );
    // No orphan reserved row after validation rejection
    assert.equal(ctx.db.listRsvpsByEvent(farEvent.id).length, 0);
  } finally {
    ctx.db.close();
  }
});

// ============================================================================
// 7. Real HTTP server + auth + SSE telemetry
// ============================================================================

test('HTTP server exposes REST endpoints, auth tokens, consistent errors, and live SSE telemetry', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service, {
    sseKeepAliveMs: 500,
    sseBacklogLimit: 10,
    demoMode: true,
    adminToken: 'http-admin-secret',
  });
  let abortSse: AbortController | null = null;

  try {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${address.port}`;

    const preflight = await fetch(`${base}/api/health`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);

    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; fiberMode: string; ckbMode: string };
    assert.equal(health.ok, true);
    assert.equal(health.fiberMode, 'simulated');
    assert.equal(health.ckbMode, 'offline');

    const now = ctx.clock.now;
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
        startsAt: now - 60_000,
        checkinCutoffAt: now + 2 * 60 * 60 * 1000,
        earlyCancelDeadlineAt: now + 60 * 60 * 1000,
      }),
    });
    assert.equal(createRes.status, 201);
    const createBody = (await createRes.json()) as {
      event: { id: string; ckbCreateTxHash: string; slug: string };
      hostToken: string;
      kioskToken: string;
    };
    const eventId = createBody.event.id;
    const hostToken = createBody.hostToken;
    const kioskToken = createBody.kioskToken;
    assert.ok(createBody.event.ckbCreateTxHash);
    assert.ok(hostToken && kioskToken);

    // Host view via host token
    const hostDetailRes = await fetch(`${base}/api/events/${eventId}`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    assert.equal(hostDetailRes.status, 200);
    const hostDetail = (await hostDetailRes.json()) as { viewer: string };
    assert.equal(hostDetail.viewer, 'host');

    const listRes = await fetch(`${base}/api/events`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { events: Array<{ id: string }> };
    assert.equal(listBody.events.length, 1);

    const missingRes = await fetch(`${base}/api/events/does-not-exist`);
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as {
      code: string;
      message: string;
      error: { code: string; message: string };
    };
    assert.equal(missingBody.code, 'EVENT_NOT_FOUND');
    assert.equal(missingBody.error.code, 'EVENT_NOT_FOUND');
    assert.ok(missingBody.error.message);

    const badRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badRes.status, 400);

    abortSse = new AbortController();
    const sseRes = await fetch(`${base}/api/telemetry/stream?eventId=${eventId}`, {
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
          timeoutHandle = setTimeout(() => reject(new Error(`SSE read timeout for "${needle}"`)), remaining);
        });
        const result = await Promise.race([reader.read(), timeoutPromise]).finally(() => {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        });
        if (result.done) break;
        if (result.value) streamBuffer += decoder.decode(result.value, { stream: true });
      }
      if (!streamBuffer.includes(needle)) throw new Error(`SSE stream ended before "${needle}"`);
    };
    await readUntil('ckb_event_anchored');
    assert.ok(streamBuffer.includes('event: telemetry'));
    assert.match(streamBuffer, /\nid: \d+\n/);

    // RSVP via REST: autoPayFromNodeId requires admin token in demoMode
    const unauthAutoPay = await fetch(`${base}/api/events/${eventId}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...attendee('a'), autoPayFromNodeId: 'node_a1' }),
    });
    assert.equal(unauthAutoPay.status, 401);
    const rsvpRes = await fetch(`${base}/api/events/${eventId}/rsvp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'http-admin-secret',
      },
      body: JSON.stringify({ ...attendee('a'), autoPayFromNodeId: 'node_a1' }),
    });
    assert.equal(rsvpRes.status, 201);
    const rsvpBody = (await rsvpRes.json()) as {
      rsvp: { id: string; status: string; paymentPreimage?: unknown };
      rsvpSecret: string;
    };
    assert.equal(rsvpBody.rsvp.status, 'held');
    assert.equal(rsvpBody.rsvp.paymentPreimage, undefined);
    assert.ok(rsvpBody.rsvpSecret);
    await readUntil('rsvp_hold_locked');

    // RSVP detail requires rsvpSecret or host token
    const noAuthRsvp = await fetch(`${base}/api/rsvps/${rsvpBody.rsvp.id}`);
    assert.equal(noAuthRsvp.status, 401);
    const rsvpDetailRes = await fetch(
      `${base}/api/rsvps/${rsvpBody.rsvp.id}?rsvpSecret=${rsvpBody.rsvpSecret}`,
    );
    assert.equal(rsvpDetailRes.status, 200);
    const rsvpDetail = (await rsvpDetailRes.json()) as { rsvp: { id: string; status: string } };
    assert.equal(rsvpDetail.rsvp.status, 'held');

    // QR requires kiosk/host token
    const publicQr = await fetch(`${base}/api/events/${eventId}/qr`);
    assert.equal(publicQr.status, 401);
    const qrRes = await fetch(`${base}/api/events/${eventId}/qr`, {
      headers: { 'X-Kiosk-Token': kioskToken },
    });
    assert.equal(qrRes.status, 200);
    const qrBody = (await qrRes.json()) as { qr: { encoded: string; token: string } };
    assert.ok(qrBody.qr.encoded);

    // Check-in via REST requires rsvpSecret
    const noSecretCheckin = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendeeId: 'alice', qrToken: qrBody.qr.encoded }),
    });
    assert.equal(noSecretCheckin.status, 401);
    const checkinRes = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attendeeId: 'alice',
        rsvpSecret: rsvpBody.rsvpSecret,
        qrToken: qrBody.qr.encoded,
      }),
    });
    assert.equal(checkinRes.status, 200);
    const checkinBody = (await checkinRes.json()) as { rsvp: { status: string; checkinReceiptSig: string } };
    assert.equal(checkinBody.rsvp.status, 'checked_in');
    assert.ok(checkinBody.rsvp.checkinReceiptSig);
    await readUntil('checkin_verified');

    // Settlement requires host token and cutoff time
    const unauthSettle = await fetch(`${base}/api/events/${eventId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthSettle.status, 401);
    const earlySettle = await fetch(`${base}/api/events/${eventId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}` },
      body: '{}',
    });
    assert.equal(earlySettle.status, 400);

    const previewRes = await fetch(`${base}/api/events/${eventId}/settlement/preview`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    assert.equal(previewRes.status, 200);
    const previewBody = (await previewRes.json()) as { checkedInCount: number; totalPoolShannons: string };
    assert.equal(previewBody.checkedInCount, 1);

    ctx.clock.now = ctx.db.getEvent(eventId)!.checkinCutoffAt;
    const settleRes = await fetch(`${base}/api/events/${eventId}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ nowMs: 0 }),
    });
    assert.equal(settleRes.status, 200);
    const settleBody = (await settleRes.json()) as {
      event: { status: string; attendanceMerkleRoot: string; totalDistributedShannons: string };
      rsvps: Array<{ attendeeId: string; revealedPreimage: string | null; id: string }>;
    };
    assert.equal(settleBody.event.status, 'settled');
    assert.equal(settleBody.event.totalDistributedShannons, '0');
    assert.ok(settleBody.event.attendanceMerkleRoot);
    assert.equal(settleBody.rsvps[0]?.revealedPreimage, null);
    await readUntil('event_settled');

    const proofRes = await fetch(
      `${base}/api/events/${eventId}/proof/${settleBody.rsvps[0]!.id}`,
    );
    assert.equal(proofRes.status, 200);
    const proofBody = (await proofRes.json()) as { verified: boolean };
    assert.equal(proofBody.verified, true);

    const repRes = await fetch(`${base}/api/reputation/alice`);
    assert.equal(repRes.status, 200);
    const repBody = (await repRes.json()) as { reputation: { attendedCount: number } };
    assert.equal(repBody.reputation.attendedCount, 1);

    const repUnknownRes = await fetch(`${base}/api/reputation/${makePubkey(98)}`);
    assert.equal(repUnknownRes.status, 200);
    const repUnknown = (await repUnknownRes.json()) as { reputation: { tier: string; stakeMultiplier: number } };
    assert.equal(repUnknown.reputation.tier, 'standard');
    assert.equal(repUnknown.reputation.stakeMultiplier, 1);

    const repListRes = await fetch(`${base}/api/reputation`);
    assert.equal(repListRes.status, 200);
    const repListBody = (await repListRes.json()) as { reputation: unknown[] };
    assert.equal(repListBody.reputation.length, 1);

    const inspectorRes = await fetch(`${base}/api/inspector`);
    assert.equal(inspectorRes.status, 200);
    const inspectorBody = (await inspectorRes.json()) as {
      fiberMode: string;
      participants: Array<Record<string, unknown>>;
      cluster: unknown[];
      ckb: { mode: string };
    };
    assert.equal(inspectorBody.fiberMode, 'simulated');
    assert.equal(inspectorBody.participants.length, 7);
    assert.equal('rpcUrl' in inspectorBody.participants[0]!, false);
    assert.equal(inspectorBody.ckb.mode, 'offline');

    // Cancel unknown -> 404 consistent shape
    const cancelMissing = await fetch(`${base}/api/rsvps/missing/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(cancelMissing.status, 404);
    const cancelMissingBody = (await cancelMissing.json()) as { error: { code: string } };
    assert.equal(cancelMissingBody.error.code, 'RSVP_NOT_FOUND');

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

test('HTTP cancel and sync endpoints work end-to-end with rsvpSecret auth', async () => {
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
    const created = (await createRes.json()) as { event: { id: string }; hostToken: string };
    const eventId = created.event.id;

    const rsvpRes = await fetch(`${base}/api/events/${eventId}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(attendee('a')),
    });
    const rsvpBody = (await rsvpRes.json()) as {
      rsvp: { id: string; status: string };
      rsvpSecret: string;
    };
    assert.equal(rsvpBody.rsvp.status, 'pending_hold');

    const syncRes = await fetch(`${base}/api/rsvps/${rsvpBody.rsvp.id}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(syncRes.status, 200);
    const syncBody = (await syncRes.json()) as { rsvp: { status: string } };
    assert.equal(syncBody.rsvp.status, 'pending_hold');

    const cancelRes = await fetch(`${base}/api/rsvps/${rsvpBody.rsvp.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rsvpSecret: rsvpBody.rsvpSecret }),
    });
    assert.equal(cancelRes.status, 200);
    const cancelBody = (await cancelRes.json()) as {
      rsvp: { status: string };
      promoted: unknown;
    };
    assert.equal(cancelBody.rsvp.status, 'cancelled_early');
    assert.equal(cancelBody.promoted, null);
    assert.equal(ctx.fiber.cancelCalls.length, 1);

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

// ============================================================================
// C1-C10 Security Regressions
// ============================================================================

test('C1: unfunded sponsor_boosted pays zero sponsor bonus; only funded amount is distributed', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, {
      capacity: 3,
      stakeShannons: '1000',
      sponsorPoolShannons: '100000000000',
      splitMode: 'sponsor_boosted',
    });
    const raw = ctx.db.getEvent(event.id)!;
    assert.equal(raw.sponsorFundedShannons, '0');
    assert.ok(raw.sponsorPaymentHash);
    assert.ok(raw.sponsorInvoiceAddress);

    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    await rsvpAuto(ctx, event.id, 'b');
    await checkInViaDoor(ctx, event.id, 'alice', aliceRes.rsvpSecret);
    const settled = await settleAtCutoff(ctx, event.id);
    assert.equal(settled.event.totalForfeitedShannons, '1000');
    assert.equal(settled.event.totalDistributedShannons, '1000');
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    assert.equal(aliceRsvp?.payoutReceivedShannons, '1000');
    assert.equal(settled.payouts.length, 1);
    assert.equal(settled.payouts[0]?.amountShannons, '1000');
    assert.equal(settled.event.sponsorFundedShannons, '0');

    // Funding the invoice exactly once unlocks the sponsor amount
    const { event: fundedEvent } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      sponsorPoolShannons: '700',
      splitMode: 'sponsor_boosted',
    });
    const funding = await ctx.service.fundSponsorPool(fundedEvent.id, { payerNodeId: 'node_a1' });
    assert.equal(funding.funded, true);
    assert.equal(funding.event.sponsorFundedShannons, '700');
    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('sponsor_pool_funded'));
  } finally {
    ctx.db.close();
  }
});

test('C2: QR requires kiosk token, check-in requires rsvpSecret, nowMs ignored, time window enforced', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service, {
    demoMode: true,
    adminToken: 'c2-admin-secret',
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const now = ctx.clock.now;
    const createRes = await fetch(`${base}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'C2 Night',
        venue: 'Hall',
        hostPubkey: HOST_PUBKEY,
        capacity: 2,
        stakeShannons: '1000',
        splitMode: 'attendee_pool',
        startsAt: now + 30 * 60 * 1000,
        checkinCutoffAt: now + 2 * 60 * 60 * 1000,
        earlyCancelDeadlineAt: now + 30 * 60 * 1000,
      }),
    });
    const created = (await createRes.json()) as { event: { id: string; startsAt: number; checkinCutoffAt: number }; hostToken: string; kioskToken: string };
    const eventId = created.event.id;
    const kioskToken = created.kioskToken;

    const rsvpRes = await fetch(`${base}/api/events/${eventId}/rsvp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'c2-admin-secret',
      },
      body: JSON.stringify({ ...attendee('a'), autoPayFromNodeId: 'node_a1' }),
    });
    const rsvpBody = (await rsvpRes.json()) as { rsvp: { id: string }; rsvpSecret: string };

    const publicQr = await fetch(`${base}/api/events/${eventId}/qr`);
    assert.equal(publicQr.status, 401);
    const wrongQr = await fetch(`${base}/api/events/${eventId}/qr`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongQr.status, 401);
    const qrRes = await fetch(`${base}/api/events/${eventId}/qr`, {
      headers: { Authorization: `Bearer ${kioskToken}` },
    });
    assert.equal(qrRes.status, 200);
    const qrBody = (await qrRes.json()) as { qr: { encoded: string } };

    // Before doors open: even with nowMs spoofed to startsAt, server clock rejects
    const tooEarly = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attendeeId: 'alice',
        rsvpSecret: rsvpBody.rsvpSecret,
        qrToken: qrBody.qr.encoded,
        nowMs: created.event.startsAt,
      }),
    });
    assert.equal(tooEarly.status, 400);

    // No rsvpSecret even with valid kiosk QR? Kiosk override works only with kiosk token
    ctx.clock.now = created.event.startsAt;
    const qrAtStartRes = await fetch(`${base}/api/events/${eventId}/qr`, {
      headers: { Authorization: `Bearer ${kioskToken}` },
    });
    const qrAtStart = ((await qrAtStartRes.json()) as { qr: { encoded: string } }).qr;
    const noSecret = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attendeeId: 'alice', qrToken: qrAtStart.encoded }),
    });
    assert.equal(noSecret.status, 401);
    const wrongSecret = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attendeeId: 'alice',
        rsvpSecret: '0xwrong',
        qrToken: qrAtStart.encoded,
      }),
    });
    assert.equal(wrongSecret.status, 401);

    // After cutoff rejected even with spoofed nowMs
    const savedClock = ctx.clock.now;
    ctx.clock.now = created.event.checkinCutoffAt + 1;
    const lateQrRes = await fetch(`${base}/api/events/${eventId}/qr`, {
      headers: { Authorization: `Bearer ${kioskToken}` },
    });
    const lateQr = ((await lateQrRes.json()) as { qr: { encoded: string } }).qr;
    const lateCheckin = await fetch(`${base}/api/events/${eventId}/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attendeeId: 'alice',
        rsvpSecret: rsvpBody.rsvpSecret,
        qrToken: lateQr.encoded,
        nowMs: created.event.startsAt,
      }),
    });
    assert.equal(lateCheckin.status, 400);
    ctx.clock.now = savedClock;
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    ctx.db.close();
  }
});

test('C3: settle requires host token and cutoff; demo clock requires demo mode + admin token', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service, {
    demoMode: true,
    adminToken: 'admin-secret',
  });
  const disabledServer = createTurnupHttpServer(ctx.service, {
    demoMode: false,
    adminToken: 'admin-secret',
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => disabledServer.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const disabledBase = `http://127.0.0.1:${(disabledServer.address() as AddressInfo).port}`;

    const { event, hostToken } = await createBasicEvent(ctx);
    const rsvpRes = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('a') });
    await ctx.service.syncExternalHoldPayment(rsvpRes.rsvp.id);

    const unauth = await fetch(`${base}/api/events/${event.id}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauth.status, 401);
    const early = await fetch(`${base}/api/events/${event.id}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}` },
      body: '{}',
    });
    assert.equal(early.status, 400);

    const noAdmin = await fetch(`${base}/api/admin/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offsetMs: 0 }),
    });
    assert.equal(noAdmin.status, 401);
    const wrongAdmin = await fetch(`${base}/api/admin/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'nope' },
      body: JSON.stringify({ offsetMs: 0 }),
    });
    assert.equal(wrongAdmin.status, 401);
    const disabled = await fetch(`${disabledBase}/api/admin/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'admin-secret' },
      body: JSON.stringify({ offsetMs: 0 }),
    });
    assert.equal(disabled.status, 403);

    const offsetMs = event.checkinCutoffAt - ctx.clock.now + 1000;
    const clockRes = await fetch(`${base}/api/admin/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'admin-secret' },
      body: JSON.stringify({ offsetMs }),
    });
    assert.equal(clockRes.status, 200);
    const clockBody = (await clockRes.json()) as { now: number; offsetMs: number };
    assert.equal(clockBody.offsetMs, offsetMs);
    assert.ok(clockBody.now >= event.checkinCutoffAt);
    assert.ok(ctx.service.currentNow() >= event.checkinCutoffAt);

    const settleRes = await fetch(`${base}/api/events/${event.id}/settle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}` },
      body: '{}',
    });
    assert.equal(settleRes.status, 200);
    const settled = (await settleRes.json()) as { event: { status: string } };
    assert.equal(settled.event.status, 'settled');
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await new Promise<void>((resolve) => {
      disabledServer.close(() => resolve());
      disabledServer.closeAllConnections?.();
    });
    ctx.db.close();
  }
});

test('C4: {force:true} without host token cannot bypass early-cancel deadline; host token can', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service);
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const now = ctx.clock.now;
    const { event, hostToken } = await createBasicEvent(ctx, {
      startsAt: now + 60 * 60 * 1000,
      checkinCutoffAt: now + 2 * 60 * 60 * 1000,
      earlyCancelDeadlineAt: now + 1000,
    });
    const rsvpRes = await rsvpAuto(ctx, event.id, 'a');
    ctx.clock.now = event.earlyCancelDeadlineAt + 1;

    const unauthForce = await fetch(`${base}/api/rsvps/${rsvpRes.rsvp.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true, rsvpSecret: rsvpRes.rsvpSecret }),
    });
    assert.equal(unauthForce.status, 400);
    const unauthForceBody = (await unauthForce.json()) as { code: string };
    assert.equal(unauthForceBody.code, 'EARLY_CANCEL_DEADLINE_PASSED');

    const hostForce = await fetch(`${base}/api/rsvps/${rsvpRes.rsvp.id}/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(hostForce.status, 200);
    const hostForceBody = (await hostForce.json()) as { rsvp: { status: string } };
    assert.equal(hostForceBody.rsvp.status, 'cancelled_early');
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    ctx.db.close();
  }
});

test('C5: 5 concurrent RSVPs against capacity 1 produce exactly one seat, rest waitlisted, no duplicates', async () => {
  const ctx = createContext();
  try {
    ctx.fiber.createHoldDelayMs = 40;
    const { event } = await createBasicEvent(ctx, { capacity: 1, stakeShannons: '1000' });
    const people = Array.from({ length: 5 }, (_, index) => ({
      attendeeId: `person_${index}`,
      attendeeName: `Person ${index}`,
      attendeePubkey: makePubkey(10 + index),
      attendeeCkbAddress: `ckt1p${index}`,
    }));
    const results = await Promise.allSettled(
      people.map((person) => ctx.service.rsvpForEvent({ eventId: event.id, ...person })),
    );
    for (const result of results) {
      assert.equal(result.status, 'fulfilled');
    }
    const statuses = results
      .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<TurnupService['rsvpForEvent']>>> => r.status === 'fulfilled')
      .map((r) => r.value.rsvp.status);
    assert.equal(statuses.filter((s) => s === 'pending_hold').length, 1);
    assert.equal(statuses.filter((s) => s === 'waitlisted').length, 4);
    const rows = ctx.db.listRsvpsByEvent(event.id);
    assert.equal(rows.length, 5);
    assert.equal(new Set(rows.filter((r) => r.status !== 'waitlisted').map((r) => r.attendeePubkey)).size, 1);
    assert.equal(ctx.fiber.holdInvoiceCount, 1);

    // Concurrent duplicate pubkey must yield only one active RSVP
    const { event: dupEvent } = await createBasicEvent(ctx, { capacity: 3, stakeShannons: '1000' });
    const dupResults = await Promise.allSettled([
      ctx.service.rsvpForEvent({ eventId: dupEvent.id, ...attendee('a') }),
      ctx.service.rsvpForEvent({ eventId: dupEvent.id, ...attendee('a') }),
    ]);
    const fulfilled = dupResults.filter((r) => r.status === 'fulfilled');
    const rejected = dupResults.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(ctx.db.listRsvpsByEvent(dupEvent.id).length, 1);
  } finally {
    ctx.db.close();
  }
});

test('C6: settlement failure mid-stream resumes cleanly without double payouts or reputation increments; failed payout retries once', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      splitMode: 'attendee_pool',
    });
    const aliceRes = await rsvpAuto(ctx, event.id, 'a');
    await rsvpAuto(ctx, event.id, 'b');
    await checkInViaDoor(ctx, event.id, 'alice', aliceRes.rsvpSecret);
    ctx.ckb.failNextFinalizeCount = 1;
    await assert.rejects(
      () => settleAtCutoff(ctx, event.id),
      (err: unknown) => err instanceof TurnupError && err.code === 'SETTLEMENT_FINALIZE_FAILED',
    );
    let raw = ctx.db.getEvent(event.id)!;
    assert.equal(raw.status, 'settling');
    assert.equal(raw.settlementPhase, 'anchoring_proof');
    assert.equal(ctx.fiber.payoutsSent.length, 1);
    assert.equal(ctx.db.listPayoutsByEvent(event.id).length, 1);
    assert.equal(ctx.service.getReputation('alice').attendedCount, 1);
    assert.equal(ctx.service.getReputation('bob').noShowCount, 1);

    const resumed = await ctx.service.resumeSettlement(event.id);
    assert.equal(resumed.event.status, 'settled');
    assert.equal(resumed.event.settlementPhase, 'settled');
    assert.equal(ctx.fiber.payoutsSent.length, 1);
    assert.equal(ctx.db.listPayoutsByEvent(event.id).length, 1);
    assert.equal(ctx.service.getReputation('alice').attendedCount, 1);
    assert.equal(ctx.service.getReputation('alice').totalEarnedShannons, '1000');
    assert.equal(ctx.service.getReputation('bob').noShowCount, 1);
    assert.equal(resumed.event.totalDistributedShannons, '1000');

    // Retrying on an already-settled event is idempotent
    const again = await ctx.service.resumeSettlement(event.id);
    assert.equal(again.event.status, 'settled');
    assert.equal(ctx.fiber.payoutsSent.length, 1);
  } finally {
    ctx.db.close();
  }

  // Per-payout failure is caught, visible, and retryable once
  const ctx2 = createContext();
  try {
    const { event } = await createBasicEvent(ctx2, {
      capacity: 2,
      stakeShannons: '1000',
      splitMode: 'attendee_pool',
    });
    const aliceRes = await rsvpAuto(ctx2, event.id, 'a');
    await rsvpAuto(ctx2, event.id, 'b');
    await checkInViaDoor(ctx2, event.id, 'alice', aliceRes.rsvpSecret);
    ctx2.fiber.payoutFailurePubkeys.add(A_PUBKEY);
    const settled = await settleAtCutoff(ctx2, event.id);
    assert.equal(settled.event.status, 'settled');
    assert.equal(settled.event.totalDistributedShannons, '0');
    const failedPayout = settled.payouts[0]!;
    assert.equal(failedPayout.status, 'failed');
    assert.match(failedPayout.error ?? '', /No route/);
    const kinds = ctx2.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('payout_failed'));
    assert.equal(ctx2.fiber.payoutsSent.length, 1);

    const retried = await ctx2.service.retryPayout(failedPayout.id);
    assert.equal(retried.status, 'success');
    assert.equal(ctx2.fiber.payoutsSent.length, 2);
    assert.equal(ctx2.db.getEvent(event.id)!.totalDistributedShannons, '1000');
    const aliceRsvp = ctx2.db.listRsvpsByEvent(event.id).find((r) => r.attendeeId === 'alice')!;
    assert.equal(aliceRsvp.payoutReceivedShannons, '1000');
    assert.equal(ctx2.service.getReputation(A_PUBKEY).totalEarnedShannons, '1000');

    // Retrying a successful payout does not send again
    const repeat = await ctx2.service.retryPayout(failedPayout.id);
    assert.equal(repeat.status, 'success');
    assert.equal(ctx2.fiber.payoutsSent.length, 2);
  } finally {
    ctx2.db.close();
  }
});

test('C8: Mallory cannot spoof Alice VIP tier by reusing attendeeId with her own pubkey', async () => {
  const ctx = createContext();
  try {
    for (let i = 0; i < 5; i++) {
      const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: `A${i}` });
      const res = await rsvpAuto(ctx, event.id, 'a');
      await checkInViaDoor(ctx, event.id, 'alice', res.rsvpSecret);
      await settleAtCutoff(ctx, event.id);
    }
    assert.equal(ctx.service.getReputation(A_PUBKEY).tier, 'vip');

    const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'Spoof Night' });
    const malloryRes = await ctx.service.rsvpForEvent({
      eventId: event.id,
      attendeeId: 'alice',
      attendeeName: 'Mallory',
      attendeePubkey: M_PUBKEY,
      attendeeCkbAddress: 'ckt1mallory',
      demoAdminVerified: true,
      autoPayFromNodeId: 'node_m1',
    });
    assert.equal(malloryRes.rsvp.status, 'held');
    assert.equal(malloryRes.rsvp.reputationTier, 'standard');
    assert.equal(malloryRes.rsvp.stakeMultiplier, 1);
    assert.equal(malloryRes.rsvp.requiredStakeShannons, '1000');
    assert.ok(malloryRes.rsvp.paymentHash);
    assert.equal(ctx.service.getReputation(M_PUBKEY).tier, 'standard');

    await settleAtCutoff(ctx, event.id);
    const malloryRep = ctx.service.getReputation(M_PUBKEY);
    assert.equal(malloryRep.noShowCount, 1);
    const aliceRep = ctx.service.getReputation(A_PUBKEY);
    assert.equal(aliceRep.attendedCount, 5);
    assert.equal(aliceRep.noShowCount, 0);
    assert.equal(aliceRep.tier, 'vip');
  } finally {
    ctx.db.close();
  }
});

test('C9: unpaid pending_hold expires at holdDeadlineAt, cancels invoice, promotes waitlist', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 1, stakeShannons: '1000' });
    const aliceRes = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('a') });
    const alice = aliceRes.rsvp;
    assert.equal(alice.status, 'pending_hold');
    assert.ok(alice.holdDeadlineAt);
    assert.ok(alice.paymentHash);

    const bobRes = await ctx.service.rsvpForEvent({ eventId: event.id, ...attendee('b') });
    assert.equal(bobRes.rsvp.status, 'waitlisted');
    assert.equal(bobRes.rsvp.waitlistPosition, 1);
    const bobSecretHashBefore = ctx.db.getRsvp(bobRes.rsvp.id)!.rsvpSecretHash;

    ctx.clock.now = alice.holdDeadlineAt! + 1;
    const swept = await ctx.service.sweepExpiredHolds(event.id);
    assert.deepEqual(swept.expiredRsvpIds, [alice.id]);
    assert.equal(swept.promoted.length, 1);
    assert.deepEqual(ctx.fiber.cancelCalls, [alice.paymentHash]);
    assert.equal(ctx.fiber.invoices.get(alice.paymentHash!)?.status, 'Cancelled');
    assert.equal(ctx.db.getRsvp(alice.id)!.status, 'expired');

    const bob = ctx.db.getRsvp(bobRes.rsvp.id)!;
    assert.equal(bob.status, 'pending_hold');
    assert.equal(bob.waitlistPosition, null);
    assert.ok(bob.paymentHash);
    assert.notEqual(bob.paymentHash, alice.paymentHash);
    assert.equal(bob.holdDeadlineAt, ctx.clock.now + DEFAULT_HOLD_PAYMENT_WINDOW_MS);
    assert.equal(bob.rsvpSecretHash, bobSecretHashBefore);
    assert.equal(sha256Utf8(bobRes.rsvpSecret), bob.rsvpSecretHash);

    const details = ctx.service.getEventDetails(event.id);
    assert.equal(details.stats.occupiedSeats, 1);
    assert.equal(details.stats.pendingHoldCount, 1);
    const kinds = ctx.service.getRecentTelemetry(100).map((t) => t.kind);
    assert.ok(kinds.includes('hold_expired'));
    assert.ok(kinds.includes('rsvp_waitlist_promoted'));
  } finally {
    ctx.db.close();
  }
});

test('C10: restarting runtime on same SQLite file restores simulated Fiber + offline CKB state and settles held RSVP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turnup-c10-'));
  const dbPath = join(dir, 'turnup.db');
  let rt1: ReturnType<typeof createTurnupRuntime> | null = null;
  let rt2: ReturnType<typeof createTurnupRuntime> | null = null;
  try {
    rt1 = createTurnupRuntime({
      dbPath,
      simulatedFiberOptions: { currency: 'Fibt' },
      ckbOptions: { mode: 'offline' },
      holdSweepIntervalMs: 60_000,
    });
    const host = rt1.fiber.getParticipants().find((p) => p.role === 'host')!;
    const alice = rt1.fiber.getParticipants().find((p) => p.id === 'alice')!;
    const created = await rt1.service.createEvent({
      title: 'Restart Night',
      venue: 'Hall',
      hostId: host.id,
      hostName: host.name,
      hostPubkey: host.pubkey,
      capacity: 2,
      stakeShannons: '100000000',
      splitMode: 'attendee_pool',
    });
    const eventId = created.event.id;
    const rsvpRes = await rt1.service.rsvpForEvent({
      eventId,
      attendeeId: alice.id,
      attendeeName: alice.name,
      attendeePubkey: alice.pubkey,
      attendeeCkbAddress: alice.ckbAddress,
      autoPayFromNodeId: 'alice',
    });
    assert.equal(rsvpRes.rsvp.status, 'held');
    const paymentHash = rsvpRes.rsvp.paymentHash!;
    await rt1.close();

    rt2 = createTurnupRuntime({
      dbPath,
      simulatedFiberOptions: { currency: 'Fibt' },
      ckbOptions: { mode: 'offline' },
      holdSweepIntervalMs: 60_000,
    });
    assert.equal(await rt2.fiber.getInvoiceStatus(paymentHash), 'Received');
    const event = rt2.service.getEvent(eventId)!;
    rt2.service.setClockOffset(event.checkinCutoffAt - Date.now() + 1000);
    const settled = await rt2.service.closeAndSettleEvent(eventId);
    assert.equal(settled.event.status, 'settled');
    assert.ok(settled.event.ckbSettleTxHash);
    assert.equal(settled.event.totalForfeitedShannons, '100000000');
    const aliceRsvp = settled.rsvps.find((r) => r.attendeeId === 'alice');
    assert.equal(aliceRsvp?.status, 'no_show_settled');
    await rt2.close();
    rt2 = null;
  } finally {
    if (rt1) await rt1.close().catch(() => {});
    if (rt2) await rt2.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Round 2 Confirming Review Regressions (B1, B2, B3)
// ============================================================================

test('B1: public autoPayFromNodeId is blocked and demo node cannot pay for another pubkey', async () => {
  const ctx = createContext();
  const prodServer = createTurnupHttpServer(ctx.service, { demoMode: false });
  const demoServer = createTurnupHttpServer(ctx.service, {
    demoMode: true,
    adminToken: 'b1-admin-token',
  });
  try {
    await new Promise<void>((resolve) => prodServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => demoServer.listen(0, '127.0.0.1', () => resolve()));
    const prodBase = `http://127.0.0.1:${(prodServer.address() as AddressInfo).port}`;
    const demoBase = `http://127.0.0.1:${(demoServer.address() as AddressInfo).port}`;
    const { event } = await createBasicEvent(ctx, { capacity: 3, stakeShannons: '1000' });

    // Non-demo server rejects autoPayFromNodeId with 403
    const prodAttempt = await fetch(`${prodBase}/api/events/${event.id}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...attendee('b'), autoPayFromNodeId: 'node_b1' }),
    });
    assert.equal(prodAttempt.status, 403);

    // Demo server without admin token rejects autoPayFromNodeId with 401
    const unauthDemo = await fetch(`${demoBase}/api/events/${event.id}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...attendee('b'), autoPayFromNodeId: 'node_b1' }),
    });
    assert.equal(unauthDemo.status, 401);

    // Even with admin token, trying to spend Bob's node for Mallory's pubkey fails with 403
    const mismatchAttempt = await fetch(`${demoBase}/api/events/${event.id}/rsvp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': 'b1-admin-token',
      },
      body: JSON.stringify({ ...attendee('m'), autoPayFromNodeId: 'node_b1' }),
    });
    assert.equal(mismatchAttempt.status, 403);
    assert.equal(ctx.fiber.holdInvoiceCount, 0);
  } finally {
    await new Promise<void>((resolve) => {
      prodServer.close(() => resolve());
      prodServer.closeAllConnections?.();
    });
    await new Promise<void>((resolve) => {
      demoServer.close(() => resolve());
      demoServer.closeAllConnections?.();
    });
    ctx.db.close();
  }
});

test('B2: Mallory cannot spoof Alice VIP pubkey without Alice identityToken; Alice stays unblocked', async () => {
  const ctx = createContext();
  try {
    // First RSVP issues Alice her one-time identityToken
    let aliceIdentityToken: string | undefined;
    for (let i = 0; i < 5; i++) {
      const { event } = await createBasicEvent(ctx, {
        capacity: 2,
        stakeShannons: '1000',
        title: `VIP Build ${i}`,
      });
      const res = await ctx.service.rsvpForEvent({
        eventId: event.id,
        ...attendee('a'),
        identityToken: aliceIdentityToken,
        demoAdminVerified: true,
        autoPayFromNodeId: 'node_a1',
      });
      if (i === 0) {
        assert.ok(res.identityToken);
        aliceIdentityToken = res.identityToken;
      }
      await checkInViaDoor(ctx, event.id, 'alice', res.rsvpSecret);
      await settleAtCutoff(ctx, event.id);
    }
    assert.equal(ctx.service.getReputation(A_PUBKEY).tier, 'vip');

    const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', title: 'VIP Event' });

    // Mallory tries to RSVP using Alice's VIP pubkey without Alice's identityToken -> 403
    await assert.rejects(
      () =>
        ctx.service.rsvpForEvent({
          eventId: event.id,
          attendeeId: 'mallory',
          attendeeName: 'Mallory',
          attendeePubkey: A_PUBKEY,
          attendeeCkbAddress: 'ckt1mallory',
        }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 403 && err.code === 'PUBKEY_OWNERSHIP_REQUIRED',
    );

    // Alice proves ownership with her identityToken and gets her 0x VIP seat cleanly
    const aliceVip = await ctx.service.rsvpForEvent({
      eventId: event.id,
      ...attendee('a'),
      identityToken: aliceIdentityToken,
    });
    assert.equal(aliceVip.rsvp.status, 'vip_confirmed');
    assert.equal(aliceVip.rsvp.requiredStakeShannons, '0');
  } finally {
    ctx.db.close();
  }
});

test('B3: payout deliver-then-throw and throw-before-dispatch never double-pay on retry', async () => {
  const ctx = createContext();
  try {
    // Part 1: Payment is dispatched & delivered, then poll throws -> status stays inflight with hash;
    // retryPayout checks getPaymentStatus(hash) and confirms Success WITHOUT re-sending!
    const { event: e1 } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      splitMode: 'attendee_pool',
    });
    const alice1 = await rsvpAuto(ctx, e1.id, 'a');
    await rsvpAuto(ctx, e1.id, 'b');
    await checkInViaDoor(ctx, e1.id, 'alice', alice1.rsvpSecret);

    ctx.fiber.deliverThenThrowPubkeys.add(A_PUBKEY);
    await settleAtCutoff(ctx, e1.id);

    const p1 = ctx.db.listPayoutsByEvent(e1.id)[0]!;
    assert.equal(p1.status, 'inflight');
    assert.ok(p1.paymentHash);
    assert.equal(ctx.fiber.payoutsSent.length, 1);

    const confirmed = await ctx.service.retryPayout(p1.id);
    assert.equal(confirmed.status, 'success');
    // Still only 1 sendPayout call ever made!
    assert.equal(ctx.fiber.payoutsSent.length, 1);

    // Part 2: Transport drops BEFORE hash is returned -> payout stays inflight with null hash;
    // retryPayout refuses blind double-send (409 PAYOUT_OUTCOME_UNKNOWN) unless confirmResend=true
    const { event: e2 } = await createBasicEvent(ctx, {
      capacity: 2,
      stakeShannons: '1000',
      splitMode: 'attendee_pool',
      title: 'Drop Before Dispatch',
    });
    const alice2 = await rsvpAuto(ctx, e2.id, 'a');
    await rsvpAuto(ctx, e2.id, 'b');
    await checkInViaDoor(ctx, e2.id, 'alice', alice2.rsvpSecret);

    ctx.fiber.throwBeforeDispatchPubkeys.add(A_PUBKEY);
    await settleAtCutoff(ctx, e2.id);

    const p2 = ctx.db.listPayoutsByEvent(e2.id)[0]!;
    assert.equal(p2.status, 'inflight');
    assert.equal(p2.paymentHash, null);
    assert.equal(ctx.fiber.payoutsSent.length, 2);

    await assert.rejects(
      () => ctx.service.retryPayout(p2.id),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 409 && err.code === 'PAYOUT_OUTCOME_UNKNOWN',
    );
    assert.equal(ctx.fiber.payoutsSent.length, 2);

    // Explicit host confirmResend after checking node logs succeeds once
    const resent = await ctx.service.retryPayout(p2.id, { confirmResend: true });
    assert.equal(resent.status, 'success');
    assert.equal(ctx.fiber.payoutsSent.length, 3);
  } finally {
    ctx.db.close();
  }
});

test('HTTP sponsor/fund payerNodeId requires demoMode + adminToken, and checkin accepts X-Rsvp-Secret header', async () => {
  const ctx = createContext();
  const nonDemoServer = createTurnupHttpServer(ctx.service, { demoMode: false });
  const demoServer = createTurnupHttpServer(ctx.service, {
    demoMode: true,
    adminToken: 'admin-secret-xyz',
  });
  try {
    await new Promise<void>((resolve) => nonDemoServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => demoServer.listen(0, '127.0.0.1', () => resolve()));
    const nonDemoBase = `http://127.0.0.1:${(nonDemoServer.address() as AddressInfo).port}`;
    const demoBase = `http://127.0.0.1:${(demoServer.address() as AddressInfo).port}`;

    const { event, hostToken, kioskToken } = await createBasicEvent(ctx, {
      splitMode: 'sponsor_boosted',
      sponsorPoolShannons: '500',
      stakeShannons: '100',
      capacity: 2,
    });

    // Non-demo server blocks payerNodeId even with valid hostToken
    const nonDemoRes = await fetch(`${nonDemoBase}/api/events/${event.id}/sponsor/fund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': hostToken },
      body: JSON.stringify({ payerNodeId: 'alice' }),
    });
    assert.equal(nonDemoRes.status, 403);

    // Demo server blocks payerNodeId without admin token
    const noAdminRes = await fetch(`${demoBase}/api/events/${event.id}/sponsor/fund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': hostToken },
      body: JSON.stringify({ payerNodeId: 'alice' }),
    });
    assert.equal(noAdminRes.status, 401);

    // Demo server allows payerNodeId with hostToken + adminToken
    const okSponsorRes = await fetch(`${demoBase}/api/events/${event.id}/sponsor/fund`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Host-Token': hostToken,
        'X-Admin-Token': 'admin-secret-xyz',
      },
      body: JSON.stringify({ payerNodeId: 'host' }),
    });
    assert.equal(okSponsorRes.status, 200);
    const sponsorJson = (await okSponsorRes.json()) as { funded: boolean };
    assert.equal(sponsorJson.funded, true);

    // Check-in accepts X-Rsvp-Secret header (not only body.rsvpSecret)
    const aliceRsvp = await rsvpAuto(ctx, event.id, 'a');
    ctx.clock.now = event.startsAt;
    const qrRes = await fetch(`${demoBase}/api/events/${event.id}/qr`, {
      headers: { 'X-Kiosk-Token': kioskToken },
    });
    const qrJson = (await qrRes.json()) as { qr: { token: string } };
    const checkinRes = await fetch(`${demoBase}/api/events/${event.id}/checkin`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Rsvp-Secret': aliceRsvp.rsvpSecret,
      },
      body: JSON.stringify({
        rsvpId: aliceRsvp.rsvp.id,
        qrToken: qrJson.qr.token,
      }),
    });
    assert.equal(checkinRes.status, 200);
    const checkinJson = (await checkinRes.json()) as { rsvp: { status: string } };
    assert.equal(checkinJson.rsvp.status, 'checked_in');
  } finally {
    await new Promise<void>((resolve) => {
      nonDemoServer.close(() => resolve());
      nonDemoServer.closeAllConnections?.();
    });
    await new Promise<void>((resolve) => {
      demoServer.close(() => resolve());
      demoServer.closeAllConnections?.();
    });
    ctx.db.close();
  }
});

test('H1: stale paymentHash cleared on payout retry so throw-before-dispatch refuses silent 3rd send', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 2, stakeShannons: '1000', splitMode: 'attendee_pool' });
    const alice = await rsvpAuto(ctx, event.id, 'a');
    await rsvpAuto(ctx, event.id, 'b');
    await checkInViaDoor(ctx, event.id, 'alice', alice.rsvpSecret);

    // Attempt 1 fails with a recorded failed paymentHash.
    ctx.fiber.payoutFailurePubkeys.add(A_PUBKEY);
    await settleAtCutoff(ctx, event.id);
    const pAfter1 = ctx.db.listPayoutsByEvent(event.id)[0]!;
    assert.equal(pAfter1.status, 'failed');
    assert.ok(pAfter1.paymentHash);
    assert.equal(ctx.fiber.payoutsSent.length, 1);

    // Attempt 2 throws BEFORE onDispatched -> paymentHash must be cleared to null and status inflight.
    ctx.fiber.throwBeforeDispatchPubkeys.add(A_PUBKEY);
    const pAfter2 = await ctx.service.retryPayout(pAfter1.id);
    assert.equal(pAfter2.status, 'inflight');
    assert.equal(pAfter2.paymentHash, null);
    assert.equal(ctx.fiber.payoutsSent.length, 2);

    // Attempt 3 without confirmResend must reject 409 PAYOUT_OUTCOME_UNKNOWN (not re-query stale hash 1).
    await assert.rejects(
      () => ctx.service.retryPayout(pAfter1.id),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 409 && err.code === 'PAYOUT_OUTCOME_UNKNOWN',
    );
    assert.equal(ctx.fiber.payoutsSent.length, 2);

    // Explicit confirmResend succeeds.
    const pAfter3 = await ctx.service.retryPayout(pAfter1.id, { confirmResend: true });
    assert.equal(pAfter3.status, 'success');
    assert.equal(ctx.fiber.payoutsSent.length, 3);
  } finally {
    ctx.db.close();
  }
});

test('H2/M2: two checked-in attendees with identical attendeeId but distinct pubkeys both receive payouts', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 3, stakeShannons: '1000', splitMode: 'attendee_pool' });
    const first = await ctx.service.rsvpForEvent({
      eventId: event.id, attendeeId: 'shared-handle', attendeeName: 'Alice One',
      attendeePubkey: A_PUBKEY, attendeeCkbAddress: 'ckt1alice',
      demoAdminVerified: true, autoPayFromNodeId: 'node_a1',
    });
    const second = await ctx.service.rsvpForEvent({
      eventId: event.id, attendeeId: 'shared-handle', attendeeName: 'Cara Two',
      attendeePubkey: C_PUBKEY, attendeeCkbAddress: 'ckt1cara',
      demoAdminVerified: true, autoPayFromNodeId: 'node_c1',
    });
    await rsvpAuto(ctx, event.id, 'b');

    ctx.clock.now = event.startsAt;
    const qr = ctx.service.getLiveDoorQr(event.id);
    await ctx.service.checkInAttendee({ eventId: event.id, rsvpId: first.rsvp.id, rsvpSecret: first.rsvpSecret, qrToken: qr.token });
    await ctx.service.checkInAttendee({ eventId: event.id, rsvpId: second.rsvp.id, rsvpSecret: second.rsvpSecret, qrToken: qr.token });

    const settled = await settleAtCutoff(ctx, event.id);
    const rewardPayouts = settled.payouts.filter((p) => p.reason === 'attendee_reward');
    assert.equal(rewardPayouts.length, 2);
    assert.deepEqual(
      rewardPayouts.map((p) => p.recipientPubkey).sort(),
      [A_PUBKEY.toLowerCase(), C_PUBKEY.toLowerCase()].sort(),
    );
    assert.ok(rewardPayouts.every((p) => p.status === 'success' && p.amountShannons === '500'));
    assert.equal(ctx.db.getRsvp(first.rsvp.id)?.payoutReceivedShannons, '500');
    assert.equal(ctx.db.getRsvp(second.rsvp.id)?.payoutReceivedShannons, '500');
  } finally {
    ctx.db.close();
  }
});

test('H3: failed first RSVP (HOLD_WINDOW_TOO_EARLY) does not persist identity_token_hash or lock out pubkey', async () => {
  const ctx = createContext();
  try {
    const farStarts = ctx.clock.now + 20 * 24 * 60 * 60 * 1000;
    const { event: farEvent } = await createBasicEvent(ctx, {
      title: 'Far Future', capacity: 2, stakeShannons: '1000',
      startsAt: farStarts, checkinCutoffAt: farStarts + 3600_000, earlyCancelDeadlineAt: farStarts,
    });
    await assert.rejects(
      () => ctx.service.rsvpForEvent({ eventId: farEvent.id, ...attendee('d') }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 400 && err.code === 'HOLD_WINDOW_TOO_EARLY',
    );
    assert.equal(ctx.db.getIdentityTokenHash(D_PUBKEY), null);
    assert.equal(ctx.db.getReputation(D_PUBKEY), null);

    const { event: nearEvent } = await createBasicEvent(ctx, { title: 'Near Event', capacity: 2, stakeShannons: '1000' });
    const okRsvp = await ctx.service.rsvpForEvent({ eventId: nearEvent.id, ...attendee('d') });
    assert.equal(okRsvp.rsvp.status, 'pending_hold');
    assert.ok(okRsvp.identityToken);
    assert.ok(ctx.db.getIdentityTokenHash(D_PUBKEY));
  } finally {
    ctx.db.close();
  }
});

test('M7: re-RSVP attributes payout to checked_in row and venue_recovery retry updates totalDistributedShannons', async () => {
  const ctx = createContext();
  try {
    const { event } = await createBasicEvent(ctx, { capacity: 3, stakeShannons: '1000', splitMode: 'attendee_pool' });
    const first = await rsvpAuto(ctx, event.id, 'a');
    await ctx.service.cancelRsvpEarly(first.rsvp.id, { rsvpSecret: first.rsvpSecret });
    const second = await ctx.service.rsvpForEvent({
      eventId: event.id, ...attendee('a'), identityToken: first.identityToken,
      demoAdminVerified: true, autoPayFromNodeId: 'node_a1',
    });
    await rsvpAuto(ctx, event.id, 'b');

    ctx.clock.now = event.startsAt;
    const qr = ctx.service.getLiveDoorQr(event.id);
    await ctx.service.checkInAttendee({ eventId: event.id, rsvpId: second.rsvp.id, rsvpSecret: second.rsvpSecret, qrToken: qr.token });
    await settleAtCutoff(ctx, event.id);

    assert.equal(ctx.db.getRsvp(first.rsvp.id)?.payoutReceivedShannons, '0');
    assert.equal(ctx.db.getRsvp(second.rsvp.id)?.payoutReceivedShannons, '1000');
    assert.equal(ctx.service.getReputation(A_PUBKEY).totalEarnedShannons, '1000');

    // Venue recovery payout failure + retry must update event.totalDistributedShannons.
    const { event: vrEvent } = await createBasicEvent(ctx, {
      title: 'Venue Recovery Retry', capacity: 2, stakeShannons: '1000', splitMode: 'venue_recovery',
    });
    await rsvpAuto(ctx, vrEvent.id, 'b');
    ctx.fiber.payoutFailurePubkeys.add(HOST_PUBKEY);
    const vrSettled = await settleAtCutoff(ctx, vrEvent.id);
    assert.equal(vrSettled.event.totalDistributedShannons, '0');
    const hostPayout = vrSettled.payouts.find((p) => p.reason === 'venue_recovery')!;
    assert.equal(hostPayout.status, 'failed');

    const retried = await ctx.service.retryPayout(hostPayout.id);
    assert.equal(retried.status, 'success');
    assert.equal(ctx.db.getEvent(vrEvent.id)?.totalDistributedShannons, '950');
  } finally {
    ctx.db.close();
  }
});

test('M1/M9/M6: telemetry redacts invoiceAddress and receiptSig, fundSponsorPool guards status, settlement credits paid sponsor, sweeper and cancelEvent stay safe on Fiber error', async () => {
  const ctx = createContext();
  try {
    const { event: spEvent } = await createBasicEvent(ctx, {
      title: 'Sponsor Guard', capacity: 2, stakeShannons: '1000',
      splitMode: 'sponsor_boosted', sponsorPoolShannons: '600',
    });
    const alice = await rsvpAuto(ctx, spEvent.id, 'a');
    await checkInViaDoor(ctx, spEvent.id, 'alice', alice.rsvpSecret);
    // Simulate sponsor paying the standard invoice externally without calling /sponsor/fund.
    await ctx.fiber.payStandardInvoiceFromNode({
      payerNodeId: 'host',
      invoiceAddress: spEvent.sponsorInvoiceAddress!,
      paymentHash: spEvent.sponsorPaymentHash!,
    });
    const settled = await settleAtCutoff(ctx, spEvent.id);
    assert.equal(settled.event.sponsorFundedShannons, '600');
    assert.equal(settled.event.totalDistributedShannons, '600');

    // fundSponsorPool rejects settled events with 409 EVENT_NOT_OPEN.
    await assert.rejects(
      () => ctx.service.fundSponsorPool(spEvent.id),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 409 && err.code === 'EVENT_NOT_OPEN',
    );

    // Public telemetry never exposes invoiceAddress or receiptSig.
    const allTelemetry = ctx.db.listRecentTelemetry(500);
    assert.ok(allTelemetry.length > 0);
    for (const tel of allTelemetry) {
      assert.equal('invoiceAddress' in tel.data, false, `telemetry ${tel.kind} leaked invoiceAddress`);
      assert.equal('receiptSig' in tel.data, false, `telemetry ${tel.kind} leaked receiptSig`);
    }

    // cancelEvent leaves RSVP untouched and does not mark cancelled when cancelHoldInvoice fails; retries cleanly.
    const { event: cancelEvt } = await createBasicEvent(ctx, { title: 'Cancel Retry', capacity: 2, stakeShannons: '1000' });
    const bob = await rsvpAuto(ctx, cancelEvt.id, 'b');
    const origCancel = ctx.fiber.cancelHoldInvoice.bind(ctx.fiber);
    let failOnce = true;
    ctx.fiber.cancelHoldInvoice = async (hash: Hex) => {
      if (failOnce) { failOnce = false; throw new Error('temporary rpc timeout'); }
      return origCancel(hash);
    };
    await assert.rejects(
      () => ctx.service.cancelEvent(cancelEvt.id),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 502 && err.code === 'HOLD_CANCEL_FAILED',
    );
    assert.equal(ctx.db.getEvent(cancelEvt.id)?.status, 'open');
    assert.equal(ctx.db.getRsvp(bob.rsvp.id)?.status, 'held');

    const cancelledOk = await ctx.service.cancelEvent(cancelEvt.id);
    assert.equal(cancelledOk.event.status, 'cancelled');
    assert.equal(ctx.db.getRsvp(bob.rsvp.id)?.status, 'cancelled_early');

    // sweeper leaves pending_hold untouched if getInvoiceStatus fails transiently, then expires on recovery.
    const { event: sweepEvt } = await createBasicEvent(ctx, { title: 'Sweep Retry', capacity: 2, stakeShannons: '1000' });
    const pending = await ctx.service.rsvpForEvent({ eventId: sweepEvt.id, ...attendee('d') });
    ctx.clock.now = (pending.rsvp.holdDeadlineAt ?? ctx.clock.now) + 1000;
    const origGetStatus = ctx.fiber.getInvoiceStatus.bind(ctx.fiber);
    let failStatusOnce = true;
    ctx.fiber.getInvoiceStatus = async (hash: Hex) => {
      if (failStatusOnce) { failStatusOnce = false; throw new Error('rpc unreachable'); }
      return origGetStatus(hash);
    };
    const sweep1 = await ctx.service.sweepExpiredHolds(sweepEvt.id);
    assert.equal(sweep1.expiredRsvpIds.length, 0);
    assert.equal(ctx.db.getRsvp(pending.rsvp.id)?.status, 'pending_hold');
    const sweep2 = await ctx.service.sweepExpiredHolds(sweepEvt.id);
    assert.deepEqual(sweep2.expiredRsvpIds, [pending.rsvp.id]);
    assert.equal(ctx.db.getRsvp(pending.rsvp.id)?.status, 'expired');

    // fundSponsorPool rejects cancelled sponsor_boosted event too.
    const { event: cancelSp } = await createBasicEvent(ctx, {
      title: 'Cancelled Sponsor', capacity: 2, stakeShannons: '1000',
      splitMode: 'sponsor_boosted', sponsorPoolShannons: '400',
    });
    await ctx.service.cancelEvent(cancelSp.id);
    await assert.rejects(
      () => ctx.service.fundSponsorPool(cancelSp.id),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 409 && err.code === 'EVENT_NOT_OPEN',
    );

    // Non-integer timestamps rejected with 400 VALIDATION_ERROR.
    await assert.rejects(
      () => createBasicEvent(ctx, { startsAt: ctx.clock.now + 1000.5 }),
      (err: unknown) => err instanceof TurnupError && err.statusCode === 400 && err.code === 'VALIDATION_ERROR',
    );
  } finally {
    ctx.db.close();
  }
});

test('Auth/Runtime hardening: admin rejects ?token= query param and runtime rejects fiber mode mismatch', async () => {
  const ctx = createContext();
  const server = createTurnupHttpServer(ctx.service, { demoMode: true, adminToken: 'strict-admin-tok' });
  const dir = mkdtempSync(join(tmpdir(), 'turnup-mode-'));
  const dbPath = join(dir, 'turnup.db');
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // Query ?token= must NOT authenticate admin endpoints.
    const queryAttempt = await fetch(`${base}/api/admin/clock?token=strict-admin-tok`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offsetMs: 1000 }),
    });
    assert.equal(queryAttempt.status, 401);

    // Header X-Admin-Token succeeds.
    const headerAttempt = await fetch(`${base}/api/admin/clock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'strict-admin-tok' },
      body: JSON.stringify({ offsetMs: 1000 }),
    });
    assert.equal(headerAttempt.status, 200);

    // Runtime fails fast if DB has simulated events and restarts in live mode.
    const rt1 = createTurnupRuntime({
      dbPath, simulatedFiberOptions: { currency: 'Fibt' }, ckbOptions: { mode: 'offline' }, holdSweepIntervalMs: 60_000,
    });
    const host = rt1.fiber.getParticipants().find((p) => p.role === 'host')!;
    await rt1.service.createEvent({
      title: 'Mode Guard', venue: 'Lab', hostId: host.id, hostName: host.name, hostPubkey: host.pubkey,
      capacity: 2, stakeShannons: '100000000', splitMode: 'attendee_pool',
    });
    await rt1.close();

    const fakeLiveFiber = { ...ctx.fiber, mode: 'live' as const } as unknown as FiberEngine;
    assert.throws(
      () => createTurnupRuntime({ dbPath, fiber: fakeLiveFiber, ckbOptions: { mode: 'offline' }, holdSweepIntervalMs: 60_000 }),
      /Fiber mode/i,
    );
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Public sandbox endpoints are gated by publicSandbox and enforce secret and host auth', async () => {
  const disabledCtx = createContext();
  const enabledCtx = createContext();
  const disabledServer = createTurnupHttpServer(disabledCtx.service, {
    demoMode: false,
    publicSandbox: false,
  });
  const enabledServer = createTurnupHttpServer(enabledCtx.service, {
    demoMode: false,
    publicSandbox: true,
  });
  try {
    await new Promise<void>((resolve) => disabledServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => enabledServer.listen(0, '127.0.0.1', () => resolve()));
    const disabledBase = `http://127.0.0.1:${(disabledServer.address() as AddressInfo).port}`;
    const enabledBase = `http://127.0.0.1:${(enabledServer.address() as AddressInfo).port}`;

    const disabledEvent = await createBasicEvent(disabledCtx, {
      splitMode: 'sponsor_boosted',
      sponsorPoolShannons: '500',
    });
    const disabledHealth = (await (await fetch(`${disabledBase}/api/health`)).json()) as {
      publicSandbox: boolean;
    };
    assert.equal(disabledHealth.publicSandbox, false);

    const disabledPay = await fetch(`${disabledBase}/api/rsvps/rsvp_x/sandbox-pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rsvpSecret: 'secret' }),
    });
    assert.equal(disabledPay.status, 403);
    assert.equal(((await disabledPay.json()) as { code: string }).code, 'SANDBOX_DISABLED');

    const disabledClose = await fetch(`${disabledBase}/api/events/${disabledEvent.event.id}/sandbox-close-doors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': disabledEvent.hostToken },
      body: '{}',
    });
    assert.equal(disabledClose.status, 403);
    assert.equal(((await disabledClose.json()) as { code: string }).code, 'SANDBOX_DISABLED');

    const disabledFund = await fetch(`${disabledBase}/api/events/${disabledEvent.event.id}/sponsor/fund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': disabledEvent.hostToken },
      body: JSON.stringify({ sandboxPay: true }),
    });
    assert.equal(disabledFund.status, 403);
    assert.equal(((await disabledFund.json()) as { code: string }).code, 'SANDBOX_DISABLED');

    const enabledHealth = (await (await fetch(`${enabledBase}/api/health`)).json()) as {
      publicSandbox: boolean;
    };
    assert.equal(enabledHealth.publicSandbox, true);

    const now = enabledCtx.clock.now;
    const createRes = await fetch(`${enabledBase}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Sandbox Night',
        venue: 'Test Hall',
        hostPubkey: HOST_PUBKEY,
        capacity: 4,
        stakeShannons: '1000',
        splitMode: 'attendee_pool',
        startsAt: now - 60_000,
        checkinCutoffAt: now + 2 * 60 * 60 * 1000,
        earlyCancelDeadlineAt: now + 30 * 60 * 1000,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      event: { id: string; checkinCutoffAt: number };
      hostToken: string;
    };

    const rsvpRes = await fetch(`${enabledBase}/api/events/${created.event.id}/rsvp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(attendee('a')),
    });
    assert.equal(rsvpRes.status, 201);
    const rsvpBody = (await rsvpRes.json()) as {
      rsvp: { id: string; status: string; invoiceAddress: string | null };
      rsvpSecret: string;
    };
    assert.equal(rsvpBody.rsvp.status, 'pending_hold');
    assert.ok(rsvpBody.rsvp.invoiceAddress);

    const noSecretPay = await fetch(`${enabledBase}/api/rsvps/${rsvpBody.rsvp.id}/sandbox-pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noSecretPay.status, 401);

    const wrongSecretPay = await fetch(`${enabledBase}/api/rsvps/${rsvpBody.rsvp.id}/sandbox-pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rsvpSecret: 'wrong-secret' }),
    });
    assert.equal(wrongSecretPay.status, 401);

    const paidRes = await fetch(`${enabledBase}/api/rsvps/${rsvpBody.rsvp.id}/sandbox-pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Rsvp-Secret': rsvpBody.rsvpSecret },
      body: '{}',
    });
    assert.equal(paidRes.status, 200);
    const paidBody = (await paidRes.json()) as { rsvp: { status: string; invoiceStatus: string | null } };
    assert.equal(paidBody.rsvp.status, 'held');
    assert.equal(paidBody.rsvp.invoiceStatus, 'Received');

    const noHostClose = await fetch(`${enabledBase}/api/events/${created.event.id}/sandbox-close-doors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noHostClose.status, 401);

    const closeRes = await fetch(`${enabledBase}/api/events/${created.event.id}/sandbox-close-doors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': created.hostToken },
      body: '{}',
    });
    assert.equal(closeRes.status, 200);
    const closeBody = (await closeRes.json()) as { ok: boolean; offsetMs: number; now: number };
    assert.equal(closeBody.ok, true);
    assert.ok(closeBody.now > created.event.checkinCutoffAt);
    assert.equal(enabledCtx.service.getEventDetails(created.event.id).event.phase, 'cutoff_passed');

    const sponsorEvent = await createBasicEvent(enabledCtx, {
      splitMode: 'sponsor_boosted',
      sponsorPoolShannons: '500',
    });
    const fundRes = await fetch(`${enabledBase}/api/events/${sponsorEvent.event.id}/sponsor/fund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': sponsorEvent.hostToken },
      body: JSON.stringify({ sandboxPay: true }),
    });
    assert.equal(fundRes.status, 200);
    assert.equal(((await fundRes.json()) as { funded: boolean }).funded, true);
  } finally {
    await new Promise<void>((resolve) => {
      disabledServer.close(() => resolve());
      disabledServer.closeAllConnections?.();
    });
    await new Promise<void>((resolve) => {
      enabledServer.close(() => resolve());
      enabledServer.closeAllConnections?.();
    });
    disabledCtx.db.close();
    enabledCtx.db.close();
  }
});
