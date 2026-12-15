import {
  CHECKIN_EARLY_GRACE_MS,
  normalizeCompressedPubkey,
  randomHex32,
} from '@turnup/shared';
import type {
  AttendanceMerkleProof,
  CkbClient,
  FiberEngine,
  FiberInvoiceStatus,
  Hex,
  PayoutRecord,
  PublicEventAttendeeSummary,
  PublicRsvpRecord,
  PublicTurnupEvent,
  RsvpRecord,
  RsvpStatus,
  SplitMode,
  TelemetryEvent,
  TurnupEvent,
} from '@turnup/shared';
import type { TurnupDatabase } from './db.js';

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
  /** Per-identity bearer token proving ownership of an existing pubkey. */
  identityToken?: string;
  /** Set ONLY by the HTTP layer after verifying demo mode + admin token. */
  demoAdminVerified?: boolean;
  /** Set ONLY by the HTTP layer when demoMode is enabled on a sandbox server. */
  allowDemoPersonaWithoutToken?: boolean;
  autoPayFromNodeId?: string;
}

export interface RsvpResult {
  rsvp: PublicRsvpRecord;
  rsvpSecret: string;
  /** Issued once on the first RSVP for a new pubkey. */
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

export interface SandboxPayResult {
  rsvp: PublicRsvpRecord;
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

export interface PlannedPayout {
  recipientId: string;
  recipientName: string;
  recipientPubkey: Hex;
  reason: PayoutRecord['reason'];
  amount: bigint;
}

export const DUPLICATE_BLOCKING_STATUSES: readonly RsvpStatus[] = [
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

export function toPublicRsvp(rsvp: RsvpRecord): PublicRsvpRecord {
  const { paymentPreimage, rsvpSecretHash: _rsvpSecretHash, ...rest } = rsvp;
  return {
    ...rest,
    revealedPreimage: rsvp.status === 'no_show_settled' ? paymentPreimage : null,
  };
}

export function toPublicAttendeeSummary(rsvp: RsvpRecord): PublicEventAttendeeSummary {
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

export function parseNonNegativeBigInt(value: string | bigint, field: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be non-negative`);
    return value;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be an integer string`);
  }
  return BigInt(value.trim());
}

export function splitEvenly(pool: bigint, count: number): bigint[] {
  const n = BigInt(count);
  const base = pool / n;
  const remainder = pool % n;
  return Array.from({ length: count }, (_, index) => base + (index === 0 ? remainder : 0n));
}

export function slugify(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'event'}-${randomHex32().slice(2, 10)}`;
}

export function normalizePubkeyInput(value: string, field: string): Hex {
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

export function safeErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return 'Unknown error';
}

export function isAlreadyCancelledError(err: unknown): boolean {
  return err instanceof Error && /already.?cancel/i.test(err.message);
}

export function rsvpRef(rsvp: Pick<RsvpRecord, 'id' | 'attendeeId' | 'paymentHash'>): Record<string, unknown> {
  return {
    rsvpId: rsvp.id,
    attendeeId: rsvp.attendeeId,
    paymentHash: rsvp.paymentHash,
  };
}

export function payoutRef(payout: PayoutRecord): Record<string, unknown> {
  return {
    payoutId: payout.id,
    recipientId: payout.recipientId,
    recipientPubkey: payout.recipientPubkey,
    amountShannons: payout.amountShannons,
    reason: payout.reason,
    status: payout.status,
    paymentHash: payout.paymentHash,
  };
}
