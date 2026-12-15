import type {
  CkbClient, FiberEngine, PayoutRecord, PublicRsvpRecord, PublicTurnupEvent,
  ReputationRecord, TelemetryEvent, TurnupEvent,
} from '@turnup/shared';
import type { TurnupDatabase } from './db.js';
import { ServiceContext } from './context.js';
import * as events from './event-flow.js';
import * as rsvps from './rsvp-flow.js';
import * as settlement from './settlement-flow.js';
import { TurnupError, toPublicEvent } from './types.js';
import type {
  AttendanceProofResult, CancelRsvpOptions, CancelRsvpResult, CheckInAttendeeInput,
  CheckInResult, CreateEventInput, CreateEventResult, EventDetails, EventStats,
  PlannedPayoutPreview, RsvpForEventInput, RsvpResult, SettlementPreview,
  SandboxPayResult, SponsorFundingResult, SweepResult, TelemetryListener, TurnupServiceOptions,
} from './types.js';

export {
  TurnupError, toPublicEvent,
  type PublicTurnupEvent, type TurnupServiceOptions, type CreateEventInput, type CreateEventResult,
  type RsvpForEventInput, type RsvpResult, type CheckInAttendeeInput, type CancelRsvpOptions,
  type EventStats, type EventDetails, type CancelRsvpResult, type CheckInResult,
  type SandboxPayResult,
  type SponsorFundingResult, type PlannedPayoutPreview, type SettlementPreview,
  type AttendanceProofResult, type SweepResult, type TelemetryListener,
};

export class TurnupService {
  readonly db: TurnupDatabase;
  readonly fiber: FiberEngine;
  readonly ckb: CkbClient;
  private readonly ctx: ServiceContext;

  constructor(options: TurnupServiceOptions) {
    this.ctx = new ServiceContext(options);
    this.db = this.ctx.db;
    this.fiber = this.ctx.fiber;
    this.ckb = this.ctx.ckb;
  }

  currentNow(): number { return this.ctx.currentNow(); }
  setClockOffset(offsetMs: number): number { return this.ctx.setClockOffset(offsetMs); }
  getClockOffset(): number { return this.ctx.getClockOffset(); }
  persistEngines(): void { this.ctx.persistEngines(); }
  restoreEngines(): { fiberRestored: boolean; ckbRestored: boolean } { return this.ctx.restoreEngines(); }
  subscribeTelemetry(listener: TelemetryListener): () => void { return this.ctx.subscribeTelemetry(listener); }
  getRecentTelemetry(limit = 100, eventId?: string): TelemetryEvent[] { return this.ctx.getRecentTelemetry(limit, eventId); }
  getTelemetrySince(lastSeq: number, eventId?: string, limit = 500): TelemetryEvent[] { return this.ctx.getTelemetrySince(lastSeq, eventId, limit); }
  verifyHostToken(event: TurnupEvent | string, token: string | null | undefined): boolean { return this.ctx.verifyHostToken(event, token); }
  verifyKioskToken(event: TurnupEvent | string, token: string | null | undefined): boolean { return this.ctx.verifyKioskToken(event, token); }
  getEvent(eventId: string): TurnupEvent | null { return this.db.getEvent(eventId); }

  createEvent(input: CreateEventInput): Promise<CreateEventResult> { return events.createEvent(this.ctx, input); }
  retryAnchor(eventId: string): Promise<PublicTurnupEvent> { return events.retryAnchor(this.ctx, eventId); }
  listEvents(): PublicTurnupEvent[] { return events.listEvents(this.ctx); }
  getEventDetails(eventId: string, options: { isHost?: boolean; rsvpSecret?: string } = {}): EventDetails { return events.getEventDetails(this.ctx, eventId, options); }
  listReputation(): ReputationRecord[] { return events.listReputation(this.ctx); }
  getReputation(pubkeyOrId: string): ReputationRecord { return events.getReputation(this.ctx, pubkeyOrId); }
  fundSponsorPool(eventId: string, options: { payerNodeId?: string } = {}): Promise<SponsorFundingResult> { return events.fundSponsorPool(this.ctx, eventId, options); }
  cancelEvent(eventId: string): Promise<EventDetails> { return events.cancelEvent(this.ctx, eventId); }
  getAttendanceProof(eventId: string, rsvpId: string): AttendanceProofResult { return events.getAttendanceProof(this.ctx, eventId, rsvpId); }
  getRsvpForViewer(rsvpId: string, options: { hostToken?: string | null; rsvpSecret?: string | null } = {}): PublicRsvpRecord { return events.getRsvpForViewer(this.ctx, rsvpId, options); }
  getInspectorState() { return events.getInspectorState(this.ctx); }

  rsvpForEvent(input: RsvpForEventInput): Promise<RsvpResult> { return rsvps.rsvpForEvent(this.ctx, input); }
  syncExternalHoldPayment(rsvpId: string): Promise<PublicRsvpRecord> { return rsvps.syncExternalHoldPayment(this.ctx, rsvpId); }
  sandboxPayHold(rsvpId: string, rsvpSecret: string): Promise<SandboxPayResult> { return rsvps.sandboxPayHold(this.ctx, rsvpId, rsvpSecret); }
  sweepExpiredHolds(eventId?: string): Promise<SweepResult> { return rsvps.sweepExpiredHolds(this.ctx, eventId); }
  cancelRsvpEarly(rsvpId: string, options: CancelRsvpOptions = {}): Promise<CancelRsvpResult> { return rsvps.cancelRsvpEarly(this.ctx, rsvpId, options); }
  getLiveDoorQr(eventId: string, nowMs?: number) { return rsvps.getLiveDoorQr(this.ctx, eventId, nowMs); }
  checkInAttendee(input: CheckInAttendeeInput): Promise<CheckInResult> { return rsvps.checkInAttendee(this.ctx, input); }

  previewSettlement(eventId: string): SettlementPreview { return settlement.previewSettlement(this.ctx, eventId); }
  closeAndSettleEvent(eventId: string): Promise<EventDetails> { return settlement.closeAndSettleEvent(this.ctx, eventId); }
  resumeSettlement(eventId: string): Promise<EventDetails> { return settlement.resumeSettlement(this.ctx, eventId); }
  retryPayout(payoutId: string, options: { confirmResend?: boolean } = {}): Promise<PayoutRecord> { return settlement.retryPayout(this.ctx, payoutId, options); }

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
}
