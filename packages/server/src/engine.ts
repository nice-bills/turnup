import { randomUUID } from 'node:crypto';
import {
  PROTOCOL_FEE_BPS,
  computeAttendanceMerkleRoot,
  computeReputationTier,
  generateRotatingQr,
  randomHex32,
  signCheckinReceipt,
  verifyRotatingQr,
} from '@turnup/shared';
import type {
  CkbClient,
  EventStatus,
  FiberEngine,
  Hex,
  PayoutRecord,
  PublicRsvpRecord,
  ReputationRecord,
  RsvpRecord,
  RsvpStatus,
  SplitMode,
  TelemetryEvent,
  TurnupEvent,
} from '@turnup/shared';
import { TurnupDatabase } from './db.js';

export class TurnupError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'TurnupError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface TurnupServiceOptions {
  db: TurnupDatabase;
  fiber: FiberEngine;
  ckb: CkbClient;
  now?: () => number;
}

export interface CreateEventInput {
  title: string;
  description?: string;
  venue: string;
  hostId?: string;
  hostName?: string;
  hostPubkey: Hex;
  capacity: number;
  stakeShannons: string | bigint;
  sponsorPoolShannons?: string | bigint;
  splitMode: SplitMode;
  startsAt?: number;
  checkinCutoffAt?: number;
  earlyCancelDeadlineAt?: number;
}

export interface RsvpForEventInput {
  eventId: string;
  attendeeId: string;
  attendeeName: string;
  attendeePubkey: Hex;
  attendeeCkbAddress: string;
  autoPayFromNodeId?: string;
}

export interface CheckInAttendeeInput {
  eventId: string;
  attendeeId: string;
  qrToken: string;
  nowMs?: number;
}

export interface CancelRsvpOptions {
  force?: boolean;
  nowMs?: number;
}

export interface SettleEventOptions {
  nowMs?: number;
}

export interface EventStats {
  capacity: number;
  occupiedSeats: number;
  remainingSeats: number;
  checkedInCount: number;
  heldCount: number;
  pendingHoldCount: number;
  vipConfirmedCount: number;
  waitlistedCount: number;
  cancelledEarlyCount: number;
  noShowCount: number;
  expiredCount: number;
  totalForfeitedShannons: string;
  totalDistributedShannons: string;
  protocolFeeShannons: string;
}

export type PublicTurnupEvent = Omit<TurnupEvent, 'qrSecret'>;

export interface EventDetails {
  event: PublicTurnupEvent;
  rsvps: PublicRsvpRecord[];
  payouts: PayoutRecord[];
  stats: EventStats;
}

export interface CancelRsvpResult {
  rsvp: PublicRsvpRecord;
  promoted: PublicRsvpRecord | null;
}

export interface CheckInResult {
  rsvp: PublicRsvpRecord;
  event: PublicTurnupEvent;
  receiptSig: Hex;
}

export type TelemetryListener = (event: TelemetryEvent) => void;

const ACTIVE_SEAT_STATUSES: RsvpStatus[] = [
  'pending_hold',
  'held',
  'vip_confirmed',
  'checked_in',
];

const DUPLICATE_BLOCKING_STATUSES: RsvpStatus[] = [
  'pending_hold',
  'held',
  'vip_confirmed',
  'checked_in',
  'waitlisted',
];

export function toPublicEvent(event: TurnupEvent): PublicTurnupEvent {
  const { qrSecret: _qrSecret, ...rest } = event;
  return rest;
}

function toPublicRsvp(rsvp: RsvpRecord): PublicRsvpRecord {
  const { paymentPreimage, ...rest } = rsvp;
  return {
    ...rest,
    revealedPreimage: rsvp.status === 'no_show_settled' ? paymentPreimage : null,
  };
}

function parseNonNegativeBigInt(value: string | bigint, field: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be non-negative`);
    return value;
  }
  if (!/^\d+$/.test(value.trim())) {
    throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be an integer string`);
  }
  return BigInt(value.trim());
}

function splitEvenly(pool: bigint, count: number): bigint[] {
  const n = BigInt(count);
  const base = pool / n;
  const remainder = pool % n;
  return Array.from({ length: count }, (_, index) => base + (index === 0 ? remainder : 0n));
}

function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'event'}-${randomHex32().slice(2, 10)}`;
}

interface PlannedPayout {
  recipientId: string;
  recipientName: string;
  recipientPubkey: Hex;
  reason: PayoutRecord['reason'];
  amount: bigint;
}

export class TurnupService {
  readonly db: TurnupDatabase;
  readonly fiber: FiberEngine;
  readonly ckb: CkbClient;
  private readonly now: () => number;
  private readonly listeners = new Set<TelemetryListener>();

  constructor(options: TurnupServiceOptions) {
    this.db = options.db;
    this.fiber = options.fiber;
    this.ckb = options.ckb;
    this.now = options.now ?? (() => Date.now());
  }

  // -------------------------------------------------------------------------
  // Telemetry
  // -------------------------------------------------------------------------

  subscribeTelemetry(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRecentTelemetry(limit = 100): TelemetryEvent[] {
    return this.db.listRecentTelemetry(limit);
  }

  private emitTelemetry(
    kind: TelemetryEvent['kind'],
    summary: string,
    eventId: string | null,
    data: Record<string, unknown> = {},
  ): TelemetryEvent {
    const telemetry: TelemetryEvent = {
      id: `tel_${randomUUID()}`,
      timestamp: this.now(),
      eventId,
      kind,
      summary,
      data,
    };
    this.db.insertTelemetry(telemetry);
    for (const listener of this.listeners) {
      try {
        listener(telemetry);
      } catch {
        // Keep telemetry fan-out isolated from protocol state transitions
      }
    }
    return telemetry;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  async createEvent(input: CreateEventInput): Promise<TurnupEvent> {
    const title = input.title?.trim() ?? '';
    const venue = input.venue?.trim() ?? '';
    if (!title) throw new TurnupError(400, 'VALIDATION_ERROR', 'title is required');
    if (!venue) throw new TurnupError(400, 'VALIDATION_ERROR', 'venue is required');
    if (!Number.isInteger(input.capacity) || input.capacity <= 0) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'capacity must be an integer greater than 0');
    }
    if (!/^0x[0-9a-fA-F]+$/.test(input.hostPubkey ?? '')) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'hostPubkey must be a hex string');
    }
    const validSplitModes: SplitMode[] = ['attendee_pool', 'venue_recovery', 'sponsor_boosted'];
    if (!validSplitModes.includes(input.splitMode)) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'Invalid splitMode');
    }

    const stakeShannons = parseNonNegativeBigInt(input.stakeShannons, 'stakeShannons');
    if (stakeShannons <= 0n) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'stakeShannons must be greater than 0');
    }
    const sponsorPoolShannons = parseNonNegativeBigInt(
      input.sponsorPoolShannons ?? '0',
      'sponsorPoolShannons',
    );

    const createdAt = this.now();
    const startsAt = input.startsAt ?? createdAt + 60 * 60 * 1000;
    const checkinCutoffAt = input.checkinCutoffAt ?? startsAt + 2 * 60 * 60 * 1000;
    const earlyCancelDeadlineAt = input.earlyCancelDeadlineAt ?? startsAt;

    if (checkinCutoffAt <= startsAt) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'checkinCutoffAt must be after startsAt');
    }
    if (earlyCancelDeadlineAt > checkinCutoffAt) {
      throw new TurnupError(
        400,
        'VALIDATION_ERROR',
        'earlyCancelDeadlineAt must be at or before checkinCutoffAt',
      );
    }

    const event: TurnupEvent = {
      id: `evt_${randomUUID()}`,
      slug: slugify(title),
      title,
      description: input.description?.trim() ?? '',
      venue,
      hostId: input.hostId?.trim() || 'host',
      hostName: input.hostName?.trim() || 'Event Host',
      hostPubkey: input.hostPubkey,
      capacity: input.capacity,
      stakeShannons: stakeShannons.toString(),
      sponsorPoolShannons: sponsorPoolShannons.toString(),
      splitMode: input.splitMode,
      status: 'open',
      startsAt,
      checkinCutoffAt,
      earlyCancelDeadlineAt,
      qrSecret: randomHex32(),
      createdAt,
      settledAt: null,
      ckbCreateTxHash: null,
      ckbSettleTxHash: null,
      attendanceMerkleRoot: null,
      totalForfeitedShannons: '0',
      totalDistributedShannons: '0',
      protocolFeeShannons: '0',
    };

    this.db.saveEvent(event);
    this.emitTelemetry('event_created', `Event "${event.title}" created at ${event.venue}`, event.id, {
      title: event.title,
      venue: event.venue,
      capacity: event.capacity,
      stakeShannons: event.stakeShannons,
      splitMode: event.splitMode,
    });

    const receipt = await this.ckb.anchorEvent({
      eventId: event.id,
      hostPubkey: event.hostPubkey,
      stakeShannons: event.stakeShannons,
      splitMode: event.splitMode,
      checkinCutoffAt: event.checkinCutoffAt,
      capacity: event.capacity,
    });

    event.ckbCreateTxHash = receipt.txHash;
    this.db.saveEvent(event);
    this.emitTelemetry('ckb_event_anchored', `Event commitment anchored on CKB (${receipt.mode})`, event.id, {
      txHash: receipt.txHash,
      explorerUrl: receipt.explorerUrl,
      mode: receipt.mode,
      contractCodeHash: this.ckb.contractCodeHash,
    });

    return event;
  }

  listEvents(): PublicTurnupEvent[] {
    return this.db.listEvents().map(toPublicEvent);
  }

  private requireEvent(eventId: string): TurnupEvent {
    const event = this.db.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    return event;
  }

  getEventDetails(eventId: string): EventDetails {
    const event = this.requireEvent(eventId);
    const rsvps = this.db.listRsvpsByEvent(eventId);
    const payouts = this.db.listPayoutsByEvent(eventId);

    const countStatus = (status: RsvpStatus): number =>
      rsvps.filter((rsvp) => rsvp.status === status).length;

    const occupiedSeats = rsvps.filter((rsvp) => ACTIVE_SEAT_STATUSES.includes(rsvp.status)).length;
    const stats: EventStats = {
      capacity: event.capacity,
      occupiedSeats,
      remainingSeats: Math.max(0, event.capacity - occupiedSeats),
      checkedInCount: countStatus('checked_in'),
      heldCount: countStatus('held'),
      pendingHoldCount: countStatus('pending_hold'),
      vipConfirmedCount: countStatus('vip_confirmed'),
      waitlistedCount: countStatus('waitlisted'),
      cancelledEarlyCount: countStatus('cancelled_early'),
      noShowCount: countStatus('no_show_settled'),
      expiredCount: countStatus('expired'),
      totalForfeitedShannons: event.totalForfeitedShannons,
      totalDistributedShannons: event.totalDistributedShannons,
      protocolFeeShannons: event.protocolFeeShannons,
    };

    return {
      event: toPublicEvent(event),
      rsvps: rsvps.map(toPublicRsvp),
      payouts,
      stats,
    };
  }

  // -------------------------------------------------------------------------
  // Reputation
  // -------------------------------------------------------------------------

  private ensureReputation(params: {
    attendeeId: string;
    attendeeName: string;
    attendeePubkey: Hex;
  }): ReputationRecord {
    const existing = this.db.getReputation(params.attendeeId);
    if (existing) return existing;

    const tierInfo = computeReputationTier(0, 0);
    const record: ReputationRecord = {
      attendeeId: params.attendeeId,
      attendeeName: params.attendeeName,
      attendeePubkey: params.attendeePubkey,
      attendedCount: 0,
      noShowCount: 0,
      earlyCancelCount: 0,
      totalEarnedShannons: '0',
      totalForfeitedShannons: '0',
      reliabilityScore: tierInfo.reliabilityScore,
      tier: tierInfo.tier,
      stakeMultiplier: tierInfo.stakeMultiplier,
      ckbReputationTxHash: null,
      updatedAt: this.now(),
    };
    this.db.saveReputation(record);
    return record;
  }

  listReputation(): ReputationRecord[] {
    return this.db.listReputation();
  }

  getReputation(attendeeId: string): ReputationRecord {
    const record = this.db.getReputation(attendeeId);
    if (!record) {
      throw new TurnupError(404, 'REPUTATION_NOT_FOUND', `Reputation not found: ${attendeeId}`);
    }
    return record;
  }

  // -------------------------------------------------------------------------
  // RSVP + Hold Invoices
  // -------------------------------------------------------------------------

  async rsvpForEvent(input: RsvpForEventInput): Promise<PublicRsvpRecord> {
    const event = this.requireEvent(input.eventId);
    if (event.status !== 'open' && event.status !== 'checkin_open') {
      throw new TurnupError(409, 'EVENT_NOT_OPEN', 'Event is not accepting RSVPs');
    }
    if (!input.attendeeId?.trim()) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeId is required');
    }
    if (!input.attendeeName?.trim()) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeName is required');
    }
    if (!/^0x[0-9a-fA-F]+$/.test(input.attendeePubkey ?? '')) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeePubkey must be a hex string');
    }

    const existingRsvps = this.db.listRsvpsByEvent(event.id);
    const duplicate = existingRsvps.find(
      (r) => r.attendeeId === input.attendeeId && DUPLICATE_BLOCKING_STATUSES.includes(r.status),
    );
    if (duplicate) {
      throw new TurnupError(409, 'DUPLICATE_RSVP', 'Attendee already has an active RSVP for this event');
    }

    const reputation = this.ensureReputation({
      attendeeId: input.attendeeId,
      attendeeName: input.attendeeName,
      attendeePubkey: input.attendeePubkey,
    });
    const tierInfo = computeReputationTier(reputation.attendedCount, reputation.noShowCount);
    if (
      reputation.reliabilityScore !== tierInfo.reliabilityScore ||
      reputation.tier !== tierInfo.tier ||
      reputation.stakeMultiplier !== tierInfo.stakeMultiplier
    ) {
      reputation.reliabilityScore = tierInfo.reliabilityScore;
      reputation.tier = tierInfo.tier;
      reputation.stakeMultiplier = tierInfo.stakeMultiplier;
      this.db.saveReputation(reputation);
    }

    const now = this.now();
    const requiredStakeShannons = (
      BigInt(event.stakeShannons) * BigInt(tierInfo.stakeMultiplier)
    ).toString();

    const occupiedSeats = existingRsvps.filter((r) => ACTIVE_SEAT_STATUSES.includes(r.status)).length;
    const baseRsvp: RsvpRecord = {
      id: `rsvp_${randomUUID()}`,
      eventId: event.id,
      attendeeId: input.attendeeId,
      attendeeName: input.attendeeName,
      attendeePubkey: input.attendeePubkey,
      attendeeCkbAddress: input.attendeeCkbAddress ?? '',
      status: 'pending_hold',
      reputationTier: tierInfo.tier,
      stakeMultiplier: tierInfo.stakeMultiplier,
      requiredStakeShannons,
      paymentHash: null,
      paymentPreimage: null,
      invoiceAddress: null,
      invoiceStatus: null,
      holdLockedAt: null,
      checkedInAt: null,
      checkinReceiptSig: null,
      settledAt: null,
      payoutReceivedShannons: '0',
      payoutPaymentHash: null,
      waitlistPosition: null,
      createdAt: now,
      updatedAt: now,
    };

    // Capacity reached -> waitlist (no funds locked)
    if (occupiedSeats >= event.capacity) {
      const maxWaitlistPosition = existingRsvps
        .filter((r) => r.status === 'waitlisted')
        .reduce((max, r) => Math.max(max, r.waitlistPosition ?? 0), 0);
      baseRsvp.status = 'waitlisted';
      baseRsvp.waitlistPosition = maxWaitlistPosition + 1;
      this.db.saveRsvp(baseRsvp);
      this.emitTelemetry(
        'rsvp_waitlisted',
        `${input.attendeeName} joined the waitlist at position ${baseRsvp.waitlistPosition}`,
        event.id,
        {
          rsvpId: baseRsvp.id,
          attendeeId: input.attendeeId,
          waitlistPosition: baseRsvp.waitlistPosition,
        },
      );
      return toPublicRsvp(baseRsvp);
    }

    // VIP -> free confirmed seat, no Hold Invoice
    if (tierInfo.stakeMultiplier === 0) {
      baseRsvp.status = 'vip_confirmed';
      baseRsvp.requiredStakeShannons = '0';
      this.db.saveRsvp(baseRsvp);
      this.emitTelemetry(
        'rsvp_vip_confirmed',
        `${input.attendeeName} confirmed as VIP (0x deposit, no Hold Invoice)`,
        event.id,
        {
          rsvpId: baseRsvp.id,
          attendeeId: input.attendeeId,
          tier: tierInfo.tier,
          reliabilityScore: tierInfo.reliabilityScore,
        },
      );
      return toPublicRsvp(baseRsvp);
    }

    // Standard / Flaker -> Fiber Hold Invoice
    const invoice = await this.fiber.createHoldInvoice({
      amountShannons: requiredStakeShannons,
      description: `Turnup RSVP: ${event.title}`,
    });
    baseRsvp.status = 'pending_hold';
    baseRsvp.paymentHash = invoice.paymentHash;
    baseRsvp.paymentPreimage = invoice.paymentPreimage;
    baseRsvp.invoiceAddress = invoice.invoiceAddress;
    baseRsvp.invoiceStatus = invoice.status;
    this.db.saveRsvp(baseRsvp);
    this.emitTelemetry(
      'rsvp_hold_created',
      `Hold Invoice created for ${input.attendeeName} (${tierInfo.stakeMultiplier}x stake)`,
      event.id,
      {
        rsvpId: baseRsvp.id,
        attendeeId: input.attendeeId,
        paymentHash: invoice.paymentHash,
        invoiceAddress: invoice.invoiceAddress,
        amountShannons: requiredStakeShannons,
        tier: tierInfo.tier,
      },
    );

    if (input.autoPayFromNodeId) {
      const paid = await this.fiber.payHoldInvoiceFromNode({
        payerNodeId: input.autoPayFromNodeId,
        invoiceAddress: invoice.invoiceAddress,
        paymentHash: invoice.paymentHash,
      });
      if (paid.status !== 'Received') {
        baseRsvp.invoiceStatus = paid.status;
        baseRsvp.updatedAt = this.now();
        this.db.saveRsvp(baseRsvp);
        throw new TurnupError(
          502,
          'HOLD_PAYMENT_FAILED',
          `Demo node payment did not reach Received state (got ${paid.status}/${paid.paymentStatus})`,
        );
      }
      baseRsvp.status = 'held';
      baseRsvp.invoiceStatus = 'Received';
      baseRsvp.holdLockedAt = this.now();
      baseRsvp.updatedAt = baseRsvp.holdLockedAt;
      this.db.saveRsvp(baseRsvp);
      this.emitTelemetry(
        'rsvp_hold_locked',
        `Hold locked for ${input.attendeeName} via ${input.autoPayFromNodeId}`,
        event.id,
        {
          rsvpId: baseRsvp.id,
          attendeeId: input.attendeeId,
          paymentHash: invoice.paymentHash,
          amountShannons: requiredStakeShannons,
        },
      );
    }

    return toPublicRsvp(baseRsvp);
  }

  async syncExternalHoldPayment(rsvpId: string): Promise<PublicRsvpRecord> {
    const rsvp = this.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    if (rsvp.status === 'held') return toPublicRsvp(rsvp);
    if (rsvp.status !== 'pending_hold' || !rsvp.paymentHash) {
      throw new TurnupError(409, 'INVALID_RSVP_STATE', `RSVP is ${rsvp.status}, not pending_hold`);
    }

    const invoiceStatus = await this.fiber.getInvoiceStatus(rsvp.paymentHash);
    rsvp.invoiceStatus = invoiceStatus;
    rsvp.updatedAt = this.now();

    if (invoiceStatus === 'Received') {
      rsvp.status = 'held';
      rsvp.holdLockedAt = rsvp.updatedAt;
      this.db.saveRsvp(rsvp);
      this.emitTelemetry(
        'rsvp_hold_locked',
        `Hold locked for ${rsvp.attendeeName} (external wallet payment confirmed)`,
        rsvp.eventId,
        {
          rsvpId: rsvp.id,
          attendeeId: rsvp.attendeeId,
          paymentHash: rsvp.paymentHash,
          amountShannons: rsvp.requiredStakeShannons,
        },
      );
    } else {
      this.db.saveRsvp(rsvp);
    }

    return toPublicRsvp(rsvp);
  }

  // -------------------------------------------------------------------------
  // Early Cancellation + Waitlist Auto-Swap
  // -------------------------------------------------------------------------

  async cancelRsvpEarly(rsvpId: string, options: CancelRsvpOptions = {}): Promise<CancelRsvpResult> {
    const rsvp = this.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    const event = this.requireEvent(rsvp.eventId);

    const cancellable: RsvpStatus[] = ['held', 'pending_hold', 'vip_confirmed', 'waitlisted'];
    if (!cancellable.includes(rsvp.status)) {
      throw new TurnupError(
        409,
        'INVALID_RSVP_STATE',
        `RSVP with status "${rsvp.status}" cannot be cancelled`,
      );
    }
    if (event.status === 'settled' || event.status === 'settling' || event.status === 'cancelled') {
      throw new TurnupError(409, 'EVENT_NOT_CANCELLABLE', `Event is ${event.status}`);
    }

    const now = options.nowMs ?? this.now();
    if (now > event.earlyCancelDeadlineAt && !options.force) {
      throw new TurnupError(
        400,
        'EARLY_CANCEL_DEADLINE_PASSED',
        'Early cancel deadline has passed',
      );
    }

    const previousStatus = rsvp.status;
    const wasSeated = ['held', 'pending_hold', 'vip_confirmed'].includes(previousStatus);
    const hadInvoice = Boolean(rsvp.paymentHash) && (previousStatus === 'held' || previousStatus === 'pending_hold');

    if (hadInvoice && rsvp.paymentHash) {
      const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
      rsvp.invoiceStatus = cancelled.status;
      this.emitTelemetry(
        'hold_cancelled_zero_fee',
        `Hold cancelled at $0 fee for early cancellation by ${rsvp.attendeeName}`,
        event.id,
        {
          rsvpId: rsvp.id,
          attendeeId: rsvp.attendeeId,
          paymentHash: rsvp.paymentHash,
          latencyMs: cancelled.latencyMs,
          feeShannons: '0',
        },
      );
    }

    rsvp.status = 'cancelled_early';
    rsvp.waitlistPosition = null;
    rsvp.updatedAt = now;
    this.db.saveRsvp(rsvp);

    const reputation = this.ensureReputation({
      attendeeId: rsvp.attendeeId,
      attendeeName: rsvp.attendeeName,
      attendeePubkey: rsvp.attendeePubkey,
    });
    reputation.attendeeName = rsvp.attendeeName;
    reputation.attendeePubkey = rsvp.attendeePubkey;
    reputation.earlyCancelCount += 1;
    const tierInfo = computeReputationTier(reputation.attendedCount, reputation.noShowCount);
    reputation.reliabilityScore = tierInfo.reliabilityScore;
    reputation.tier = tierInfo.tier;
    reputation.stakeMultiplier = tierInfo.stakeMultiplier;
    reputation.updatedAt = now;
    this.db.saveReputation(reputation);

    this.emitTelemetry(
      'rsvp_cancelled_early',
      `${rsvp.attendeeName} cancelled early with $0 fee`,
      event.id,
      {
        rsvpId: rsvp.id,
        attendeeId: rsvp.attendeeId,
        previousStatus,
        paymentHash: rsvp.paymentHash,
      },
    );

    let promoted: PublicRsvpRecord | null = null;
    if (wasSeated) {
      promoted = await this.promoteNextWaitlisted(event, now);
    }

    return { rsvp: toPublicRsvp(rsvp), promoted };
  }

  private async promoteNextWaitlisted(
    event: TurnupEvent,
    now: number,
  ): Promise<PublicRsvpRecord | null> {
    const allRsvps = this.db.listRsvpsByEvent(event.id);
    const waitlisted = allRsvps
      .filter((r) => r.status === 'waitlisted')
      .sort((a, b) => (a.waitlistPosition ?? Number.MAX_SAFE_INTEGER) - (b.waitlistPosition ?? Number.MAX_SAFE_INTEGER));
    const next = waitlisted[0];
    if (!next) return null;

    // Refresh latest reputation before computing promoted stake
    const latestRep = this.db.getReputation(next.attendeeId);
    if (latestRep) {
      const latestTier = computeReputationTier(latestRep.attendedCount, latestRep.noShowCount);
      next.reputationTier = latestTier.tier;
      next.stakeMultiplier = latestTier.stakeMultiplier;
    }

    let data: Record<string, unknown>;

    if (next.stakeMultiplier === 0) {
      next.status = 'vip_confirmed';
      next.requiredStakeShannons = '0';
      next.paymentHash = null;
      next.paymentPreimage = null;
      next.invoiceAddress = null;
      next.invoiceStatus = null;
      next.waitlistPosition = null;
      next.updatedAt = now;
      this.db.saveRsvp(next);
      data = {
        rsvpId: next.id,
        attendeeId: next.attendeeId,
        tier: next.reputationTier,
        depositShannons: '0',
      };
    } else {
      const requiredStakeShannons = (
        BigInt(event.stakeShannons) * BigInt(next.stakeMultiplier)
      ).toString();
      const invoice = await this.fiber.createHoldInvoice({
        amountShannons: requiredStakeShannons,
        description: `Turnup RSVP (waitlist promotion): ${event.title}`,
      });
      next.status = 'pending_hold';
      next.requiredStakeShannons = requiredStakeShannons;
      next.paymentHash = invoice.paymentHash;
      next.paymentPreimage = invoice.paymentPreimage;
      next.invoiceAddress = invoice.invoiceAddress;
      next.invoiceStatus = invoice.status;
      next.waitlistPosition = null;
      next.updatedAt = now;
      this.db.saveRsvp(next);
      data = {
        rsvpId: next.id,
        attendeeId: next.attendeeId,
        tier: next.reputationTier,
        paymentHash: invoice.paymentHash,
        invoiceAddress: invoice.invoiceAddress,
        amountShannons: requiredStakeShannons,
      };
    }

    // Renumber the remaining waitlist sequentially
    const remaining = waitlisted.slice(1);
    this.db.transaction(() => {
      remaining.forEach((r, index) => {
        r.waitlistPosition = index + 1;
        r.updatedAt = now;
        this.db.saveRsvp(r);
      });
    });

    this.emitTelemetry(
      'rsvp_waitlist_promoted',
      `${next.attendeeName} promoted from waitlist into a ${next.status} seat`,
      event.id,
      { ...data, newStatus: next.status },
    );

    return toPublicRsvp(next);
  }

  // -------------------------------------------------------------------------
  // Rotating QR Door Check-In
  // -------------------------------------------------------------------------

  getLiveDoorQr(eventId: string, nowMs?: number) {
    const event = this.requireEvent(eventId);
    return generateRotatingQr(event.id, event.qrSecret, nowMs ?? this.now());
  }

  async checkInAttendee(input: CheckInAttendeeInput): Promise<CheckInResult> {
    const event = this.requireEvent(input.eventId);
    if (event.status !== 'open' && event.status !== 'checkin_open') {
      throw new TurnupError(409, 'EVENT_NOT_CHECKIN_OPEN', `Event is ${event.status}`);
    }

    const nowMs = input.nowMs ?? this.now();
    const qrCheck = verifyRotatingQr({
      eventId: event.id,
      qrSecret: event.qrSecret,
      tokenOrEncoded: input.qrToken ?? '',
      nowMs,
    });
    if (!qrCheck.valid) {
      throw new TurnupError(400, 'INVALID_QR_TOKEN', qrCheck.reason ?? 'Invalid QR token');
    }

    const rsvps = this.db.listRsvpsByEvent(event.id).filter(
      (r) => r.attendeeId === input.attendeeId,
    );
    const rsvp = rsvps.find((r) => r.status === 'held' || r.status === 'vip_confirmed');
    if (!rsvp) {
      if (rsvps.length === 0) {
        throw new TurnupError(404, 'RSVP_NOT_FOUND', `No RSVP found for attendee ${input.attendeeId}`);
      }
      throw new TurnupError(
        409,
        'INVALID_RSVP_STATE',
        `Attendee RSVP is not in a check-in eligible state`,
      );
    }

    if (event.status === 'open') {
      event.status = 'checkin_open';
      this.db.saveEvent(event);
    }

    if (rsvp.status === 'held') {
      if (!rsvp.paymentHash) {
        throw new TurnupError(500, 'MISSING_PAYMENT_HASH', 'Held RSVP has no payment hash');
      }
      const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
      rsvp.invoiceStatus = cancelled.status;
      this.emitTelemetry(
        'hold_cancelled_zero_fee',
        `Hold cancelled at $0 fee on check-in for ${rsvp.attendeeName}`,
        event.id,
        {
          rsvpId: rsvp.id,
          attendeeId: rsvp.attendeeId,
          paymentHash: rsvp.paymentHash,
          latencyMs: cancelled.latencyMs,
          feeShannons: '0',
        },
      );
    }

    const receiptSig = signCheckinReceipt({
      eventId: event.id,
      attendeeId: rsvp.attendeeId,
      checkedInAt: nowMs,
      qrSecret: event.qrSecret,
    });

    rsvp.status = 'checked_in';
    rsvp.checkedInAt = nowMs;
    rsvp.checkinReceiptSig = receiptSig;
    rsvp.updatedAt = nowMs;
    this.db.saveRsvp(rsvp);

    this.emitTelemetry(
      'checkin_verified',
      `${rsvp.attendeeName} verified at the door (rotating QR window ${qrCheck.matchedWindow})`,
      event.id,
      {
        rsvpId: rsvp.id,
        attendeeId: rsvp.attendeeId,
        matchedWindow: qrCheck.matchedWindow,
        receiptSig,
        checkedInAt: nowMs,
      },
    );

    return {
      rsvp: toPublicRsvp(rsvp),
      event: toPublicEvent(event),
      receiptSig,
    };
  }

  // -------------------------------------------------------------------------
  // Close + No-Show Settlement + Splits + CKB Proof
  // -------------------------------------------------------------------------

  async closeAndSettleEvent(
    eventId: string,
    options: SettleEventOptions = {},
  ): Promise<EventDetails> {
    const event = this.requireEvent(eventId);
    if (event.status === 'settled') {
      throw new TurnupError(409, 'EVENT_ALREADY_SETTLED', 'Event is already settled');
    }
    if (event.status === 'cancelled') {
      throw new TurnupError(409, 'EVENT_CANCELLED', 'Cancelled event cannot be settled');
    }
    if (event.status === 'settling') {
      throw new TurnupError(409, 'EVENT_SETTLING', 'Event is already settling');
    }

    const now = options.nowMs ?? this.now();
    event.status = 'settling' as EventStatus;
    this.db.saveEvent(event);

    const rsvps = this.db.listRsvpsByEvent(event.id);

    // 1. Settle all held (no-show) Hold Invoices by revealing preimage,
    //    and mark unchecked-in VIP RSVPs as no-shows so reputation stays honest.
    for (const rsvp of rsvps) {
      if (rsvp.status === 'vip_confirmed') {
        rsvp.status = 'no_show_settled';
        rsvp.settledAt = now;
        rsvp.updatedAt = now;
        this.db.saveRsvp(rsvp);
        this.emitTelemetry(
          'noshow_hold_settled',
          `VIP attendee ${rsvp.attendeeName} recorded as no-show (0 stake, reputation penalized)`,
          event.id,
          {
            rsvpId: rsvp.id,
            attendeeId: rsvp.attendeeId,
            paymentHash: null,
            amountShannons: '0',
            latencyMs: 0,
            vipNoShow: true,
          },
        );
        continue;
      }
      if (rsvp.status !== 'held') continue;
      if (!rsvp.paymentHash || !rsvp.paymentPreimage) {
        throw new TurnupError(500, 'MISSING_HOLD_DATA', `Held RSVP ${rsvp.id} missing invoice data`);
      }
      const settled = await this.fiber.settleHoldInvoice({
        paymentHash: rsvp.paymentHash,
        paymentPreimage: rsvp.paymentPreimage,
      });
      rsvp.status = 'no_show_settled';
      rsvp.invoiceStatus = settled.status;
      rsvp.settledAt = now;
      rsvp.updatedAt = now;
      this.db.saveRsvp(rsvp);
      this.emitTelemetry(
        'noshow_hold_settled',
        `No-show stake settled for ${rsvp.attendeeName}`,
        event.id,
        {
          rsvpId: rsvp.id,
          attendeeId: rsvp.attendeeId,
          paymentHash: rsvp.paymentHash,
          amountShannons: rsvp.requiredStakeShannons,
          latencyMs: settled.latencyMs,
        },
      );
    }

    // 2. Expire leftover pending holds and waitlisted entries
    for (const rsvp of rsvps) {
      if (rsvp.status === 'pending_hold') {
        if (rsvp.paymentHash) {
          try {
            const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
            rsvp.invoiceStatus = cancelled.status;
          } catch {
            // Cleanup failure should not block settlement; invoice simply expires
          }
        }
        rsvp.status = 'expired';
        rsvp.waitlistPosition = null;
        rsvp.updatedAt = now;
        this.db.saveRsvp(rsvp);
      } else if (rsvp.status === 'waitlisted') {
        rsvp.status = 'expired';
        rsvp.waitlistPosition = null;
        rsvp.updatedAt = now;
        this.db.saveRsvp(rsvp);
      }
    }

    // 3. Exact BigInt Shannon split computation
    const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
    const noShows = rsvps.filter((r) => r.status === 'no_show_settled');
    const forfeitedPool = noShows.reduce(
      (sum, r) => sum + BigInt(r.requiredStakeShannons),
      0n,
    );

    const participants = this.fiber.getParticipants();
    const hub = participants.find((p) => p.role === 'hub');
    const hubId = hub?.id ?? 'turnup-hub';
    const hubName = hub?.name ?? 'Turnup Hub';
    const hubPubkey = (hub?.pubkey ?? (`0x${'ff'.repeat(32)}` as Hex)) as Hex;

    const planned: PlannedPayout[] = [];
    let protocolFee = 0n;

    const addVenueFallback = (pool: bigint): void => {
      protocolFee = (pool * PROTOCOL_FEE_BPS) / 10000n;
      const hostAmount = pool - protocolFee;
      if (hostAmount > 0n) {
        planned.push({
          recipientId: event.hostId,
          recipientName: event.hostName,
          recipientPubkey: event.hostPubkey,
          reason: 'venue_recovery',
          amount: hostAmount,
        });
      }
      if (protocolFee > 0n) {
        planned.push({
          recipientId: hubId,
          recipientName: hubName,
          recipientPubkey: hubPubkey,
          reason: 'protocol_fee',
          amount: protocolFee,
        });
      }
    };

    if (event.splitMode === 'attendee_pool') {
      if (forfeitedPool > 0n) {
        if (checkedIn.length > 0) {
          const shares = splitEvenly(forfeitedPool, checkedIn.length);
          checkedIn.forEach((rsvp, index) => {
            const amount = shares[index] ?? 0n;
            if (amount > 0n) {
              planned.push({
                recipientId: rsvp.attendeeId,
                recipientName: rsvp.attendeeName,
                recipientPubkey: rsvp.attendeePubkey,
                reason: 'attendee_reward',
                amount,
              });
            }
          });
        } else {
          addVenueFallback(forfeitedPool);
        }
      }
    } else if (event.splitMode === 'venue_recovery') {
      if (forfeitedPool > 0n) {
        addVenueFallback(forfeitedPool);
      }
    } else if (event.splitMode === 'sponsor_boosted') {
      const sponsorPool = BigInt(event.sponsorPoolShannons);
      const totalPool = sponsorPool + forfeitedPool;
      if (checkedIn.length > 0 && totalPool > 0n) {
        const shares = splitEvenly(totalPool, checkedIn.length);
        const reason: PayoutRecord['reason'] =
          forfeitedPool > 0n ? 'attendee_reward' : 'sponsor_bonus';
        checkedIn.forEach((rsvp, index) => {
          const amount = shares[index] ?? 0n;
          if (amount > 0n) {
            planned.push({
              recipientId: rsvp.attendeeId,
              recipientName: rsvp.attendeeName,
              recipientPubkey: rsvp.attendeePubkey,
              reason,
              amount,
            });
          }
        });
      } else if (checkedIn.length === 0 && forfeitedPool > 0n) {
        addVenueFallback(forfeitedPool);
      }
    }

    // 4. Execute payouts via Fiber
    const payouts: PayoutRecord[] = [];
    let totalDistributed = 0n;
    const rsvpByAttendee = new Map<string, RsvpRecord>();
    for (const rsvp of rsvps) {
      if (rsvp.status === 'checked_in') rsvpByAttendee.set(rsvp.attendeeId, rsvp);
    }

    for (const item of planned) {
      // Protocol fees are already held by the Hub from settled Hold Invoices;
      // do not execute a circular Fiber self-payment (rejected by fnn by default).
      const isHubRetainedFee = item.reason === 'protocol_fee';
      const result = isHubRetainedFee
        ? {
            paymentHash: null as unknown as Hex,
            paymentPreimage: null,
            status: 'Success' as const,
            feeShannons: '0',
            latencyMs: 0,
          }
        : await this.fiber.sendPayout({
            targetPubkey: item.recipientPubkey,
            amountShannons: item.amount.toString(),
            customRecords: {
              '0x1': 'turnup',
              '0x2': event.id,
              '0x3': item.reason,
            },
          });
      const success = result.status === 'Success';
      const payout: PayoutRecord = {
        id: `pay_${randomUUID()}`,
        eventId: event.id,
        recipientId: item.recipientId,
        recipientName: item.recipientName,
        recipientPubkey: item.recipientPubkey,
        reason: item.reason,
        amountShannons: item.amount.toString(),
        paymentHash: isHubRetainedFee ? null : (result.paymentHash ?? null),
        status: success ? 'success' : 'failed',
        feeShannons: result.feeShannons ?? '0',
        latencyMs: result.latencyMs ?? null,
        error: success ? null : (result.failedError ?? 'Fiber payout failed'),
        createdAt: now,
      };
      this.db.savePayout(payout);
      payouts.push(payout);

      this.emitTelemetry(
        'payout_sent',
        isHubRetainedFee
          ? `Retained ${item.amount.toString()} Shannons protocol fee on Hub`
          : `${success ? 'Paid' : 'Failed to pay'} ${item.recipientName} ${item.amount.toString()} Shannons (${item.reason})`,
        event.id,
        {
          payoutId: payout.id,
          recipientId: item.recipientId,
          recipientPubkey: item.recipientPubkey,
          amountShannons: payout.amountShannons,
          reason: item.reason,
          status: payout.status,
          paymentHash: payout.paymentHash,
          feeShannons: payout.feeShannons,
          latencyMs: payout.latencyMs,
          retainedByHub: isHubRetainedFee,
        },
      );

      if (success) {
        totalDistributed += item.amount;
        if (item.reason === 'attendee_reward' || item.reason === 'sponsor_bonus') {
          const rsvp = rsvpByAttendee.get(item.recipientId);
          if (rsvp) {
            rsvp.payoutReceivedShannons = (
              BigInt(rsvp.payoutReceivedShannons) + item.amount
            ).toString();
            rsvp.payoutPaymentHash = result.paymentHash;
            rsvp.updatedAt = now;
            this.db.saveRsvp(rsvp);
          }
        }
      }
    }

    // 5. Update reputation for checked-in and no-show attendees + CKB L1 reputation cells
    const reputationUpdates: Array<{
      rsvp: RsvpRecord;
      outcome: 'attended' | 'no_show';
    }> = [
      ...checkedIn.map((rsvp) => ({ rsvp, outcome: 'attended' as const })),
      ...noShows.map((rsvp) => ({ rsvp, outcome: 'no_show' as const })),
    ];

    for (const item of reputationUpdates) {
      const { rsvp, outcome } = item;
      const reputation = this.ensureReputation({
        attendeeId: rsvp.attendeeId,
        attendeeName: rsvp.attendeeName,
        attendeePubkey: rsvp.attendeePubkey,
      });
      reputation.attendeeName = rsvp.attendeeName;
      reputation.attendeePubkey = rsvp.attendeePubkey;
      if (outcome === 'attended') {
        reputation.attendedCount += 1;
        reputation.totalEarnedShannons = (
          BigInt(reputation.totalEarnedShannons) + BigInt(rsvp.payoutReceivedShannons)
        ).toString();
      } else {
        reputation.noShowCount += 1;
        reputation.totalForfeitedShannons = (
          BigInt(reputation.totalForfeitedShannons) + BigInt(rsvp.requiredStakeShannons)
        ).toString();
      }
      const tierInfo = computeReputationTier(reputation.attendedCount, reputation.noShowCount);
      reputation.reliabilityScore = tierInfo.reliabilityScore;
      reputation.tier = tierInfo.tier;
      reputation.stakeMultiplier = tierInfo.stakeMultiplier;
      reputation.updatedAt = now;
      this.db.saveReputation(reputation);

      const receipt = await this.ckb.updateReputation({
        attendeePubkey: rsvp.attendeePubkey,
        attendedCount: reputation.attendedCount,
        noShowCount: reputation.noShowCount,
        reliabilityScore: reputation.reliabilityScore,
        lastEventId: event.id,
      });
      reputation.ckbReputationTxHash = receipt.txHash;
      this.db.saveReputation(reputation);

      this.emitTelemetry(
        'ckb_reputation_updated',
        `Reputation cell updated for ${rsvp.attendeeName} (${reputation.tier}, ${reputation.reliabilityScore}%)`,
        event.id,
        {
          attendeeId: rsvp.attendeeId,
          txHash: receipt.txHash,
          explorerUrl: receipt.explorerUrl,
          tier: reputation.tier,
          stakeMultiplier: reputation.stakeMultiplier,
          reliabilityScore: reputation.reliabilityScore,
          attendedCount: reputation.attendedCount,
          noShowCount: reputation.noShowCount,
          outcome,
        },
      );
    }

    // 6. Deterministic attendance Merkle root + CKB L1 proof commit
    const attendanceMerkleRoot = computeAttendanceMerkleRoot(
      rsvps.map((rsvp) => ({
        attendeeId: rsvp.attendeeId,
        attendeePubkey: rsvp.attendeePubkey,
        status: rsvp.status,
        paymentHash: rsvp.paymentHash,
      })),
    );

    const finalizeReceipt = await this.ckb.finalizeEventProof({
      eventId: event.id,
      previousTxHash: event.ckbCreateTxHash,
      attendanceMerkleRoot,
      checkedInCount: checkedIn.length,
      noShowCount: noShows.length,
      totalDistributedShannons: totalDistributed.toString(),
    });

    event.status = 'settled';
    event.settledAt = now;
    event.ckbSettleTxHash = finalizeReceipt.txHash;
    event.attendanceMerkleRoot = attendanceMerkleRoot;
    event.totalForfeitedShannons = forfeitedPool.toString();
    event.totalDistributedShannons = totalDistributed.toString();
    event.protocolFeeShannons = protocolFee.toString();
    this.db.saveEvent(event);

    this.emitTelemetry(
      'ckb_proof_committed',
      `Final attendance proof committed on CKB (${finalizeReceipt.mode})`,
      event.id,
      {
        txHash: finalizeReceipt.txHash,
        explorerUrl: finalizeReceipt.explorerUrl,
        attendanceMerkleRoot,
        checkedInCount: checkedIn.length,
        noShowCount: noShows.length,
        totalDistributedShannons: totalDistributed.toString(),
      },
    );

    this.emitTelemetry(
      'event_settled',
      `Event "${event.title}" settled: ${totalDistributed} Shannons distributed`,
      event.id,
      {
        totalForfeitedShannons: event.totalForfeitedShannons,
        totalDistributedShannons: event.totalDistributedShannons,
        protocolFeeShannons: event.protocolFeeShannons,
        checkedInCount: checkedIn.length,
        noShowCount: noShows.length,
        ckbSettleTxHash: event.ckbSettleTxHash,
        attendanceMerkleRoot,
      },
    );

    return this.getEventDetails(event.id);
  }

  // -------------------------------------------------------------------------
  // Inspector
  // -------------------------------------------------------------------------

  async getInspectorState() {
    const [cluster, ckbStatus] = await Promise.all([
      this.fiber.getClusterSnapshot(),
      this.ckb.getStatus(),
    ]);
    const events = this.db.listEvents();
    return {
      fiberMode: this.fiber.mode,
      fiberCurrency: this.fiber.currency,
      ckbMode: this.ckb.mode,
      cluster,
      participants: this.fiber.getParticipants(),
      ckb: ckbStatus,
      eventsCount: events.length,
      settledEventsCount: events.filter((e) => e.status === 'settled').length,
      telemetry: this.db.listRecentTelemetry(50),
    };
  }
}
