import { randomUUID } from 'node:crypto';
import {
  CHECKIN_EARLY_GRACE_MS,
  MAX_EVENT_CAPACITY,
  MAX_HOLD_TLC_DELTA_MS,
  MIN_HOLD_TLC_DELTA_MS,
  PROTOCOL_FEE_BPS,
  SETTLE_TLC_BUFFER_MS,
  DEFAULT_HOLD_PAYMENT_WINDOW_MS,
  computeAttendanceMerkleProof,
  computeAttendanceMerkleRoot,
  computeReputationTier,
  generateRotatingQr,
  isValidCompressedPubkey,
  normalizeCompressedPubkey,
  randomHex32,
  sha256Utf8,
  signCheckinReceipt,
  timingSafeHexEqual,
  verifyAttendanceMerkleProof,
  verifyRotatingQr,
} from '@turnup/shared';
import type {
  AttendanceMerkleProof,
  CkbClient,
  EventStatus,
  FiberEngine,
  FiberInvoiceStatus,
  Hex,
  PayoutRecord,
  PublicEventAttendeeSummary,
  PublicParticipant,
  PublicRsvpRecord,
  PublicTurnupEvent,
  ReputationRecord,
  RsvpRecord,
  RsvpStatus,
  SettlementPhase,
  SplitMode,
  TelemetryEvent,
  TurnupEvent,
} from '@turnup/shared';
import { TurnupDatabase } from './db.js';

export type { PublicTurnupEvent } from '@turnup/shared';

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
  holdPaymentWindowMs?: number;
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

export interface CreateEventResult {
  event: PublicTurnupEvent;
  hostToken: string;
  kioskToken: string;
}

export interface RsvpForEventInput {
  eventId: string;
  attendeeId: string;
  attendeeName: string;
  attendeePubkey: Hex;
  attendeeCkbAddress: string;
  /** Per-identity bearer token proving ownership of an existing pubkey (required for VIP/owned pubkeys). */
  identityToken?: string;
  /** Set ONLY by the HTTP layer after verifying demo mode + admin token for a matching managed node. */
  demoAdminVerified?: boolean;
  autoPayFromNodeId?: string;
}

export interface RsvpResult {
  rsvp: PublicRsvpRecord;
  rsvpSecret: string;
  /** Issued once on the first RSVP for a new pubkey so the attendee can prove pubkey ownership on future RSVPs. */
  identityToken?: string;
}

export interface CheckInAttendeeInput {
  eventId: string;
  attendeeId?: string;
  rsvpId?: string;
  qrToken: string;
  rsvpSecret?: string;
  /** Set only by the HTTP layer after verifying host/kiosk token. */
  hostOverride?: boolean;
}

export interface CancelRsvpOptions {
  rsvpSecret?: string;
  /** Set only by the HTTP layer after verifying host token. */
  force?: boolean;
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

export interface EventDetails {
  event: PublicTurnupEvent;
  rsvps: PublicRsvpRecord[] | PublicEventAttendeeSummary[];
  attendees: PublicEventAttendeeSummary[];
  viewerRsvp?: PublicRsvpRecord | null;
  payouts: PayoutRecord[];
  stats: EventStats;
  viewer: 'public' | 'attendee' | 'host';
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

export interface SponsorFundingResult {
  event: PublicTurnupEvent;
  funded: boolean;
  invoiceStatus: FiberInvoiceStatus;
}

export interface PlannedPayoutPreview {
  recipientId: string;
  recipientName: string;
  recipientPubkey: Hex;
  reason: PayoutRecord['reason'];
  amountShannons: string;
}

export interface SettlementPreview {
  eventId: string;
  phase: string;
  checkedInCount: number;
  potentialNoShowCount: number;
  forfeitedPoolShannons: string;
  sponsorFundedShannons: string;
  totalPoolShannons: string;
  protocolFeeShannons: string;
  plannedPayouts: PlannedPayoutPreview[];
}

export interface AttendanceProofResult {
  eventId: string;
  rsvpId: string;
  merkleRoot: Hex;
  proof: AttendanceMerkleProof;
  verified: boolean;
  valid: boolean;
}

export interface SweepResult {
  expiredRsvpIds: string[];
  promoted: PublicRsvpRecord[];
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

export function toPublicEvent(event: TurnupEvent, now = Date.now()): PublicTurnupEvent {
  const {
    qrSecret: _qrSecret,
    hostTokenHash: _hostTokenHash,
    kioskTokenHash: _kioskTokenHash,
    ...rest
  } = event;
  let phase: PublicTurnupEvent['phase'];
  if (event.status === 'cancelled') phase = 'cancelled';
  else if (event.status === 'settled') phase = 'settled';
  else if (event.status === 'settling') phase = 'settling';
  else if (now > event.checkinCutoffAt) phase = 'cutoff_passed';
  else if (now >= event.startsAt - CHECKIN_EARLY_GRACE_MS) phase = 'doors_open';
  else phase = 'upcoming';
  return {
    ...rest,
    phase,
    secondsToCutoff: Math.max(0, Math.ceil((event.checkinCutoffAt - now) / 1000)),
  };
}

function toPublicRsvp(rsvp: RsvpRecord): PublicRsvpRecord {
  const { paymentPreimage, rsvpSecretHash: _rsvpSecretHash, ...rest } = rsvp;
  return {
    ...rest,
    revealedPreimage: rsvp.status === 'no_show_settled' ? paymentPreimage : null,
  };
}

function toPublicAttendeeSummary(rsvp: RsvpRecord): PublicEventAttendeeSummary {
  return {
    id: rsvp.id,
    attendeeId: rsvp.attendeeId,
    attendeeName: rsvp.attendeeName,
    attendeePubkey: rsvp.attendeePubkey,
    status: rsvp.status,
    reputationTier: rsvp.reputationTier,
    stakeMultiplier: rsvp.stakeMultiplier,
    requiredStakeShannons: rsvp.requiredStakeShannons,
    waitlistPosition: rsvp.waitlistPosition,
    checkedInAt: rsvp.checkedInAt,
    payoutReceivedShannons: rsvp.payoutReceivedShannons,
    paymentHash: rsvp.paymentHash,
    revealedPreimage: rsvp.status === 'no_show_settled' ? rsvp.paymentPreimage : null,
  };
}

function parseNonNegativeBigInt(value: string | bigint, field: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be non-negative`);
    return value;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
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

function normalizePubkeyInput(value: string, field: string): Hex {
  try {
    return normalizeCompressedPubkey(value);
  } catch {
    throw new TurnupError(
      400,
      'VALIDATION_ERROR',
      `${field} must be a valid 33-byte compressed secp256k1 pubkey (0x02/0x03 + 64 hex chars)`,
    );
  }
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof TurnupError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Unknown error';
}

interface PlannedPayout {
  recipientId: string;
  recipientName: string;
  recipientPubkey: Hex;
  reason: PayoutRecord['reason'];
  amount: bigint;
}

// ----------------------------------------------------------------------------
// Engine state persistence helpers (SimulatedFiberEngine / OfflineCkbClient)
// ----------------------------------------------------------------------------

function encodeComplex(value: unknown): unknown {
  if (typeof value === 'bigint') return { __t: 'bigint', v: value.toString() };
  if (value instanceof Uint8Array) {
    return { __t: 'bytes', v: Buffer.from(value).toString('base64') };
  }
  if (value instanceof Map) {
    return {
      __t: 'map',
      v: [...value.entries()].map(([k, v]) => [encodeComplex(k), encodeComplex(v)]),
    };
  }
  if (value instanceof Set) {
    return { __t: 'set', v: [...value.values()].map(encodeComplex) };
  }
  if (Array.isArray(value)) return value.map(encodeComplex);
  if (value === undefined) return { __t: 'undefined' };
  if (value === null) return null;
  if (typeof value === 'object') {
    return {
      __t: 'object',
      v: Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, encodeComplex(v)]),
    };
  }
  return value;
}

function decodeComplex(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const rec = value as Record<string, unknown>;
  if (rec.__t === 'bigint') return BigInt(String(rec.v));
  if (rec.__t === 'bytes') return new Uint8Array(Buffer.from(String(rec.v), 'base64'));
  if (rec.__t === 'undefined') return undefined;
  if (rec.__t === 'map') {
    const map = new Map<unknown, unknown>();
    for (const pair of rec.v as Array<[unknown, unknown]>) {
      map.set(decodeComplex(pair[0]), decodeComplex(pair[1]));
    }
    return map;
  }
  if (rec.__t === 'set') {
    const set = new Set<unknown>();
    for (const item of rec.v as unknown[]) set.add(decodeComplex(item));
    return set;
  }
  if (rec.__t === 'object') {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of rec.v as Array<[string, unknown]>) {
      obj[k] = decodeComplex(v);
    }
    return obj;
  }
  if (Array.isArray(value)) return value.map(decodeComplex);
  return value;
}

export function serializeEngineState(engine: unknown): string {
  const target = engine as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(engine as object)) {
    const value = target[key];
    if (typeof value === 'function') continue;
    fields[key] = encodeComplex(value);
  }
  return JSON.stringify({ version: 1, fields });
}

export function restoreEngineState(engine: unknown, serialized: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const rec = parsed as { version?: unknown; fields?: unknown };
  if (rec.version !== 1 || !rec.fields || typeof rec.fields !== 'object') return false;
  const target = engine as Record<string, unknown>;
  for (const [key, value] of Object.entries(rec.fields as Record<string, unknown>)) {
    target[key] = decodeComplex(value);
  }
  return true;
}

function isPersistenceTarget(engine: unknown, className: string): boolean {
  if (!engine || typeof engine !== 'object') return false;
  const maybe = engine as { constructor?: { name?: string } };
  return maybe.constructor?.name === className;
}

export class TurnupService {
  readonly db: TurnupDatabase;
  readonly fiber: FiberEngine;
  readonly ckb: CkbClient;
  private readonly now: () => number;
  private readonly holdPaymentWindowMs: number;
  private readonly listeners = new Set<TelemetryListener>();
  private readonly eventLocks = new Map<string, Promise<void>>();
  private clockOffsetMs = 0;

  constructor(options: TurnupServiceOptions) {
    this.db = options.db;
    this.fiber = options.fiber;
    this.ckb = options.ckb;
    this.now = options.now ?? (() => Date.now());
    this.holdPaymentWindowMs = options.holdPaymentWindowMs ?? DEFAULT_HOLD_PAYMENT_WINDOW_MS;
  }

  // -------------------------------------------------------------------------
  // Clock (server-controlled demo clock, never client supplied)
  // -------------------------------------------------------------------------

  currentNow(): number {
    return this.now() + this.clockOffsetMs;
  }

  setClockOffset(offsetMs: number): number {
    if (!Number.isFinite(offsetMs)) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'offsetMs must be a finite number');
    }
    this.clockOffsetMs = Math.trunc(offsetMs);
    return this.currentNow();
  }

  getClockOffset(): number {
    return this.clockOffsetMs;
  }

  // -------------------------------------------------------------------------
  // Per-event async mutex
  // -------------------------------------------------------------------------

  private async withEventLock<T>(eventId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.eventLocks.get(eventId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => next);
    this.eventLocks.set(eventId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.eventLocks.get(eventId) === chained) {
        this.eventLocks.delete(eventId);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Engine state persistence
  // -------------------------------------------------------------------------

  persistEngines(): void {
    try {
      const fiber = this.fiber as FiberEngine & {
        exportState?: () => string;
        importState?: (s: string) => void;
      };
      if (typeof fiber.exportState === 'function') {
        this.db.setRuntimeState('fiber_state', fiber.exportState(), this.currentNow());
      } else if (isPersistenceTarget(this.fiber, 'SimulatedFiberEngine')) {
        this.db.setRuntimeState('fiber_state', serializeEngineState(this.fiber), this.currentNow());
      }
      const ckb = this.ckb as CkbClient & {
        exportState?: () => string;
        importState?: (s: string) => void;
      };
      if (typeof ckb.exportState === 'function') {
        this.db.setRuntimeState('ckb_state', ckb.exportState(), this.currentNow());
      } else if (isPersistenceTarget(this.ckb, 'OfflineCkbClient')) {
        this.db.setRuntimeState('ckb_state', serializeEngineState(this.ckb), this.currentNow());
      }
    } catch {
      // Persistence of simulator snapshot should never break protocol mutations.
    }
  }

  restoreEngines(): { fiberRestored: boolean; ckbRestored: boolean } {
    let fiberRestored = false;
    let ckbRestored = false;
    const fiberState = this.db.getRuntimeState('fiber_state');
    if (fiberState) {
      const fiber = this.fiber as FiberEngine & { importState?: (s: string) => void };
      try {
        if (typeof fiber.importState === 'function') {
          fiber.importState(fiberState);
          fiberRestored = true;
        } else if (isPersistenceTarget(this.fiber, 'SimulatedFiberEngine')) {
          fiberRestored = restoreEngineState(this.fiber, fiberState);
        }
      } catch {
        fiberRestored = false;
      }
    }
    const ckbState = this.db.getRuntimeState('ckb_state');
    if (ckbState) {
      const ckb = this.ckb as CkbClient & { importState?: (s: string) => void };
      try {
        if (typeof ckb.importState === 'function') {
          ckb.importState(ckbState);
          ckbRestored = true;
        } else if (isPersistenceTarget(this.ckb, 'OfflineCkbClient')) {
          ckbRestored = restoreEngineState(this.ckb, ckbState);
        }
      } catch {
        ckbRestored = false;
      }
    }
    return { fiberRestored, ckbRestored };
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

  getRecentTelemetry(limit = 100, eventId?: string): TelemetryEvent[] {
    return this.db.listRecentTelemetry(limit, eventId);
  }

  getTelemetrySince(lastSeq: number, eventId?: string, limit = 500): TelemetryEvent[] {
    return this.db.listTelemetrySinceSeq(lastSeq, eventId, limit);
  }

  private emitTelemetry(
    kind: TelemetryEvent['kind'],
    summary: string,
    eventId: string | null,
    data: Record<string, unknown> = {},
  ): TelemetryEvent {
    const telemetry: TelemetryEvent = {
      id: `tel_${randomUUID()}`,
      timestamp: this.currentNow(),
      eventId,
      kind,
      summary,
      data,
    };
    const seq = this.db.insertTelemetry(telemetry);
    telemetry.seq = seq;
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
  // Auth helpers
  // -------------------------------------------------------------------------

  verifyHostToken(event: TurnupEvent | string, token: string | null | undefined): boolean {
    if (!token) return false;
    const ev = typeof event === 'string' ? this.db.getEvent(event) : event;
    if (!ev || !ev.hostTokenHash) return false;
    return timingSafeHexEqual(sha256Utf8(token), ev.hostTokenHash);
  }

  verifyKioskToken(event: TurnupEvent | string, token: string | null | undefined): boolean {
    if (!token) return false;
    const ev = typeof event === 'string' ? this.db.getEvent(event) : event;
    if (!ev || !ev.kioskTokenHash) return false;
    return timingSafeHexEqual(sha256Utf8(token), ev.kioskTokenHash);
  }

  private verifyRsvpSecret(rsvp: RsvpRecord, secret: string | null | undefined): boolean {
    if (!secret || !rsvp.rsvpSecretHash) return false;
    return timingSafeHexEqual(sha256Utf8(secret), rsvp.rsvpSecretHash);
  }

  getEvent(eventId: string): TurnupEvent | null {
    return this.db.getEvent(eventId);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  async createEvent(input: CreateEventInput): Promise<CreateEventResult> {
    const title = input.title?.trim() ?? '';
    const venue = input.venue?.trim() ?? '';
    const description = input.description?.trim() ?? '';
    if (!title) throw new TurnupError(400, 'VALIDATION_ERROR', 'title is required');
    if (title.length > 140) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'title must be at most 140 characters');
    }
    if (!venue) throw new TurnupError(400, 'VALIDATION_ERROR', 'venue is required');
    if (venue.length > 200) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'venue must be at most 200 characters');
    }
    if (description.length > 2000) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'description must be at most 2000 characters');
    }
    if (
      !Number.isInteger(input.capacity) ||
      input.capacity < 1 ||
      input.capacity > MAX_EVENT_CAPACITY
    ) {
      throw new TurnupError(
        400,
        'VALIDATION_ERROR',
        `capacity must be an integer between 1 and ${MAX_EVENT_CAPACITY}`,
      );
    }
    const hostPubkey = normalizePubkeyInput(input.hostPubkey, 'hostPubkey');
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

    const createdAt = this.currentNow();
    const startsAt = input.startsAt ?? createdAt + 60 * 60 * 1000;
    const checkinCutoffAt = input.checkinCutoffAt ?? startsAt + 2 * 60 * 60 * 1000;
    const earlyCancelDeadlineAt = input.earlyCancelDeadlineAt ?? startsAt;

    if (!Number.isFinite(startsAt) || !Number.isFinite(checkinCutoffAt) || !Number.isFinite(earlyCancelDeadlineAt)) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'Event timestamps must be finite numbers');
    }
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

    const hostToken = randomHex32();
    const kioskToken = randomHex32();
    const hostId = input.hostId?.trim() || 'host';
    const hostName = input.hostName?.trim() || 'Event Host';
    if (hostId.length > 120 || hostName.length > 140) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'hostId or hostName is too long');
    }

    let sponsorInvoiceAddress: string | null = null;
    let sponsorPaymentHash: Hex | null = null;
    if (input.splitMode === 'sponsor_boosted' && sponsorPoolShannons > 0n) {
      let invoice;
      try {
        invoice = await this.fiber.createStandardInvoice({
          amountShannons: sponsorPoolShannons.toString(),
          description: `Turnup sponsor pool: ${title}`,
        });
      } catch (err) {
        throw new TurnupError(
          502,
          'SPONSOR_INVOICE_FAILED',
          `Failed to create sponsor funding invoice: ${safeErrorMessage(err)}`,
        );
      }
      sponsorInvoiceAddress = invoice.invoiceAddress;
      sponsorPaymentHash = invoice.paymentHash;
    }

    const event: TurnupEvent = {
      id: `evt_${randomUUID()}`,
      slug: slugify(title),
      title,
      description,
      venue,
      hostId,
      hostName,
      hostPubkey,
      capacity: input.capacity,
      stakeShannons: stakeShannons.toString(),
      sponsorPoolShannons: sponsorPoolShannons.toString(),
      sponsorFundedShannons: '0',
      sponsorInvoiceAddress,
      sponsorPaymentHash,
      splitMode: input.splitMode,
      status: 'open',
      settlementPhase: 'idle',
      anchorStatus: 'anchored',
      startsAt,
      checkinCutoffAt,
      earlyCancelDeadlineAt,
      qrSecret: randomHex32(),
      hostTokenHash: sha256Utf8(hostToken),
      kioskTokenHash: sha256Utf8(kioskToken),
      createdAt,
      settledAt: null,
      ckbCreateTxHash: null,
      ckbSettleTxHash: null,
      attendanceMerkleRoot: null,
      totalForfeitedShannons: '0',
      totalDistributedShannons: '0',
      protocolFeeShannons: '0',
    };

    await this.withEventLock(event.id, async () => {
      this.db.saveEvent(event);
      this.emitTelemetry('event_created', `Event "${event.title}" created at ${event.venue}`, event.id, {
        title: event.title,
        venue: event.venue,
        capacity: event.capacity,
        stakeShannons: event.stakeShannons,
        splitMode: event.splitMode,
        sponsorPoolShannons: event.sponsorPoolShannons,
      });

      try {
        const receipt = await this.ckb.anchorEvent({
          eventId: event.id,
          hostPubkey: event.hostPubkey,
          stakeShannons: event.stakeShannons,
          splitMode: event.splitMode,
          checkinCutoffAt: event.checkinCutoffAt,
          capacity: event.capacity,
        });
        event.ckbCreateTxHash = receipt.txHash;
        event.anchorStatus = 'anchored';
        this.db.saveEvent(event);
        this.persistEngines();
        this.emitTelemetry(
          'ckb_event_anchored',
          `Event commitment anchored on CKB (${receipt.mode})`,
          event.id,
          {
            txHash: receipt.txHash,
            explorerUrl: receipt.explorerUrl,
            mode: receipt.mode,
            contractCodeHash: this.ckb.contractCodeHash,
          },
        );
      } catch (err) {
        event.anchorStatus = 'anchor_pending';
        this.db.saveEvent(event);
        this.emitTelemetry(
          'anchor_failed',
          `CKB anchor failed for "${event.title}"; retry pending`,
          event.id,
          { error: safeErrorMessage(err) },
        );
      }
    });

    return {
      event: toPublicEvent(event, this.currentNow()),
      hostToken,
      kioskToken,
    };
  }

  async retryAnchor(eventId: string): Promise<PublicTurnupEvent> {
    return this.withEventLock(eventId, async () => {
      const event = this.requireEvent(eventId);
      if (event.anchorStatus === 'anchored' && event.ckbCreateTxHash) {
        return toPublicEvent(event, this.currentNow());
      }
      try {
        const receipt = await this.ckb.anchorEvent({
          eventId: event.id,
          hostPubkey: event.hostPubkey,
          stakeShannons: event.stakeShannons,
          splitMode: event.splitMode,
          checkinCutoffAt: event.checkinCutoffAt,
          capacity: event.capacity,
        });
        event.ckbCreateTxHash = receipt.txHash;
        event.anchorStatus = 'anchored';
        this.db.saveEvent(event);
        this.persistEngines();
        this.emitTelemetry(
          'ckb_event_anchored',
          `Event commitment anchored on CKB (${receipt.mode})`,
          event.id,
          {
            txHash: receipt.txHash,
            explorerUrl: receipt.explorerUrl,
            mode: receipt.mode,
            contractCodeHash: this.ckb.contractCodeHash,
          },
        );
        return toPublicEvent(event, this.currentNow());
      } catch (err) {
        event.anchorStatus = 'anchor_pending';
        this.db.saveEvent(event);
        this.emitTelemetry('anchor_failed', `CKB anchor retry failed for "${event.title}"`, event.id, {
          error: safeErrorMessage(err),
        });
        throw new TurnupError(502, 'ANCHOR_FAILED', 'Failed to anchor event on CKB');
      }
    });
  }

  listEvents(): PublicTurnupEvent[] {
    const now = this.currentNow();
    return this.db.listEvents().map((event) => toPublicEvent(event, now));
  }

  private requireEvent(eventId: string): TurnupEvent {
    const event = this.db.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    return event;
  }

  private isPendingHoldLive(rsvp: RsvpRecord, now: number): boolean {
    if (rsvp.status !== 'pending_hold') return false;
    return rsvp.holdDeadlineAt === null || rsvp.holdDeadlineAt > now;
  }

  private countOccupiedSeats(rsvps: RsvpRecord[], now: number): number {
    return rsvps.filter(
      (rsvp) =>
        rsvp.status === 'held' ||
        rsvp.status === 'vip_confirmed' ||
        rsvp.status === 'checked_in' ||
        this.isPendingHoldLive(rsvp, now),
    ).length;
  }

  getEventDetails(
    eventId: string,
    options: { isHost?: boolean; rsvpSecret?: string } = {},
  ): EventDetails {
    const event = this.requireEvent(eventId);
    const now = this.currentNow();
    const rsvps = this.db.listRsvpsByEvent(eventId);
    const payouts = this.db.listPayoutsByEvent(eventId);

    const countStatus = (status: RsvpStatus): number =>
      rsvps.filter((rsvp) => rsvp.status === status).length;

    const occupiedSeats = this.countOccupiedSeats(rsvps, now);
    const stats: EventStats = {
      capacity: event.capacity,
      occupiedSeats,
      remainingSeats: Math.max(0, event.capacity - occupiedSeats),
      checkedInCount: countStatus('checked_in'),
      heldCount: countStatus('held'),
      pendingHoldCount: rsvps.filter((r) => this.isPendingHoldLive(r, now)).length,
      vipConfirmedCount: countStatus('vip_confirmed'),
      waitlistedCount: countStatus('waitlisted'),
      cancelledEarlyCount: countStatus('cancelled_early'),
      noShowCount: countStatus('no_show_settled'),
      expiredCount: countStatus('expired'),
      totalForfeitedShannons: event.totalForfeitedShannons,
      totalDistributedShannons: event.totalDistributedShannons,
      protocolFeeShannons: event.protocolFeeShannons,
    };

    const attendees = rsvps.map(toPublicAttendeeSummary);
    const viewerRsvp = options.rsvpSecret
      ? rsvps.find((r) => this.verifyRsvpSecret(r, options.rsvpSecret))
      : undefined;
    const viewer: EventDetails['viewer'] = options.isHost
      ? 'host'
      : viewerRsvp
        ? 'attendee'
        : 'public';

    return {
      event: toPublicEvent(event, now),
      rsvps: options.isHost ? rsvps.map(toPublicRsvp) : attendees,
      attendees,
      ...(viewerRsvp ? { viewerRsvp: toPublicRsvp(viewerRsvp) } : {}),
      payouts,
      stats,
      viewer,
    };
  }

  getEventBySlug(
    slug: string,
    options: { isHost?: boolean; rsvpSecret?: string } = {},
  ): EventDetails {
    const event = this.db.getEventBySlug(slug);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${slug}`);
    return this.getEventDetails(event.id, options);
  }

  private buildEventDetailsHost(eventId: string): EventDetails {
    return this.getEventDetails(eventId, { isHost: true });
  }

  // -------------------------------------------------------------------------
  // Reputation (canonical identity key = normalized compressed pubkey)
  // -------------------------------------------------------------------------

  private ensureReputation(params: {
    attendeeId: string;
    attendeeName: string;
    attendeePubkey: Hex;
  }): ReputationRecord {
    const pubkey = normalizePubkeyInput(params.attendeePubkey, 'attendeePubkey');
    const existing = this.db.getReputation(pubkey);
    if (existing) return existing;

    const tierInfo = computeReputationTier(0, 0);
    const record: ReputationRecord = {
      attendeePubkey: pubkey,
      attendeeId: params.attendeeId,
      attendeeName: params.attendeeName,
      attendedCount: 0,
      noShowCount: 0,
      earlyCancelCount: 0,
      totalEarnedShannons: '0',
      totalForfeitedShannons: '0',
      reliabilityScore: tierInfo.reliabilityScore,
      tier: tierInfo.tier,
      stakeMultiplier: tierInfo.stakeMultiplier,
      ckbReputationTxHash: null,
      updatedAt: this.currentNow(),
    };
    this.db.saveReputation(record);
    return record;
  }

  listReputation(): ReputationRecord[] {
    return this.db.listReputation();
  }

  getReputation(pubkeyOrId: string): ReputationRecord {
    if (isValidCompressedPubkey(pubkeyOrId)) {
      const normalized = normalizeCompressedPubkey(pubkeyOrId);
      const record = this.db.getReputation(normalized);
      if (record) return record;
      const tierInfo = computeReputationTier(0, 0);
      return {
        attendeePubkey: normalized,
        attendeeId: normalized,
        attendeeName: 'Unknown attendee',
        attendedCount: 0,
        noShowCount: 0,
        earlyCancelCount: 0,
        totalEarnedShannons: '0',
        totalForfeitedShannons: '0',
        reliabilityScore: tierInfo.reliabilityScore,
        tier: tierInfo.tier,
        stakeMultiplier: tierInfo.stakeMultiplier,
        ckbReputationTxHash: null,
        updatedAt: this.currentNow(),
      };
    }
    const byId = this.db.getReputationByAttendeeId(pubkeyOrId);
    if (!byId) {
      throw new TurnupError(404, 'REPUTATION_NOT_FOUND', `Reputation not found: ${pubkeyOrId}`);
    }
    return byId;
  }

  // -------------------------------------------------------------------------
  // RSVP + Hold Invoices + Sweeper + Waitlist
  // -------------------------------------------------------------------------

  private computeHoldExpiryDelta(event: TurnupEvent, now: number): number {
    const desiredDelta = event.checkinCutoffAt + SETTLE_TLC_BUFFER_MS - now;
    if (desiredDelta > MAX_HOLD_TLC_DELTA_MS) {
      throw new TurnupError(
        400,
        'HOLD_WINDOW_TOO_EARLY',
        'Event is more than 14 days away; Hold Invoices open within 14 days of check-in cutoff',
      );
    }
    return Math.max(MIN_HOLD_TLC_DELTA_MS, desiredDelta);
  }

  async rsvpForEvent(input: RsvpForEventInput): Promise<RsvpResult> {
    const attendeeId = input.attendeeId?.trim() ?? '';
    const attendeeName = input.attendeeName?.trim() ?? '';
    if (!attendeeId) throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeId is required');
    if (attendeeId.length > 120) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeId is too long');
    }
    if (!attendeeName) throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeName is required');
    if (attendeeName.length > 140) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeName is too long');
    }
    const attendeePubkey = normalizePubkeyInput(input.attendeePubkey, 'attendeePubkey');
    const attendeeCkbAddress = input.attendeeCkbAddress ?? '';
    if (attendeeCkbAddress.length > 300) {
      throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeCkbAddress is too long');
    }

    return this.withEventLock(input.eventId, async () => {
      const event = this.requireEvent(input.eventId);
      if (event.status !== 'open' && event.status !== 'checkin_open') {
        throw new TurnupError(409, 'EVENT_NOT_OPEN', 'Event is not accepting RSVPs');
      }
      const now = this.currentNow();
      if (now > event.checkinCutoffAt) {
        throw new TurnupError(409, 'EVENT_CLOSED', 'Event RSVP window has closed');
      }

      await this.sweepExpiredHoldsLocked(event, now);

      // B1: If autoPayFromNodeId is used, ensure the managed node exists and owns attendeePubkey.
      let demoNodeOwnsPubkey = false;
      if (input.autoPayFromNodeId) {
        const payerNode = this.fiber
          .getParticipants()
          .find((p) => p.id === input.autoPayFromNodeId);
        if (!payerNode || payerNode.role === 'hub') {
          throw new TurnupError(
            400,
            'INVALID_DEMO_NODE',
            `Unknown or non-payer demo node: ${input.autoPayFromNodeId}`,
          );
        }
        if (payerNode.pubkey.toLowerCase() !== attendeePubkey) {
          throw new TurnupError(
            403,
            'DEMO_NODE_PUBKEY_MISMATCH',
            'Demo auto-pay node pubkey must match attendeePubkey',
          );
        }
        demoNodeOwnsPubkey = Boolean(input.demoAdminVerified);
      }

      const existingReputation = this.db.getReputation(attendeePubkey);
      const existingIdentityHash = this.db.getIdentityTokenHash(attendeePubkey);

      // B2 (C8): Proof of pubkey ownership before reusing an existing identity or claiming VIP 0x tier.
      const hasValidIdentityToken = Boolean(
        existingIdentityHash &&
          input.identityToken &&
          timingSafeHexEqual(sha256Utf8(input.identityToken), existingIdentityHash),
      );
      const pubkeyProven = hasValidIdentityToken || demoNodeOwnsPubkey;

      if (existingReputation) {
        const existingTier = computeReputationTier(
          existingReputation.attendedCount,
          existingReputation.noShowCount,
        );
        if ((existingIdentityHash || existingTier.tier === 'vip') && !pubkeyProven) {
          throw new TurnupError(
            403,
            'PUBKEY_OWNERSHIP_REQUIRED',
            'Valid identityToken required to RSVP with this pubkey',
          );
        }
      }

      const reputation = this.ensureReputation({
        attendeeId,
        attendeeName,
        attendeePubkey,
      });

      let issuedIdentityToken: string | undefined;
      if (!existingIdentityHash) {
        issuedIdentityToken = randomHex32();
        this.db.setIdentityTokenHash(attendeePubkey, sha256Utf8(issuedIdentityToken));
      }

      const tierInfo = computeReputationTier(reputation.attendedCount, reputation.noShowCount);
      if (
        reputation.reliabilityScore !== tierInfo.reliabilityScore ||
        reputation.tier !== tierInfo.tier ||
        reputation.stakeMultiplier !== tierInfo.stakeMultiplier ||
        reputation.attendeeId !== attendeeId ||
        reputation.attendeeName !== attendeeName
      ) {
        reputation.attendeeId = attendeeId;
        reputation.attendeeName = attendeeName;
        reputation.reliabilityScore = tierInfo.reliabilityScore;
        reputation.tier = tierInfo.tier;
        reputation.stakeMultiplier = tierInfo.stakeMultiplier;
        reputation.updatedAt = now;
        this.db.saveReputation(reputation);
      }

      const requiredStakeShannons = (
        BigInt(event.stakeShannons) * BigInt(tierInfo.stakeMultiplier)
      ).toString();
      const rsvpSecret = randomHex32();
      const rsvpSecretHash = sha256Utf8(rsvpSecret);
      let mode: 'waitlisted' | 'vip' | 'hold' = 'hold';
      let finalExpiryDeltaMs = 0;
      let reserved: RsvpRecord;

      try {
        reserved = this.db.transaction(() => {
          const existingRsvps = this.db.listRsvpsByEvent(event.id);
          const duplicate = existingRsvps.find(
            (r) =>
              r.attendeePubkey.toLowerCase() === attendeePubkey &&
              DUPLICATE_BLOCKING_STATUSES.includes(r.status),
          );
          if (duplicate) {
            throw new TurnupError(
              409,
              'DUPLICATE_RSVP',
              'Attendee already has an active RSVP for this event',
            );
          }

          const occupiedSeats = this.countOccupiedSeats(existingRsvps, now);
          const rsvp: RsvpRecord = {
            id: `rsvp_${randomUUID()}`,
            eventId: event.id,
            attendeeId,
            attendeeName,
            attendeePubkey,
            attendeeCkbAddress,
            status: 'pending_hold',
            reputationTier: tierInfo.tier,
            stakeMultiplier: tierInfo.stakeMultiplier,
            requiredStakeShannons,
            rsvpSecretHash,
            holdDeadlineAt: null,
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
            reputationApplied: false,
            createdAt: now,
            updatedAt: now,
          };

          if (occupiedSeats >= event.capacity) {
            const maxWaitlistPosition = existingRsvps
              .filter((r) => r.status === 'waitlisted')
              .reduce((max, r) => Math.max(max, r.waitlistPosition ?? 0), 0);
            rsvp.status = 'waitlisted';
            rsvp.waitlistPosition = maxWaitlistPosition + 1;
            mode = 'waitlisted';
          } else if (tierInfo.stakeMultiplier === 0) {
            rsvp.status = 'vip_confirmed';
            rsvp.requiredStakeShannons = '0';
            mode = 'vip';
          } else {
            rsvp.holdDeadlineAt = now + this.holdPaymentWindowMs;
            finalExpiryDeltaMs = this.computeHoldExpiryDelta(event, now);
            mode = 'hold';
          }

          this.db.saveRsvp(rsvp);
          return rsvp;
        });
      } catch (err) {
        if (err instanceof TurnupError) throw err;
        if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
          throw new TurnupError(
            409,
            'DUPLICATE_RSVP',
            'Attendee already has an active RSVP for this event',
          );
        }
        throw err;
      }

      if (reserved.status === 'waitlisted') {
        this.emitTelemetry(
          'rsvp_waitlisted',
          `${attendeeName} joined the waitlist at position ${reserved.waitlistPosition}`,
          event.id,
          {
            rsvpId: reserved.id,
            attendeeId,
            waitlistPosition: reserved.waitlistPosition,
          },
        );
        return {
          rsvp: toPublicRsvp(reserved),
          rsvpSecret,
          ...(issuedIdentityToken ? { identityToken: issuedIdentityToken } : {}),
        };
      }

      if (reserved.status === 'vip_confirmed') {
        this.emitTelemetry(
          'rsvp_vip_confirmed',
          `${attendeeName} confirmed as VIP (0x deposit, no Hold Invoice)`,
          event.id,
          {
            rsvpId: reserved.id,
            attendeeId,
            tier: tierInfo.tier,
            reliabilityScore: tierInfo.reliabilityScore,
          },
        );
        return {
          rsvp: toPublicRsvp(reserved),
          rsvpSecret,
          ...(issuedIdentityToken ? { identityToken: issuedIdentityToken } : {}),
        };
      }

      let invoice;
      try {
        invoice = await this.fiber.createHoldInvoice({
          amountShannons: requiredStakeShannons,
          description: `Turnup RSVP: ${event.title}`,
          expirySeconds: Math.max(1, Math.ceil(this.holdPaymentWindowMs / 1000)),
          finalExpiryDeltaMs,
        });
      } catch (err) {
        this.db.deleteRsvp(reserved.id);
        throw new TurnupError(
          502,
          'HOLD_INVOICE_FAILED',
          `Failed to create Hold Invoice: ${safeErrorMessage(err)}`,
        );
      }
      this.persistEngines();

      const transitioned = this.db.updateRsvpStatusIf(reserved.id, 'pending_hold', {
        paymentHash: invoice.paymentHash,
        paymentPreimage: invoice.paymentPreimage,
        invoiceAddress: invoice.invoiceAddress,
        invoiceStatus: invoice.status,
        holdDeadlineAt: reserved.holdDeadlineAt,
        updatedAt: now,
      });
      if (!transitioned) {
        this.db.deleteRsvp(reserved.id);
        throw new TurnupError(409, 'CONCURRENT_MODIFICATION', 'RSVP state changed unexpectedly');
      }

      this.emitTelemetry(
        'rsvp_hold_created',
        `Hold Invoice created for ${attendeeName} (${tierInfo.stakeMultiplier}x stake)`,
        event.id,
        {
          rsvpId: reserved.id,
          attendeeId,
          paymentHash: invoice.paymentHash,
          invoiceAddress: invoice.invoiceAddress,
          amountShannons: requiredStakeShannons,
          tier: tierInfo.tier,
          holdDeadlineAt: reserved.holdDeadlineAt,
        },
      );

      let latest = this.db.getRsvp(reserved.id)!;
      if (input.autoPayFromNodeId) {
        let paid;
        try {
          paid = await this.fiber.payHoldInvoiceFromNode({
            payerNodeId: input.autoPayFromNodeId,
            invoiceAddress: invoice.invoiceAddress,
            paymentHash: invoice.paymentHash,
          });
        } catch (err) {
          // Clean up unpaid reservation so the attendee is not locked out for 10 min
          try {
            await this.fiber.cancelHoldInvoice(invoice.paymentHash);
          } catch {
            // ignore cleanup error
          }
          this.db.deleteRsvp(reserved.id);
          this.persistEngines();
          this.emitTelemetry('settle_error', `Hold payment failed for ${attendeeName}`, event.id, {
            rsvpId: reserved.id,
            error: safeErrorMessage(err),
          });
          throw new TurnupError(
            502,
            'HOLD_PAYMENT_FAILED',
            `Hold payment failed: ${safeErrorMessage(err)}`,
          );
        }
        this.persistEngines();
        if (paid.status !== 'Received') {
          try {
            await this.fiber.cancelHoldInvoice(invoice.paymentHash);
          } catch {
            // ignore cleanup error
          }
          this.db.deleteRsvp(reserved.id);
          this.persistEngines();
          throw new TurnupError(
            502,
            'HOLD_PAYMENT_FAILED',
            `Demo node payment did not reach Received state (got ${paid.status}/${paid.paymentStatus})`,
          );
        }
        const lockedNow = this.currentNow();
        this.db.updateRsvpStatusIf(reserved.id, 'pending_hold', {
          status: 'held',
          invoiceStatus: 'Received',
          holdLockedAt: lockedNow,
          holdDeadlineAt: null,
          updatedAt: lockedNow,
        });
        latest = this.db.getRsvp(reserved.id)!;
        this.emitTelemetry(
          'rsvp_hold_locked',
          `Hold locked for ${attendeeName} via ${input.autoPayFromNodeId}`,
          event.id,
          {
            rsvpId: reserved.id,
            attendeeId,
            paymentHash: invoice.paymentHash,
            amountShannons: requiredStakeShannons,
          },
        );
      }

      return {
        rsvp: toPublicRsvp(latest),
        rsvpSecret,
        ...(issuedIdentityToken ? { identityToken: issuedIdentityToken } : {}),
      };
    });
  }

  async syncExternalHoldPayment(rsvpId: string): Promise<PublicRsvpRecord> {
    const initial = this.db.getRsvp(rsvpId);
    if (!initial) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    return this.withEventLock(initial.eventId, async () => {
      const rsvp = this.db.getRsvp(rsvpId);
      if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
      if (rsvp.status === 'held') return toPublicRsvp(rsvp);
      if (rsvp.status !== 'pending_hold' || !rsvp.paymentHash) {
        throw new TurnupError(409, 'INVALID_RSVP_STATE', `RSVP is ${rsvp.status}, not pending_hold`);
      }
      const event = this.requireEvent(rsvp.eventId);
      const now = this.currentNow();
      let invoiceStatus: FiberInvoiceStatus;
      try {
        invoiceStatus = await this.fiber.getInvoiceStatus(rsvp.paymentHash);
      } catch (err) {
        throw new TurnupError(
          502,
          'INVOICE_STATUS_FAILED',
          `Failed to query Hold Invoice status: ${safeErrorMessage(err)}`,
        );
      }

      if (invoiceStatus === 'Received' || invoiceStatus === 'Paid') {
        this.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
          status: 'held',
          invoiceStatus,
          holdLockedAt: now,
          holdDeadlineAt: null,
          updatedAt: now,
        });
        this.persistEngines();
        const latest = this.db.getRsvp(rsvp.id)!;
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
        return toPublicRsvp(latest);
      }

      if (invoiceStatus === 'Cancelled' || invoiceStatus === 'Expired') {
        const transitioned = this.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
          status: 'expired',
          invoiceStatus,
          holdDeadlineAt: null,
          waitlistPosition: null,
          updatedAt: now,
        });
        this.persistEngines();
        if (transitioned) {
          this.emitTelemetry('hold_expired', `Hold expired for ${rsvp.attendeeName}`, event.id, {
            rsvpId: rsvp.id,
            attendeeId: rsvp.attendeeId,
            paymentHash: rsvp.paymentHash,
          });
          await this.promoteNextWaitlistedLocked(event, now);
        }
        return toPublicRsvp(this.db.getRsvp(rsvp.id)!);
      }

      this.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
        invoiceStatus,
        updatedAt: now,
      });
      this.persistEngines();
      return toPublicRsvp(this.db.getRsvp(rsvp.id)!);
    });
  }

  async sweepExpiredHolds(eventId?: string): Promise<SweepResult> {
    if (eventId) {
      return this.withEventLock(eventId, async () => {
        const event = this.requireEvent(eventId);
        return this.sweepExpiredHoldsLocked(event, this.currentNow());
      });
    }
    const combined: SweepResult = { expiredRsvpIds: [], promoted: [] };
    for (const ev of this.db.listEvents()) {
      const result = await this.withEventLock(ev.id, async () => {
        const event = this.db.getEvent(ev.id);
        if (!event) return { expiredRsvpIds: [], promoted: [] } as SweepResult;
        return this.sweepExpiredHoldsLocked(event, this.currentNow());
      });
      combined.expiredRsvpIds.push(...result.expiredRsvpIds);
      combined.promoted.push(...result.promoted);
    }
    return combined;
  }

  private async sweepExpiredHoldsLocked(event: TurnupEvent, now: number): Promise<SweepResult> {
    const result: SweepResult = { expiredRsvpIds: [], promoted: [] };
    if (event.status === 'settled' || event.status === 'cancelled') return result;
    const rsvps = this.db.listRsvpsByEvent(event.id);
    for (const rsvp of rsvps) {
      if (rsvp.status !== 'pending_hold') continue;
      if (rsvp.holdDeadlineAt === null || rsvp.holdDeadlineAt > now) continue;

      let invoiceStatus: FiberInvoiceStatus | null = rsvp.invoiceStatus;
      if (rsvp.paymentHash) {
        let observed: FiberInvoiceStatus | null = null;
        try {
          observed = await this.fiber.getInvoiceStatus(rsvp.paymentHash);
        } catch {
          observed = null;
        }
        if (observed === 'Received' || observed === 'Paid') {
          const locked = this.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
            status: 'held',
            invoiceStatus: observed,
            holdLockedAt: now,
            holdDeadlineAt: null,
            updatedAt: now,
          });
          if (locked) {
            this.emitTelemetry(
              'rsvp_hold_locked',
              `Hold locked for ${rsvp.attendeeName} before expiry`,
              event.id,
              {
                rsvpId: rsvp.id,
                attendeeId: rsvp.attendeeId,
                paymentHash: rsvp.paymentHash,
                amountShannons: rsvp.requiredStakeShannons,
              },
            );
          }
          continue;
        }
        if (observed === 'Open' || observed === null) {
          try {
            const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
            invoiceStatus = cancelled.status;
            this.persistEngines();
          } catch {
            invoiceStatus = observed;
          }
        } else {
          invoiceStatus = observed;
        }
      }

      const expired = this.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
        status: 'expired',
        invoiceStatus,
        holdDeadlineAt: null,
        waitlistPosition: null,
        updatedAt: now,
      });
      if (expired) {
        result.expiredRsvpIds.push(rsvp.id);
        this.emitTelemetry('hold_expired', `Unpaid hold expired for ${rsvp.attendeeName}`, event.id, {
          rsvpId: rsvp.id,
          attendeeId: rsvp.attendeeId,
          paymentHash: rsvp.paymentHash,
          amountShannons: rsvp.requiredStakeShannons,
        });
        const promoted = await this.promoteNextWaitlistedLocked(event, now);
        if (promoted) result.promoted.push(promoted);
      }
    }
    return result;
  }

  private async promoteNextWaitlistedLocked(
    event: TurnupEvent,
    now: number,
  ): Promise<PublicRsvpRecord | null> {
    const allRsvps = this.db.listRsvpsByEvent(event.id);
    const waitlisted = allRsvps
      .filter((r) => r.status === 'waitlisted')
      .sort(
        (a, b) =>
          (a.waitlistPosition ?? Number.MAX_SAFE_INTEGER) -
            (b.waitlistPosition ?? Number.MAX_SAFE_INTEGER) ||
          a.createdAt - b.createdAt,
      );
    const next = waitlisted[0];
    if (!next) return null;

    const latestRep = this.db.getReputation(next.attendeePubkey);
    let tierInfo = computeReputationTier(0, 0);
    if (latestRep) {
      tierInfo = computeReputationTier(latestRep.attendedCount, latestRep.noShowCount);
      next.reputationTier = tierInfo.tier;
      next.stakeMultiplier = tierInfo.stakeMultiplier;
    }

    let data: Record<string, unknown>;
    if (tierInfo.stakeMultiplier === 0) {
      const transitioned = this.db.updateRsvpStatusIf(next.id, 'waitlisted', {
        status: 'vip_confirmed',
        reputationTier: tierInfo.tier,
        stakeMultiplier: 0,
        requiredStakeShannons: '0',
        paymentHash: null,
        paymentPreimage: null,
        invoiceAddress: null,
        invoiceStatus: null,
        waitlistPosition: null,
        holdDeadlineAt: null,
        updatedAt: now,
      });
      if (!transitioned) return null;
      data = {
        rsvpId: next.id,
        attendeeId: next.attendeeId,
        tier: tierInfo.tier,
        depositShannons: '0',
      };
    } else {
      const desiredDelta = event.checkinCutoffAt + SETTLE_TLC_BUFFER_MS - now;
      if (desiredDelta > MAX_HOLD_TLC_DELTA_MS) return null;
      const finalExpiryDeltaMs = Math.max(MIN_HOLD_TLC_DELTA_MS, desiredDelta);
      const requiredStakeShannons = (
        BigInt(event.stakeShannons) * BigInt(tierInfo.stakeMultiplier)
      ).toString();
      let invoice;
      try {
        invoice = await this.fiber.createHoldInvoice({
          amountShannons: requiredStakeShannons,
          description: `Turnup RSVP (waitlist promotion): ${event.title}`,
          expirySeconds: Math.max(1, Math.ceil(this.holdPaymentWindowMs / 1000)),
          finalExpiryDeltaMs,
        });
      } catch (err) {
        throw new TurnupError(
          502,
          'HOLD_INVOICE_FAILED',
          `Failed to create promoted Hold Invoice: ${safeErrorMessage(err)}`,
        );
      }
      this.persistEngines();
      const holdDeadlineAt = now + this.holdPaymentWindowMs;
      const transitioned = this.db.updateRsvpStatusIf(next.id, 'waitlisted', {
        status: 'pending_hold',
        reputationTier: tierInfo.tier,
        stakeMultiplier: tierInfo.stakeMultiplier,
        requiredStakeShannons,
        paymentHash: invoice.paymentHash,
        paymentPreimage: invoice.paymentPreimage,
        invoiceAddress: invoice.invoiceAddress,
        invoiceStatus: invoice.status,
        holdDeadlineAt,
        waitlistPosition: null,
        updatedAt: now,
      });
      if (!transitioned) {
        try {
          await this.fiber.cancelHoldInvoice(invoice.paymentHash);
        } catch {
          // ignore
        }
        return null;
      }
      data = {
        rsvpId: next.id,
        attendeeId: next.attendeeId,
        tier: tierInfo.tier,
        paymentHash: invoice.paymentHash,
        invoiceAddress: invoice.invoiceAddress,
        amountShannons: requiredStakeShannons,
        holdDeadlineAt,
      };
    }

    const remaining = waitlisted.slice(1);
    this.db.transaction(() => {
      remaining.forEach((r, index) => {
        this.db.updateRsvpStatusIf(r.id, 'waitlisted', {
          waitlistPosition: index + 1,
          updatedAt: now,
        });
      });
    });

    const latest = this.db.getRsvp(next.id)!;
    this.emitTelemetry(
      'rsvp_waitlist_promoted',
      `${next.attendeeName} promoted from waitlist into a ${latest.status} seat`,
      event.id,
      { ...data, newStatus: latest.status },
    );
    return toPublicRsvp(latest);
  }

  // -------------------------------------------------------------------------
  // Early Cancellation + Waitlist Auto-Swap
  // -------------------------------------------------------------------------

  async cancelRsvpEarly(
    rsvpId: string,
    options: CancelRsvpOptions = {},
  ): Promise<CancelRsvpResult> {
    const initial = this.db.getRsvp(rsvpId);
    if (!initial) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    return this.withEventLock(initial.eventId, async () => {
      const rsvp = this.db.getRsvp(rsvpId);
      if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
      const event = this.requireEvent(rsvp.eventId);
      const force = options.force === true;
      const now = this.currentNow();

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
      if (now > event.earlyCancelDeadlineAt && !force) {
        throw new TurnupError(
          400,
          'EARLY_CANCEL_DEADLINE_PASSED',
          'Early cancel deadline has passed',
        );
      }
      if (!force && !this.verifyRsvpSecret(rsvp, options.rsvpSecret)) {
        throw new TurnupError(
          401,
          'UNAUTHORIZED',
          'Valid rsvpSecret or host token required to cancel this RSVP',
        );
      }

      const previousStatus = rsvp.status;
      const wasSeated = ['held', 'pending_hold', 'vip_confirmed'].includes(previousStatus);
      const hadInvoice =
        Boolean(rsvp.paymentHash) &&
        (previousStatus === 'held' || previousStatus === 'pending_hold');
      let invoiceStatus = rsvp.invoiceStatus;

      if (hadInvoice && rsvp.paymentHash) {
        try {
          const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
          invoiceStatus = cancelled.status;
          this.persistEngines();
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
        } catch (err) {
          if (err instanceof Error && /already.?cancel/i.test(err.message)) {
            invoiceStatus = 'Cancelled';
          } else {
            throw new TurnupError(
              502,
              'HOLD_CANCEL_FAILED',
              `Failed to cancel Hold Invoice: ${safeErrorMessage(err)}`,
            );
          }
        }
      }

      const transitioned = this.db.updateRsvpStatusIf(rsvp.id, previousStatus, {
        status: 'cancelled_early',
        waitlistPosition: null,
        holdDeadlineAt: null,
        invoiceStatus,
        updatedAt: now,
      });
      if (!transitioned) {
        throw new TurnupError(409, 'CONCURRENT_MODIFICATION', 'RSVP state changed unexpectedly');
      }

      const latest = this.db.getRsvp(rsvp.id)!;
      this.db.transaction(() => {
        const reputation = this.ensureReputation({
          attendeeId: latest.attendeeId,
          attendeeName: latest.attendeeName,
          attendeePubkey: latest.attendeePubkey,
        });
        reputation.attendeeId = latest.attendeeId;
        reputation.attendeeName = latest.attendeeName;
        reputation.earlyCancelCount += 1;
        const tierInfo = computeReputationTier(reputation.attendedCount, reputation.noShowCount);
        reputation.reliabilityScore = tierInfo.reliabilityScore;
        reputation.tier = tierInfo.tier;
        reputation.stakeMultiplier = tierInfo.stakeMultiplier;
        reputation.updatedAt = now;
        this.db.saveReputation(reputation);
      });

      this.emitTelemetry(
        'rsvp_cancelled_early',
        `${latest.attendeeName} cancelled early with $0 fee`,
        event.id,
        {
          rsvpId: latest.id,
          attendeeId: latest.attendeeId,
          previousStatus,
          paymentHash: latest.paymentHash,
        },
      );

      let promoted: PublicRsvpRecord | null = null;
      if (wasSeated) {
        promoted = await this.promoteNextWaitlistedLocked(event, now);
      }

      return { rsvp: toPublicRsvp(this.db.getRsvp(rsvp.id)!), promoted };
    });
  }

  // -------------------------------------------------------------------------
  // Rotating QR Door Check-In
  // -------------------------------------------------------------------------

  getLiveDoorQr(eventId: string, nowMs?: number) {
    const event = this.requireEvent(eventId);
    return generateRotatingQr(event.id, event.qrSecret, nowMs ?? this.currentNow());
  }

  async checkInAttendee(input: CheckInAttendeeInput): Promise<CheckInResult> {
    return this.withEventLock(input.eventId, async () => {
      const event = this.requireEvent(input.eventId);
      if (event.status !== 'open' && event.status !== 'checkin_open') {
        throw new TurnupError(409, 'EVENT_NOT_CHECKIN_OPEN', `Event is ${event.status}`);
      }
      const now = this.currentNow();
      const hostOverride = input.hostOverride === true;
      const rsvps = this.db.listRsvpsByEvent(event.id);

      let rsvp: RsvpRecord | undefined;
      if (input.rsvpId) {
        rsvp = rsvps.find((r) => r.id === input.rsvpId);
      }
      let secretMatch: RsvpRecord | undefined;
      if (input.rsvpSecret) {
        secretMatch = rsvps.find((r) => this.verifyRsvpSecret(r, input.rsvpSecret));
        if (!secretMatch) {
          if (!hostOverride) {
            throw new TurnupError(401, 'UNAUTHORIZED', 'Invalid rsvpSecret');
          }
        } else if (rsvp && rsvp.id !== secretMatch.id) {
          if (!hostOverride) {
            throw new TurnupError(401, 'UNAUTHORIZED', 'rsvpSecret does not match rsvpId');
          }
        } else if (!rsvp) {
          rsvp = secretMatch;
        }
      }
      if (!rsvp && !hostOverride) {
        throw new TurnupError(
          401,
          'UNAUTHORIZED',
          'Valid rsvpSecret or host/kiosk token required for check-in',
        );
      }
      if (!rsvp && hostOverride) {
        if (!input.attendeeId) {
          throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeId or rsvpId is required');
        }
        rsvp =
          rsvps.find((r) => r.attendeeId === input.attendeeId && r.status === 'held') ??
          rsvps.find((r) => r.attendeeId === input.attendeeId && r.status === 'vip_confirmed') ??
          rsvps.find((r) => r.attendeeId === input.attendeeId);
      }

      if (!rsvp) {
        throw new TurnupError(
          404,
          'RSVP_NOT_FOUND',
          `No RSVP found for attendee ${input.attendeeId ?? input.rsvpId ?? ''}`,
        );
      }
      if (rsvp.status === 'checked_in') {
        throw new TurnupError(409, 'INVALID_RSVP_STATE', 'Attendee is already checked in');
      }
      if (rsvp.status !== 'held' && rsvp.status !== 'vip_confirmed') {
        throw new TurnupError(
          409,
          'INVALID_RSVP_STATE',
          `RSVP is in status "${rsvp.status}", not eligible for check-in`,
        );
      }

      const opensAt = event.startsAt - CHECKIN_EARLY_GRACE_MS;
      if (now < opensAt) {
        throw new TurnupError(
          400,
          'CHECKIN_NOT_OPEN',
          'Check-in has not opened yet (opens 15 minutes before event start)',
        );
      }
      if (now > event.checkinCutoffAt) {
        throw new TurnupError(400, 'CHECKIN_CLOSED', 'Check-in window has closed at cutoff');
      }

      const qrCheck = verifyRotatingQr({
        eventId: event.id,
        qrSecret: event.qrSecret,
        tokenOrEncoded: input.qrToken ?? '',
        nowMs: now,
      });
      if (!qrCheck.valid) {
        throw new TurnupError(400, 'INVALID_QR_TOKEN', qrCheck.reason ?? 'Invalid QR token');
      }

      const previousStatus = rsvp.status;
      let invoiceStatus = rsvp.invoiceStatus;
      if (rsvp.status === 'held') {
        if (!rsvp.paymentHash) {
          throw new TurnupError(500, 'MISSING_PAYMENT_HASH', 'Held RSVP has no payment hash');
        }
        let latencyMs = 0;
        try {
          const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
          invoiceStatus = cancelled.status;
          latencyMs = cancelled.latencyMs;
        } catch (err) {
          if (err instanceof Error && /already.?cancel/i.test(err.message)) {
            invoiceStatus = 'Cancelled';
          } else {
            throw new TurnupError(
              502,
              'HOLD_CANCEL_FAILED',
              `Failed to cancel Hold Invoice: ${safeErrorMessage(err)}`,
            );
          }
        }
        this.persistEngines();
        this.emitTelemetry(
          'hold_cancelled_zero_fee',
          `Hold cancelled at $0 fee on check-in for ${rsvp.attendeeName}`,
          event.id,
          {
            rsvpId: rsvp.id,
            attendeeId: rsvp.attendeeId,
            paymentHash: rsvp.paymentHash,
            latencyMs,
            feeShannons: '0',
          },
        );
      }

      const receiptSig = signCheckinReceipt({
        eventId: event.id,
        attendeeId: rsvp.attendeeId,
        checkedInAt: now,
        qrSecret: event.qrSecret,
      });

      const transitioned = this.db.updateRsvpStatusIf(rsvp.id, previousStatus, {
        status: 'checked_in',
        checkedInAt: now,
        checkinReceiptSig: receiptSig,
        invoiceStatus,
        holdDeadlineAt: null,
        updatedAt: now,
      });
      if (!transitioned) {
        throw new TurnupError(409, 'CONCURRENT_MODIFICATION', 'RSVP state changed unexpectedly');
      }

      if (event.status === 'open') {
        event.status = 'checkin_open';
        this.db.saveEvent(event);
      }

      const latest = this.db.getRsvp(rsvp.id)!;
      this.emitTelemetry(
        'checkin_verified',
        `${latest.attendeeName} verified at the door (rotating QR window ${qrCheck.matchedWindow})`,
        event.id,
        {
          rsvpId: latest.id,
          attendeeId: latest.attendeeId,
          matchedWindow: qrCheck.matchedWindow,
          receiptSig,
          checkedInAt: now,
        },
      );

      return {
        rsvp: toPublicRsvp(latest),
        event: toPublicEvent(event, now),
        receiptSig,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Sponsor Pool Funding (C1: zero hub drain)
  // -------------------------------------------------------------------------

  async fundSponsorPool(
    eventId: string,
    options: { payerNodeId?: string } = {},
  ): Promise<SponsorFundingResult> {
    return this.withEventLock(eventId, async () => {
      const event = this.requireEvent(eventId);
      if (!event.sponsorPaymentHash || !event.sponsorInvoiceAddress) {
        throw new TurnupError(400, 'NO_SPONSOR_POOL', 'Event has no sponsor funding invoice');
      }
      if (BigInt(event.sponsorFundedShannons) >= BigInt(event.sponsorPoolShannons)) {
        return { event: toPublicEvent(event, this.currentNow()), funded: true, invoiceStatus: 'Paid' };
      }
      if (options.payerNodeId) {
        try {
          await this.fiber.payStandardInvoiceFromNode({
            payerNodeId: options.payerNodeId,
            invoiceAddress: event.sponsorInvoiceAddress,
            paymentHash: event.sponsorPaymentHash,
          });
        } catch (err) {
          throw new TurnupError(
            502,
            'SPONSOR_FUNDING_FAILED',
            `Sponsor invoice payment failed: ${safeErrorMessage(err)}`,
          );
        }
        this.persistEngines();
      }
      let status: FiberInvoiceStatus;
      try {
        status = await this.fiber.getInvoiceStatus(event.sponsorPaymentHash);
      } catch (err) {
        throw new TurnupError(
          502,
          'SPONSOR_STATUS_FAILED',
          `Failed to query sponsor invoice status: ${safeErrorMessage(err)}`,
        );
      }
      this.persistEngines();
      if (status === 'Paid') {
        event.sponsorFundedShannons = event.sponsorPoolShannons;
        this.db.saveEvent(event);
        this.emitTelemetry(
          'sponsor_pool_funded',
          `Sponsor pool funded with ${event.sponsorPoolShannons} Shannons`,
          event.id,
          {
            sponsorPoolShannons: event.sponsorPoolShannons,
            sponsorFundedShannons: event.sponsorFundedShannons,
            paymentHash: event.sponsorPaymentHash,
            invoiceAddress: event.sponsorInvoiceAddress,
          },
        );
        return { event: toPublicEvent(event, this.currentNow()), funded: true, invoiceStatus: status };
      }
      return { event: toPublicEvent(event, this.currentNow()), funded: false, invoiceStatus: status };
    });
  }

  // -------------------------------------------------------------------------
  // Host Cancel Event
  // -------------------------------------------------------------------------

  async cancelEvent(eventId: string): Promise<EventDetails> {
    return this.withEventLock(eventId, async () => {
      const event = this.requireEvent(eventId);
      if (event.status === 'settled') {
        throw new TurnupError(409, 'EVENT_ALREADY_SETTLED', 'Event is already settled');
      }
      if (event.status === 'settling') {
        throw new TurnupError(409, 'EVENT_SETTLING', 'Cannot cancel event during settlement');
      }
      if (event.status === 'cancelled') {
        return this.buildEventDetailsHost(eventId);
      }
      const now = this.currentNow();
      const rsvps = this.db.listRsvpsByEvent(event.id);
      let releasedHolds = 0;
      for (const rsvp of rsvps) {
        let invoiceStatus = rsvp.invoiceStatus;
        if (
          rsvp.paymentHash &&
          (rsvp.status === 'held' || rsvp.status === 'pending_hold')
        ) {
          try {
            const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
            invoiceStatus = cancelled.status;
            releasedHolds++;
            this.emitTelemetry(
              'hold_cancelled_zero_fee',
              `Hold cancelled at $0 fee because event was cancelled (${rsvp.attendeeName})`,
              event.id,
              {
                rsvpId: rsvp.id,
                attendeeId: rsvp.attendeeId,
                paymentHash: rsvp.paymentHash,
                latencyMs: cancelled.latencyMs,
                feeShannons: '0',
              },
            );
          } catch (err) {
            if (err instanceof Error && /already.?cancel/i.test(err.message)) {
              invoiceStatus = 'Cancelled';
            }
          }
        }
        if (
          ['pending_hold', 'held', 'vip_confirmed', 'checked_in', 'waitlisted'].includes(rsvp.status)
        ) {
          this.db.updateRsvpStatusIf(rsvp.id, rsvp.status, {
            status: 'cancelled_early',
            waitlistPosition: null,
            holdDeadlineAt: null,
            invoiceStatus,
            updatedAt: now,
          });
        }
      }
      this.persistEngines();
      event.status = 'cancelled';
      event.settlementPhase = 'idle';
      this.db.saveEvent(event);
      this.emitTelemetry('event_cancelled', `Event "${event.title}" cancelled by host`, event.id, {
        releasedHolds,
      });
      return this.buildEventDetailsHost(eventId);
    });
  }

  // -------------------------------------------------------------------------
  // Close + No-Show Settlement + Splits + CKB Proof (crash-safe & resumable)
  // -------------------------------------------------------------------------

  private planPayouts(
    event: TurnupEvent,
    checkedIn: RsvpRecord[],
    _noShows: RsvpRecord[],
    forfeitedPool: bigint,
  ): { planned: PlannedPayout[]; protocolFee: bigint } {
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
      const sponsorPool = BigInt(event.sponsorFundedShannons);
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
    return { planned, protocolFee };
  }

  previewSettlement(eventId: string): SettlementPreview {
    const event = this.requireEvent(eventId);
    const rsvps = this.db.listRsvpsByEvent(eventId);
    const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
    const potentialNoShows = rsvps.filter((r) => {
      if (r.status === 'no_show_settled') return true;
      if (r.status === 'vip_confirmed') return true;
      if (r.status === 'held') {
        return r.invoiceStatus !== 'Cancelled' && r.invoiceStatus !== 'Expired';
      }
      return false;
    });
    const forfeitedPool = rsvps.reduce((sum, r) => {
      if (r.status === 'no_show_settled') return sum + BigInt(r.requiredStakeShannons);
      if (
        r.status === 'held' &&
        r.invoiceStatus !== 'Cancelled' &&
        r.invoiceStatus !== 'Expired'
      ) {
        return sum + BigInt(r.requiredStakeShannons);
      }
      return sum;
    }, 0n);
    const { planned, protocolFee } = this.planPayouts(
      event,
      checkedIn,
      potentialNoShows,
      forfeitedPool,
    );
    const sponsorFunded = BigInt(event.sponsorFundedShannons);
    const totalPool =
      event.splitMode === 'sponsor_boosted' ? sponsorFunded + forfeitedPool : forfeitedPool;
    return {
      eventId: event.id,
      phase: event.status === 'settling' ? event.settlementPhase : toPublicEvent(event, this.currentNow()).phase,
      checkedInCount: checkedIn.length,
      potentialNoShowCount: potentialNoShows.length,
      forfeitedPoolShannons: forfeitedPool.toString(),
      sponsorFundedShannons: sponsorFunded.toString(),
      totalPoolShannons: totalPool.toString(),
      protocolFeeShannons: protocolFee.toString(),
      plannedPayouts: planned.map((item) => ({
        recipientId: item.recipientId,
        recipientName: item.recipientName,
        recipientPubkey: item.recipientPubkey,
        reason: item.reason,
        amountShannons: item.amount.toString(),
      })),
    };
  }

  async closeAndSettleEvent(eventId: string): Promise<EventDetails> {
    return this.withEventLock(eventId, async () => {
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
      const now = this.currentNow();
      if (now < event.checkinCutoffAt) {
        throw new TurnupError(
          400,
          'SETTLEMENT_TOO_EARLY',
          'Event cannot be settled before checkinCutoffAt',
        );
      }
      event.status = 'settling' as EventStatus;
      event.settlementPhase = 'settling_holds';
      this.db.saveEvent(event);
      return this.executeSettlementLocked(eventId);
    });
  }

  async resumeSettlement(eventId: string): Promise<EventDetails> {
    return this.withEventLock(eventId, async () => {
      const event = this.requireEvent(eventId);
      if (event.status === 'cancelled') {
        throw new TurnupError(409, 'EVENT_CANCELLED', 'Cancelled event cannot be settled');
      }
      if (event.status === 'settled') {
        return this.buildEventDetailsHost(eventId);
      }
      if (event.status !== 'settling') {
        throw new TurnupError(409, 'EVENT_NOT_SETTLING', 'Event is not currently settling');
      }
      const now = this.currentNow();
      if (now < event.checkinCutoffAt) {
        throw new TurnupError(
          400,
          'SETTLEMENT_TOO_EARLY',
          'Event cannot be settled before checkinCutoffAt',
        );
      }
      return this.executeSettlementLocked(eventId);
    });
  }

  private async executeSettlementLocked(eventId: string): Promise<EventDetails> {
    let event = this.requireEvent(eventId);
    if (event.settlementPhase === 'idle') {
      event.settlementPhase = 'settling_holds';
      this.db.saveEvent(event);
    }
    const now = this.currentNow();

    // -----------------------------------------------------------------------
    // Phase 1: settling_holds
    // -----------------------------------------------------------------------
    if (event.settlementPhase === 'settling_holds') {
      let holdPhaseError: string | null = null;
      const rsvps = this.db.listRsvpsByEvent(event.id);
      for (const rsvp of rsvps) {
        if (rsvp.status === 'vip_confirmed') {
          const changed = this.db.updateRsvpStatusIf(rsvp.id, 'vip_confirmed', {
            status: 'no_show_settled',
            settledAt: now,
            updatedAt: now,
            holdDeadlineAt: null,
          });
          if (changed) {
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
          }
          continue;
        }
        if (rsvp.status === 'held') {
          if (!rsvp.paymentHash || !rsvp.paymentPreimage) {
            holdPhaseError = `Held RSVP ${rsvp.id} missing invoice data`;
            this.emitTelemetry('settle_error', holdPhaseError, event.id, {
              rsvpId: rsvp.id,
              error: holdPhaseError,
            });
            continue;
          }
          let invoiceStatus: FiberInvoiceStatus;
          try {
            invoiceStatus = await this.fiber.getInvoiceStatus(rsvp.paymentHash);
          } catch (err) {
            holdPhaseError = `Failed to query hold status for ${rsvp.id}: ${safeErrorMessage(err)}`;
            this.emitTelemetry('settle_error', holdPhaseError, event.id, {
              rsvpId: rsvp.id,
              paymentHash: rsvp.paymentHash,
              error: safeErrorMessage(err),
            });
            continue;
          }
          this.persistEngines();

          if (invoiceStatus === 'Paid') {
            const changed = this.db.updateRsvpStatusIf(rsvp.id, 'held', {
              status: 'no_show_settled',
              invoiceStatus: 'Paid',
              settledAt: now,
              updatedAt: now,
            });
            if (changed) {
              this.emitTelemetry(
                'noshow_hold_settled',
                `No-show stake already settled for ${rsvp.attendeeName}`,
                event.id,
                {
                  rsvpId: rsvp.id,
                  attendeeId: rsvp.attendeeId,
                  paymentHash: rsvp.paymentHash,
                  amountShannons: rsvp.requiredStakeShannons,
                  latencyMs: 0,
                  alreadySettled: true,
                },
              );
            }
            continue;
          }
          if (invoiceStatus === 'Received') {
            let settledStatus: FiberInvoiceStatus = 'Paid';
            let latencyMs = 0;
            try {
              const settled = await this.fiber.settleHoldInvoice({
                paymentHash: rsvp.paymentHash,
                paymentPreimage: rsvp.paymentPreimage,
              });
              settledStatus = settled.status;
              latencyMs = settled.latencyMs;
              this.persistEngines();
            } catch (err) {
              let after: FiberInvoiceStatus | null = null;
              try {
                after = await this.fiber.getInvoiceStatus(rsvp.paymentHash);
              } catch {
                after = null;
              }
              if (after === 'Paid') {
                settledStatus = 'Paid';
              } else {
                holdPhaseError = `Hold settlement failed for ${rsvp.id}: ${safeErrorMessage(err)}`;
                this.emitTelemetry('settle_error', holdPhaseError, event.id, {
                  rsvpId: rsvp.id,
                  paymentHash: rsvp.paymentHash,
                  error: safeErrorMessage(err),
                });
                continue;
              }
            }
            const changed = this.db.updateRsvpStatusIf(rsvp.id, 'held', {
              status: 'no_show_settled',
              invoiceStatus: settledStatus,
              settledAt: now,
              updatedAt: now,
            });
            if (changed) {
              this.emitTelemetry(
                'noshow_hold_settled',
                `No-show stake settled for ${rsvp.attendeeName}`,
                event.id,
                {
                  rsvpId: rsvp.id,
                  attendeeId: rsvp.attendeeId,
                  paymentHash: rsvp.paymentHash,
                  amountShannons: rsvp.requiredStakeShannons,
                  latencyMs,
                },
              );
            }
            continue;
          }
          if (invoiceStatus === 'Cancelled' || invoiceStatus === 'Expired') {
            const changed = this.db.updateRsvpStatusIf(rsvp.id, 'held', {
              status: 'expired',
              invoiceStatus,
              settledAt: now,
              updatedAt: now,
              holdDeadlineAt: null,
            });
            if (changed) {
              this.emitTelemetry(
                'hold_expired',
                `Held invoice was ${invoiceStatus}; ${rsvp.attendeeName} not counted as forfeited`,
                event.id,
                {
                  rsvpId: rsvp.id,
                  attendeeId: rsvp.attendeeId,
                  paymentHash: rsvp.paymentHash,
                  invoiceStatus,
                },
              );
            }
            continue;
          }
          // Open invoice in held state: cancel cleanly and expire (not forfeited)
          try {
            const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
            this.persistEngines();
            this.db.updateRsvpStatusIf(rsvp.id, 'held', {
              status: 'expired',
              invoiceStatus: cancelled.status,
              settledAt: now,
              updatedAt: now,
              holdDeadlineAt: null,
            });
          } catch (err) {
            holdPhaseError = `Failed to cancel open hold for ${rsvp.id}: ${safeErrorMessage(err)}`;
            this.emitTelemetry('settle_error', holdPhaseError, event.id, {
              rsvpId: rsvp.id,
              paymentHash: rsvp.paymentHash,
              error: safeErrorMessage(err),
            });
          }
          continue;
        }
        if (rsvp.status === 'pending_hold') {
          let invoiceStatus = rsvp.invoiceStatus;
          if (rsvp.paymentHash) {
            try {
              const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
              invoiceStatus = cancelled.status;
              this.persistEngines();
            } catch {
              // Cleanup failure should not block settlement; invoice simply expires.
            }
          }
          this.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
            status: 'expired',
            invoiceStatus,
            holdDeadlineAt: null,
            waitlistPosition: null,
            updatedAt: now,
          });
          continue;
        }
        if (rsvp.status === 'waitlisted') {
          this.db.updateRsvpStatusIf(rsvp.id, 'waitlisted', {
            status: 'expired',
            waitlistPosition: null,
            updatedAt: now,
          });
        }
      }
      if (holdPhaseError) {
        event.settlementPhase = 'settling_holds';
        this.db.saveEvent(event);
        throw new TurnupError(502, 'SETTLEMENT_HOLD_ERROR', holdPhaseError);
      }
      event.settlementPhase = 'paying_out';
      this.db.saveEvent(event);
    }

    // -----------------------------------------------------------------------
    // Phase 2: paying_out (persist planned rows first, idempotent by UNIQUE)
    // -----------------------------------------------------------------------
    if (event.settlementPhase === 'paying_out') {
      const rsvps = this.db.listRsvpsByEvent(event.id);
      const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
      const noShows = rsvps.filter((r) => r.status === 'no_show_settled');
      const forfeitedPool = noShows.reduce(
        (sum, r) => sum + BigInt(r.requiredStakeShannons),
        0n,
      );
      const { planned } = this.planPayouts(event, checkedIn, noShows, forfeitedPool);
      const existing = this.db.listPayoutsByEvent(event.id);
      const existingKeys = new Set(existing.map((p) => `${p.recipientId}|${p.reason}`));
      this.db.transaction(() => {
        for (const item of planned) {
          const key = `${item.recipientId}|${item.reason}`;
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          this.db.savePayout({
            id: `pay_${randomUUID()}`,
            eventId: event.id,
            recipientId: item.recipientId,
            recipientName: item.recipientName,
            recipientPubkey: item.recipientPubkey,
            reason: item.reason,
            amountShannons: item.amount.toString(),
            paymentHash: null,
            status: 'pending',
            feeShannons: '0',
            latencyMs: null,
            error: null,
            createdAt: now,
          });
        }
      });

      const pendingPayouts = this.db
        .listPayoutsByEvent(event.id)
        .filter((p) => p.status === 'pending');
      for (const payout of pendingPayouts) {
        if (payout.reason === 'protocol_fee') {
          const updated: PayoutRecord = {
            ...payout,
            paymentHash: null,
            status: 'success',
            feeShannons: '0',
            latencyMs: 0,
            error: null,
          };
          this.db.savePayout(updated);
          this.emitTelemetry(
            'payout_sent',
            `Retained ${updated.amountShannons} Shannons protocol fee on Hub`,
            event.id,
            {
              payoutId: updated.id,
              recipientId: updated.recipientId,
              recipientPubkey: updated.recipientPubkey,
              amountShannons: updated.amountShannons,
              reason: updated.reason,
              status: updated.status,
              paymentHash: null,
              feeShannons: '0',
              latencyMs: 0,
              retainedByHub: true,
            },
          );
          continue;
        }
        // B3 (C6): Mark inflight BEFORE dispatching so a crash or throw never silently resends.
        let dispatchedHash: Hex | null = payout.paymentHash;
        this.db.savePayout({ ...payout, status: 'inflight', error: null });

        let result: Awaited<ReturnType<FiberEngine['sendPayout']>> | null = null;
        let threwError: string | null = null;
        try {
          result = await this.fiber.sendPayout({
            targetPubkey: payout.recipientPubkey,
            amountShannons: payout.amountShannons,
            customRecords: {
              '0x1': 'turnup',
              '0x2': event.id,
              '0x3': payout.reason,
            },
            onDispatched: (paymentHash) => {
              dispatchedHash = paymentHash;
              this.db.savePayout({
                ...payout,
                paymentHash,
                status: 'inflight',
                error: null,
              });
            },
          });
        } catch (err) {
          threwError = safeErrorMessage(err);
        }
        this.persistEngines();

        const finalHash = (result?.paymentHash ?? dispatchedHash) as Hex | null;
        const nextStatus: PayoutRecord['status'] = threwError
          ? 'inflight'
          : result!.status === 'Success'
            ? 'success'
            : result!.status === 'Failed'
              ? 'failed'
              : 'inflight';
        const success = nextStatus === 'success';
        const updated: PayoutRecord = {
          ...payout,
          paymentHash: finalHash,
          status: nextStatus,
          feeShannons: result?.feeShannons ?? '0',
          latencyMs: result?.latencyMs ?? null,
          error: success
            ? null
            : (threwError ?? result?.failedError ?? 'Fiber payout did not confirm'),
        };
        this.db.savePayout(updated);
        if (success) {
          this.emitTelemetry(
            'payout_sent',
            `Paid ${updated.recipientName} ${updated.amountShannons} Shannons (${updated.reason})`,
            event.id,
            {
              payoutId: updated.id,
              recipientId: updated.recipientId,
              recipientPubkey: updated.recipientPubkey,
              amountShannons: updated.amountShannons,
              reason: updated.reason,
              status: updated.status,
              paymentHash: updated.paymentHash,
              feeShannons: updated.feeShannons,
              latencyMs: updated.latencyMs,
            },
          );
          if (updated.reason === 'attendee_reward' || updated.reason === 'sponsor_bonus') {
            const rsvp = rsvps.find(
              (r) =>
                r.attendeeId === updated.recipientId &&
                r.attendeePubkey.toLowerCase() === updated.recipientPubkey.toLowerCase(),
            );
            if (rsvp) {
              this.db.updateRsvpStatusIf(rsvp.id, rsvp.status, {
                payoutReceivedShannons: (
                  BigInt(rsvp.payoutReceivedShannons) + BigInt(updated.amountShannons)
                ).toString(),
                payoutPaymentHash: updated.paymentHash,
                updatedAt: now,
              });
            }
          }
        } else {
          this.emitTelemetry(
            'payout_failed',
            `Failed to pay ${updated.recipientName} ${updated.amountShannons} Shannons (${updated.reason})`,
            event.id,
            {
              payoutId: updated.id,
              recipientId: updated.recipientId,
              recipientPubkey: updated.recipientPubkey,
              amountShannons: updated.amountShannons,
              reason: updated.reason,
              status: updated.status,
              paymentHash: updated.paymentHash,
              error: updated.error,
            },
          );
        }
      }
      event.settlementPhase = 'anchoring_reputation';
      this.db.saveEvent(event);
    }

    // -----------------------------------------------------------------------
    // Phase 3: anchoring_reputation (per-RSVP flag prevents double counting)
    // -----------------------------------------------------------------------
    if (event.settlementPhase === 'anchoring_reputation') {
      const rsvps = this.db.listRsvpsByEvent(event.id);
      for (const rsvp of rsvps) {
        if (rsvp.status !== 'checked_in' && rsvp.status !== 'no_show_settled') continue;
        if (rsvp.reputationApplied) continue;
        const outcome = rsvp.status === 'checked_in' ? 'attended' : 'no_show';
        const reputation = this.ensureReputation({
          attendeeId: rsvp.attendeeId,
          attendeeName: rsvp.attendeeName,
          attendeePubkey: rsvp.attendeePubkey,
        });
        reputation.attendeeId = rsvp.attendeeId;
        reputation.attendeeName = rsvp.attendeeName;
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
        this.db.transaction(() => {
          this.db.saveReputation(reputation);
          this.db.updateRsvpStatusIf(rsvp.id, rsvp.status, {
            reputationApplied: true,
            updatedAt: now,
          });
        });

        try {
          const receipt = await this.ckb.updateReputation({
            attendeePubkey: rsvp.attendeePubkey,
            attendedCount: reputation.attendedCount,
            noShowCount: reputation.noShowCount,
            reliabilityScore: reputation.reliabilityScore,
            lastEventId: event.id,
            previousTxHash: reputation.ckbReputationTxHash,
          });
          this.persistEngines();
          reputation.ckbReputationTxHash = receipt.txHash;
          reputation.updatedAt = this.currentNow();
          this.db.saveReputation(reputation);
          this.emitTelemetry(
            'ckb_reputation_updated',
            `Reputation cell updated for ${rsvp.attendeeName} (${reputation.tier}, ${reputation.reliabilityScore}%)`,
            event.id,
            {
              attendeeId: rsvp.attendeeId,
              attendeePubkey: rsvp.attendeePubkey,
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
        } catch (err) {
          this.emitTelemetry(
            'settle_error',
            `CKB reputation update failed for ${rsvp.attendeeName}`,
            event.id,
            {
              rsvpId: rsvp.id,
              attendeePubkey: rsvp.attendeePubkey,
              error: safeErrorMessage(err),
              outcome,
            },
          );
        }
      }
      event.settlementPhase = 'anchoring_proof';
      this.db.saveEvent(event);
    }

    // -----------------------------------------------------------------------
    // Phase 4: anchoring_proof
    // -----------------------------------------------------------------------
    if (event.settlementPhase === 'anchoring_proof') {
      if (event.anchorStatus === 'anchor_pending' || !event.ckbCreateTxHash) {
        try {
          const receipt = await this.ckb.anchorEvent({
            eventId: event.id,
            hostPubkey: event.hostPubkey,
            stakeShannons: event.stakeShannons,
            splitMode: event.splitMode,
            checkinCutoffAt: event.checkinCutoffAt,
            capacity: event.capacity,
          });
          event.ckbCreateTxHash = receipt.txHash;
          event.anchorStatus = 'anchored';
          this.db.saveEvent(event);
          this.persistEngines();
          this.emitTelemetry(
            'ckb_event_anchored',
            `Event commitment anchored on CKB (${receipt.mode})`,
            event.id,
            {
              txHash: receipt.txHash,
              explorerUrl: receipt.explorerUrl,
              mode: receipt.mode,
              contractCodeHash: this.ckb.contractCodeHash,
            },
          );
        } catch (err) {
          const message = `Failed to anchor event on CKB before finalize: ${safeErrorMessage(err)}`;
          this.emitTelemetry('settle_error', message, event.id, {
            error: safeErrorMessage(err),
          });
          throw new TurnupError(502, 'ANCHOR_FAILED', message);
        }
      }
      const rsvps = this.db.listRsvpsByEvent(event.id);
      const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
      const noShows = rsvps.filter((r) => r.status === 'no_show_settled');
      const forfeitedPool = noShows.reduce(
        (sum, r) => sum + BigInt(r.requiredStakeShannons),
        0n,
      );
      const attendanceMerkleRoot = computeAttendanceMerkleRoot(
        rsvps.map((rsvp) => ({
          rsvpId: rsvp.id,
          attendeeId: rsvp.attendeeId,
          attendeePubkey: rsvp.attendeePubkey,
          status: rsvp.status,
          paymentHash: rsvp.paymentHash,
        })),
      );
      const payouts = this.db.listPayoutsByEvent(event.id);
      const totalDistributed = payouts
        .filter((p) => p.status === 'success' && p.reason !== 'protocol_fee')
        .reduce((sum, p) => sum + BigInt(p.amountShannons), 0n);
      const protocolFee = payouts
        .filter((p) => p.status === 'success' && p.reason === 'protocol_fee')
        .reduce((sum, p) => sum + BigInt(p.amountShannons), 0n);

      let finalizeReceipt;
      try {
        finalizeReceipt = await this.ckb.finalizeEventProof({
          eventId: event.id,
          previousTxHash: event.ckbCreateTxHash,
          attendanceMerkleRoot,
          checkedInCount: checkedIn.length,
          noShowCount: noShows.length,
          totalDistributedShannons: totalDistributed.toString(),
        });
      } catch (err) {
        const message = `Failed to finalize event proof on CKB: ${safeErrorMessage(err)}`;
        this.emitTelemetry('settle_error', message, event.id, {
          error: safeErrorMessage(err),
        });
        throw new TurnupError(502, 'SETTLEMENT_FINALIZE_FAILED', message);
      }
      this.persistEngines();

      event.status = 'settled';
      event.settlementPhase = 'settled';
      event.settledAt = this.currentNow();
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
    }

    return this.buildEventDetailsHost(eventId);
  }

  getPayoutOwnerEventId(payoutId: string): string {
    const payout = this.db.getPayout(payoutId);
    if (!payout) throw new TurnupError(404, 'PAYOUT_NOT_FOUND', `Payout not found: ${payoutId}`);
    return payout.eventId;
  }

  getRsvpOwnerEventId(rsvpId: string): string {
    const rsvp = this.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    return rsvp.eventId;
  }

  private applyPayoutSuccessAccounting(
    event: TurnupEvent,
    payout: PayoutRecord,
    previousStatus: PayoutRecord['status'],
  ): void {
    if (previousStatus === 'success') return;
    if (payout.reason !== 'attendee_reward' && payout.reason !== 'sponsor_bonus') return;
    const rsvp = this.db
      .listRsvpsByEvent(event.id)
      .find(
        (r) =>
          r.attendeeId === payout.recipientId &&
          r.attendeePubkey.toLowerCase() === payout.recipientPubkey.toLowerCase(),
      );
    if (!rsvp) return;
    const amount = BigInt(payout.amountShannons);
    const received = (BigInt(rsvp.payoutReceivedShannons) + amount).toString();
    this.db.updateRsvpStatusIf(rsvp.id, rsvp.status, {
      payoutReceivedShannons: received,
      payoutPaymentHash: payout.paymentHash,
      updatedAt: this.currentNow(),
    });
    if (event.status === 'settled') {
      event.totalDistributedShannons = (
        BigInt(event.totalDistributedShannons) + amount
      ).toString();
      this.db.saveEvent(event);
      const reputation = this.db.getReputation(rsvp.attendeePubkey);
      if (reputation) {
        reputation.totalEarnedShannons = (
          BigInt(reputation.totalEarnedShannons) + amount
        ).toString();
        reputation.updatedAt = this.currentNow();
        this.db.saveReputation(reputation);
      }
    }
  }

  async retryPayout(
    payoutId: string,
    options: { confirmResend?: boolean } = {},
  ): Promise<PayoutRecord> {
    const initial = this.db.getPayout(payoutId);
    if (!initial) throw new TurnupError(404, 'PAYOUT_NOT_FOUND', `Payout not found: ${payoutId}`);
    return this.withEventLock(initial.eventId, async () => {
      let payout = this.db.getPayout(payoutId);
      if (!payout) throw new TurnupError(404, 'PAYOUT_NOT_FOUND', `Payout not found: ${payoutId}`);
      if (payout.status === 'success') return payout;
      const event = this.requireEvent(payout.eventId);
      if (payout.reason === 'protocol_fee') {
        const updated: PayoutRecord = {
          ...payout,
          status: 'success',
          feeShannons: '0',
          latencyMs: 0,
          error: null,
        };
        this.db.savePayout(updated);
        this.emitTelemetry(
          'payout_sent',
          `Retained ${updated.amountShannons} Shannons protocol fee on Hub`,
          event.id,
          {
            payoutId: updated.id,
            recipientId: updated.recipientId,
            amountShannons: updated.amountShannons,
            reason: updated.reason,
            status: updated.status,
            retainedByHub: true,
          },
        );
        return updated;
      }

      const fiberMaybe = this.fiber as FiberEngine & {
        getPaymentStatus?: (hash: Hex) => Promise<Awaited<ReturnType<FiberEngine['sendPayout']>> | null>;
      };
      if (payout.paymentHash && typeof fiberMaybe.getPaymentStatus === 'function') {
        let existing = null;
        try {
          existing = await fiberMaybe.getPaymentStatus(payout.paymentHash);
        } catch {
          existing = null;
        }
        this.persistEngines();
        if (existing && existing.status === 'Success') {
          const previousStatus = payout.status;
          const updated: PayoutRecord = {
            ...payout,
            status: 'success',
            feeShannons: existing.feeShannons ?? payout.feeShannons,
            latencyMs: existing.latencyMs ?? payout.latencyMs,
            error: null,
          };
          this.db.savePayout(updated);
          this.emitTelemetry(
            'payout_sent',
            `Confirmed existing payout to ${updated.recipientName} (${updated.amountShannons} Shannons)`,
            event.id,
            {
              payoutId: updated.id,
              recipientId: updated.recipientId,
              amountShannons: updated.amountShannons,
              reason: updated.reason,
              status: updated.status,
              paymentHash: updated.paymentHash,
              alreadyDelivered: true,
            },
          );
          this.applyPayoutSuccessAccounting(event, updated, previousStatus);
          return updated;
        }
        if (existing && (existing.status === 'Inflight' || existing.status === 'Created')) {
          throw new TurnupError(
            409,
            'PAYOUT_STILL_INFLIGHT',
            `Payout ${payout.id} (${payout.paymentHash}) is still ${existing.status}; refusing duplicate send`,
          );
        }
        if (!existing && payout.status === 'inflight' && !options.confirmResend) {
          throw new TurnupError(
            409,
            'PAYOUT_OUTCOME_UNKNOWN',
            `Payout ${payout.id} outcome is unknown; verify node status before setting confirmResend=true`,
          );
        }
      } else if (payout.status === 'inflight' && !options.confirmResend) {
        throw new TurnupError(
          409,
          'PAYOUT_OUTCOME_UNKNOWN',
          `Payout ${payout.id} previously interrupted in flight with no hash; verify node status before setting confirmResend=true`,
        );
      }

      const previousStatus = payout.status;
      let dispatchedHash: Hex | null = payout.paymentHash;
      this.db.savePayout({ ...payout, status: 'inflight', error: null });

      let result: Awaited<ReturnType<FiberEngine['sendPayout']>> | null = null;
      let threwError: string | null = null;
      try {
        result = await this.fiber.sendPayout({
          targetPubkey: payout.recipientPubkey,
          amountShannons: payout.amountShannons,
          customRecords: {
            '0x1': 'turnup',
            '0x2': event.id,
            '0x3': payout.reason,
          },
          onDispatched: (paymentHash) => {
            dispatchedHash = paymentHash;
            this.db.savePayout({
              ...payout!,
              paymentHash,
              status: 'inflight',
              error: null,
            });
          },
        });
      } catch (err) {
        threwError = safeErrorMessage(err);
      }
      this.persistEngines();
      const finalHash = (result?.paymentHash ?? dispatchedHash) as Hex | null;
      const nextStatus: PayoutRecord['status'] = threwError
        ? 'inflight'
        : result!.status === 'Success'
          ? 'success'
          : result!.status === 'Failed'
            ? 'failed'
            : 'inflight';
      const success = nextStatus === 'success';
      const updated: PayoutRecord = {
        ...payout,
        paymentHash: finalHash,
        status: nextStatus,
        feeShannons: result?.feeShannons ?? '0',
        latencyMs: result?.latencyMs ?? null,
        error: success
          ? null
          : (threwError ?? result?.failedError ?? 'Fiber payout did not confirm'),
      };
      this.db.savePayout(updated);
      if (success) {
        this.emitTelemetry(
          'payout_sent',
          `Paid ${updated.recipientName} ${updated.amountShannons} Shannons (${updated.reason})`,
          event.id,
          {
            payoutId: updated.id,
            recipientId: updated.recipientId,
            amountShannons: updated.amountShannons,
            reason: updated.reason,
            status: updated.status,
            paymentHash: updated.paymentHash,
          },
        );
        this.applyPayoutSuccessAccounting(event, updated, previousStatus);
      } else {
        this.emitTelemetry(
          'payout_failed',
          `Failed to pay ${updated.recipientName} ${updated.amountShannons} Shannons (${updated.reason})`,
          event.id,
          {
            payoutId: updated.id,
            recipientId: updated.recipientId,
            amountShannons: updated.amountShannons,
            reason: updated.reason,
            status: updated.status,
            paymentHash: updated.paymentHash,
            error: updated.error,
          },
        );
      }
      return updated;
    });
  }

  // -------------------------------------------------------------------------
  // Attendance Merkle Proof
  // -------------------------------------------------------------------------

  getAttendanceProof(eventId: string, rsvpId: string): AttendanceProofResult {
    const event = this.requireEvent(eventId);
    const rsvps = this.db.listRsvpsByEvent(eventId);
    const leaves = rsvps.map((rsvp) => ({
      rsvpId: rsvp.id,
      attendeeId: rsvp.attendeeId,
      attendeePubkey: rsvp.attendeePubkey,
      status: rsvp.status,
      paymentHash: rsvp.paymentHash,
    }));
    const proof = computeAttendanceMerkleProof(leaves, { rsvpId });
    if (!proof) {
      throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found for event: ${rsvpId}`);
    }
    const proofValid = verifyAttendanceMerkleProof(proof);
    const rootMatches =
      !event.attendanceMerkleRoot ||
      event.attendanceMerkleRoot.toLowerCase() === proof.root.toLowerCase();
    const verified = proofValid && rootMatches;
    return {
      eventId,
      rsvpId,
      merkleRoot: proof.root,
      proof,
      verified,
      valid: verified,
    };
  }

  // -------------------------------------------------------------------------
  // Viewer Auth Helpers for RSVP Detail
  // -------------------------------------------------------------------------

  getRsvpForViewer(
    rsvpId: string,
    options: { hostToken?: string | null; rsvpSecret?: string | null } = {},
  ): PublicRsvpRecord {
    const rsvp = this.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    const event = this.requireEvent(rsvp.eventId);
    const isHost = this.verifyHostToken(event, options.hostToken);
    if (!isHost && !this.verifyRsvpSecret(rsvp, options.rsvpSecret)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret or host token required');
    }
    return toPublicRsvp(rsvp);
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
    const participants: PublicParticipant[] = this.fiber.getParticipants().map((p) => ({
      id: p.id,
      name: p.name,
      role: p.role,
      pubkey: p.pubkey,
      ckbAddress: p.ckbAddress,
    }));
    return {
      fiberMode: this.fiber.mode,
      fiberCurrency: this.fiber.currency,
      ckbMode: this.ckb.mode,
      cluster,
      participants,
      ckb: ckbStatus,
      eventsCount: events.length,
      settledEventsCount: events.filter((e) => e.status === 'settled').length,
      telemetry: this.db.listRecentTelemetry(50),
    };
  }
}
