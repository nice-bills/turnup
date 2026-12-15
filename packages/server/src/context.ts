import { randomUUID } from 'node:crypto';
import {
  DEFAULT_HOLD_PAYMENT_WINDOW_MS,
  computeHoldFinalExpiryDeltaMs,
  computeReputationTier,
  sha256Utf8,
  timingSafeHexEqual,
} from '@turnup/shared';
import type {
  CkbClient,
  FiberEngine,
  FiberInvoiceStatus,
  Hex,
  ReputationRecord,
  RsvpRecord,
  TelemetryEvent,
  TurnupEvent,
} from '@turnup/shared';
import type { TurnupDatabase } from './db.js';
import {
  TurnupError,
  isAlreadyCancelledError,
  normalizePubkeyInput,
  rsvpRef,
  safeErrorMessage,
} from './types.js';
import type { TelemetryListener, TurnupServiceOptions } from './types.js';

const REDACTED_TELEMETRY_KEYS = new Set(['invoiceAddress', 'receiptSig']);

export class ServiceContext {
  readonly db: TurnupDatabase;
  readonly fiber: FiberEngine;
  readonly ckb: CkbClient;
  readonly holdPaymentWindowMs: number;
  private readonly nowFn: () => number;
  private readonly listeners = new Set<TelemetryListener>();
  private readonly eventLocks = new Map<string, Promise<void>>();
  private readonly pubkeyLocks = new Map<string, Promise<void>>();
  private clockOffsetMs = 0;

  constructor(options: TurnupServiceOptions) {
    this.db = options.db;
    this.fiber = options.fiber;
    this.ckb = options.ckb;
    this.nowFn = options.now ?? (() => Date.now());
    this.holdPaymentWindowMs = options.holdPaymentWindowMs ?? DEFAULT_HOLD_PAYMENT_WINDOW_MS;
  }

  currentNow(): number {
    return this.nowFn() + this.clockOffsetMs;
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

  private async withKeyLock<T>(
    map: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = map.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => next);
    map.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (map.get(key) === chained) map.delete(key);
    }
  }

  withEventLock<T>(eventId: string, fn: () => Promise<T>): Promise<T> {
    return this.withKeyLock(this.eventLocks, eventId, fn);
  }

  withPubkeyLock<T>(pubkey: string, fn: () => Promise<T>): Promise<T> {
    return this.withKeyLock(this.pubkeyLocks, pubkey.toLowerCase(), fn);
  }

  persistEngines(): void {
    try {
      const now = this.currentNow();
      const fiberState = this.fiber.exportState?.();
      if (fiberState !== undefined) this.db.setRuntimeState('fiber_state', fiberState, now);
      const ckbState = this.ckb.exportState?.();
      if (ckbState !== undefined) this.db.setRuntimeState('ckb_state', ckbState, now);
    } catch {
      // Persistence of simulator snapshot should never break protocol mutations.
    }
  }

  restoreEngines(): { fiberRestored: boolean; ckbRestored: boolean } {
    const restore = (key: string, fn?: (serialized: string) => void): boolean => {
      const raw = this.db.getRuntimeState(key);
      if (!raw || !fn) return false;
      try {
        fn(raw);
        return true;
      } catch {
        return false;
      }
    };
    return {
      fiberRestored: restore('fiber_state', this.fiber.importState?.bind(this.fiber)),
      ckbRestored: restore('ckb_state', this.ckb.importState?.bind(this.ckb)),
    };
  }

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

  emitTelemetry(
    kind: TelemetryEvent['kind'],
    summary: string,
    eventId: string | null,
    data: Record<string, unknown> = {},
  ): TelemetryEvent {
    const cleanData: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (!REDACTED_TELEMETRY_KEYS.has(k)) cleanData[k] = v;
    }
    const telemetry: TelemetryEvent = {
      id: `tel_${randomUUID()}`,
      timestamp: this.currentNow(),
      eventId,
      kind,
      summary,
      data: cleanData,
    };
    telemetry.seq = this.db.insertTelemetry(telemetry);
    for (const listener of this.listeners) {
      try {
        listener(telemetry);
      } catch {
        // Keep telemetry fan-out isolated from protocol state transitions.
      }
    }
    return telemetry;
  }

  verifyHostToken(event: TurnupEvent | string, token: string | null | undefined): boolean {
    if (!token) return false;
    const ev = typeof event === 'string' ? this.db.getEvent(event) : event;
    return Boolean(ev?.hostTokenHash && timingSafeHexEqual(sha256Utf8(token), ev.hostTokenHash));
  }

  verifyKioskToken(event: TurnupEvent | string, token: string | null | undefined): boolean {
    if (!token) return false;
    const ev = typeof event === 'string' ? this.db.getEvent(event) : event;
    return Boolean(ev?.kioskTokenHash && timingSafeHexEqual(sha256Utf8(token), ev.kioskTokenHash));
  }

  verifyRsvpSecret(rsvp: RsvpRecord, secret: string | null | undefined): boolean {
    return Boolean(secret && rsvp.rsvpSecretHash && timingSafeHexEqual(sha256Utf8(secret), rsvp.rsvpSecretHash));
  }

  requireEvent(eventId: string): TurnupEvent {
    const event = this.db.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    return event;
  }

  isPendingHoldLive(rsvp: RsvpRecord, now: number): boolean {
    return rsvp.status === 'pending_hold' && (rsvp.holdDeadlineAt === null || rsvp.holdDeadlineAt > now);
  }

  countOccupiedSeats(rsvps: RsvpRecord[], now: number): number {
    return rsvps.filter(
      (r) =>
        r.status === 'held' ||
        r.status === 'vip_confirmed' ||
        r.status === 'checked_in' ||
        this.isPendingHoldLive(r, now),
    ).length;
  }

  computeHoldExpiryDelta(event: TurnupEvent, now: number): number {
    try {
      return computeHoldFinalExpiryDeltaMs(event.checkinCutoffAt, now);
    } catch {
      throw new TurnupError(
        400,
        'HOLD_WINDOW_TOO_EARLY',
        'Event is more than 14 days away; Hold Invoices open within 14 days of check-in cutoff',
      );
    }
  }

  blankReputation(pubkey: Hex, attendeeId: string, attendeeName: string, now: number): ReputationRecord {
    const tierInfo = computeReputationTier(0, 0);
    return {
      attendeePubkey: pubkey,
      attendeeId,
      attendeeName,
      attendedCount: 0,
      noShowCount: 0,
      earlyCancelCount: 0,
      totalEarnedShannons: '0',
      totalForfeitedShannons: '0',
      reliabilityScore: tierInfo.reliabilityScore,
      tier: tierInfo.tier,
      stakeMultiplier: tierInfo.stakeMultiplier,
      ckbReputationTxHash: null,
      updatedAt: now,
    };
  }

  applyTier(rep: ReputationRecord, now: number): ReputationRecord {
    const tierInfo = computeReputationTier(rep.attendedCount, rep.noShowCount);
    rep.reliabilityScore = tierInfo.reliabilityScore;
    rep.tier = tierInfo.tier;
    rep.stakeMultiplier = tierInfo.stakeMultiplier;
    rep.updatedAt = now;
    return rep;
  }

  upsertReputation(
    params: { attendeeId: string; attendeeName: string; attendeePubkey: Hex },
    now: number,
    mutate?: (rep: ReputationRecord) => void,
  ): ReputationRecord {
    const pubkey = normalizePubkeyInput(params.attendeePubkey, 'attendeePubkey');
    const rep =
      this.db.getReputation(pubkey) ??
      this.blankReputation(pubkey, params.attendeeId, params.attendeeName, now);
    rep.attendeeId = params.attendeeId;
    rep.attendeeName = params.attendeeName;
    mutate?.(rep);
    this.applyTier(rep, now);
    this.db.saveReputation(rep);
    return rep;
  }

  async releaseHoldInvoice(
    eventId: string,
    rsvp: RsvpRecord,
    summary: string,
    options: { throwOnError?: boolean } = {},
  ): Promise<{ ok: boolean; invoiceStatus: FiberInvoiceStatus | null; error?: string }> {
    if (!rsvp.paymentHash) return { ok: true, invoiceStatus: rsvp.invoiceStatus };
    try {
      const cancelled = await this.fiber.cancelHoldInvoice(rsvp.paymentHash);
      this.persistEngines();
      this.emitTelemetry('hold_cancelled_zero_fee', summary, eventId, {
        ...rsvpRef(rsvp),
        latencyMs: cancelled.latencyMs,
        feeShannons: '0',
      });
      return { ok: true, invoiceStatus: cancelled.status };
    } catch (err) {
      if (isAlreadyCancelledError(err)) {
        return { ok: true, invoiceStatus: 'Cancelled' };
      }
      const message = safeErrorMessage(err);
      if (options.throwOnError) {
        throw new TurnupError(502, 'HOLD_CANCEL_FAILED', `Failed to cancel Hold Invoice: ${message}`);
      }
      return { ok: false, invoiceStatus: rsvp.invoiceStatus, error: message };
    }
  }

  async anchorEventOnCkb(
    event: TurnupEvent,
    options: {
      throwOnError?: boolean;
      errorMessage?: string;
      failKind?: 'anchor_failed' | 'settle_error';
      failSummary?: string;
    } = {},
  ): Promise<boolean> {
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
      return true;
    } catch (err) {
      const errMsg = safeErrorMessage(err);
      event.anchorStatus = 'anchor_pending';
      this.db.saveEvent(event);
      const summary =
        options.failSummary ?? `CKB anchor failed for "${event.title}"; retry pending`;
      this.emitTelemetry(options.failKind ?? 'anchor_failed', summary, event.id, {
        error: errMsg,
      });
      if (options.throwOnError) {
        throw new TurnupError(502, 'ANCHOR_FAILED', options.errorMessage ?? `Failed to anchor event on CKB: ${errMsg}`);
      }
      return false;
    }
  }
}
