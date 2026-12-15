import { randomUUID } from 'node:crypto';
import {
  MAX_EVENT_CAPACITY,
  computeAttendanceMerkleProof,
  isValidCompressedPubkey,
  normalizeCompressedPubkey,
  randomHex32,
  sha256Utf8,
  verifyAttendanceMerkleProof,
} from '@turnup/shared';
import type {
  FiberInvoiceStatus,
  Hex,
  PublicParticipant,
  PublicRsvpRecord,
  PublicTurnupEvent,
  ReputationRecord,
  RsvpStatus,
  SplitMode,
  TurnupEvent,
} from '@turnup/shared';
import type { ServiceContext } from './context.js';
import {
  TurnupError,
  normalizePubkeyInput,
  parseNonNegativeBigInt,
  safeErrorMessage,
  slugify,
  toPublicAttendeeSummary,
  toPublicEvent,
  toPublicRsvp,
} from './types.js';
import type {
  AttendanceProofResult,
  CreateEventInput,
  CreateEventResult,
  EventDetails,
  EventStats,
  SponsorFundingResult,
} from './types.js';

const MAX_SPONSOR_EXPIRY_SECONDS = 14 * 24 * 3600;
const MIN_SPONSOR_EXPIRY_SECONDS = 600;

function validateOptionalIntTimestamp(value: number | undefined, field: string): void {
  if (value !== undefined && !Number.isInteger(value)) {
    throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be an integer millisecond timestamp`);
  }
}

export async function createEvent(
  ctx: ServiceContext,
  input: CreateEventInput,
): Promise<CreateEventResult> {
  const title = input.title?.trim() ?? '';
  const venue = input.venue?.trim() ?? '';
  const description = input.description?.trim() ?? '';
  if (!title) throw new TurnupError(400, 'VALIDATION_ERROR', 'title is required');
  if (title.length > 140) throw new TurnupError(400, 'VALIDATION_ERROR', 'title must be at most 140 characters');
  if (!venue) throw new TurnupError(400, 'VALIDATION_ERROR', 'venue is required');
  if (venue.length > 200) throw new TurnupError(400, 'VALIDATION_ERROR', 'venue must be at most 200 characters');
  if (description.length > 2000) {
    throw new TurnupError(400, 'VALIDATION_ERROR', 'description must be at most 2000 characters');
  }
  if (!Number.isInteger(input.capacity) || input.capacity < 1 || input.capacity > MAX_EVENT_CAPACITY) {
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

  validateOptionalIntTimestamp(input.startsAt, 'startsAt');
  validateOptionalIntTimestamp(input.checkinCutoffAt, 'checkinCutoffAt');
  validateOptionalIntTimestamp(input.earlyCancelDeadlineAt, 'earlyCancelDeadlineAt');

  const createdAt = Math.trunc(ctx.currentNow());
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
    const rawExpirySec = Math.ceil((checkinCutoffAt - createdAt) / 1000);
    const expirySeconds = Math.min(
      MAX_SPONSOR_EXPIRY_SECONDS,
      Math.max(MIN_SPONSOR_EXPIRY_SECONDS, rawExpirySec),
    );
    try {
      const invoice = await ctx.fiber.createStandardInvoice({
        amountShannons: sponsorPoolShannons.toString(),
        description: `Turnup sponsor pool: ${title}`,
        expirySeconds,
      });
      sponsorInvoiceAddress = invoice.invoiceAddress;
      sponsorPaymentHash = invoice.paymentHash;
    } catch (err) {
      throw new TurnupError(
        502,
        'SPONSOR_INVOICE_FAILED',
        `Failed to create sponsor funding invoice: ${safeErrorMessage(err)}`,
      );
    }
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

  await ctx.withEventLock(event.id, async () => {
    ctx.db.saveEvent(event);
    ctx.db.setRuntimeState('fiber_mode', ctx.fiber.mode, createdAt);
    ctx.emitTelemetry('event_created', `Event "${event.title}" created at ${event.venue}`, event.id, {
      title: event.title,
      venue: event.venue,
      capacity: event.capacity,
      stakeShannons: event.stakeShannons,
      splitMode: event.splitMode,
      sponsorPoolShannons: event.sponsorPoolShannons,
    });
    await ctx.anchorEventOnCkb(event);
  });

  return { event: toPublicEvent(event, ctx.currentNow()), hostToken, kioskToken };
}

export async function retryAnchor(ctx: ServiceContext, eventId: string): Promise<PublicTurnupEvent> {
  return ctx.withEventLock(eventId, async () => {
    const event = ctx.requireEvent(eventId);
    if (event.anchorStatus === 'anchored' && event.ckbCreateTxHash) {
      return toPublicEvent(event, ctx.currentNow());
    }
    await ctx.anchorEventOnCkb(event, {
      throwOnError: true,
      errorMessage: 'Failed to anchor event on CKB',
      failSummary: `CKB anchor retry failed for "${event.title}"`,
    });
    return toPublicEvent(event, ctx.currentNow());
  });
}

export function listEvents(ctx: ServiceContext): PublicTurnupEvent[] {
  const now = ctx.currentNow();
  return ctx.db.listEvents().map((event) => toPublicEvent(event, now));
}

export function getEventDetails(
  ctx: ServiceContext,
  eventId: string,
  options: { isHost?: boolean; rsvpSecret?: string } = {},
): EventDetails {
  const event = ctx.requireEvent(eventId);
  const now = ctx.currentNow();
  const rsvps = ctx.db.listRsvpsByEvent(eventId);
  const payouts = ctx.db.listPayoutsByEvent(eventId);

  const countStatus = (status: RsvpStatus): number =>
    rsvps.filter((rsvp) => rsvp.status === status).length;

  const occupiedSeats = ctx.countOccupiedSeats(rsvps, now);
  const stats: EventStats = {
    capacity: event.capacity,
    occupiedSeats,
    remainingSeats: Math.max(0, event.capacity - occupiedSeats),
    checkedInCount: countStatus('checked_in'),
    heldCount: countStatus('held'),
    pendingHoldCount: rsvps.filter((r) => ctx.isPendingHoldLive(r, now)).length,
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
    ? rsvps.find((r) => ctx.verifyRsvpSecret(r, options.rsvpSecret))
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

export function listReputation(ctx: ServiceContext): ReputationRecord[] {
  return ctx.db.listReputation();
}

export function getReputation(ctx: ServiceContext, pubkeyOrId: string): ReputationRecord {
  if (isValidCompressedPubkey(pubkeyOrId)) {
    const normalized = normalizeCompressedPubkey(pubkeyOrId);
    return (
      ctx.db.getReputation(normalized) ??
      ctx.blankReputation(normalized, normalized, 'Unknown attendee', ctx.currentNow())
    );
  }
  const byId = ctx.db.getReputationByAttendeeId(pubkeyOrId);
  if (!byId) {
    throw new TurnupError(404, 'REPUTATION_NOT_FOUND', `Reputation not found: ${pubkeyOrId}`);
  }
  return byId;
}

export async function fundSponsorPool(
  ctx: ServiceContext,
  eventId: string,
  options: { payerNodeId?: string } = {},
): Promise<SponsorFundingResult> {
  return ctx.withEventLock(eventId, async () => {
    const event = ctx.requireEvent(eventId);
    if (event.status !== 'open' && event.status !== 'checkin_open') {
      throw new TurnupError(
        409,
        'EVENT_NOT_OPEN',
        `Event is ${event.status} and cannot accept sponsor pool funding`,
      );
    }
    if (!event.sponsorPaymentHash || !event.sponsorInvoiceAddress) {
      throw new TurnupError(400, 'NO_SPONSOR_POOL', 'Event has no sponsor funding invoice');
    }
    if (BigInt(event.sponsorFundedShannons) >= BigInt(event.sponsorPoolShannons)) {
      return { event: toPublicEvent(event, ctx.currentNow()), funded: true, invoiceStatus: 'Paid' };
    }
    if (options.payerNodeId) {
      try {
        await ctx.fiber.payStandardInvoiceFromNode({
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
      ctx.persistEngines();
    }
    let status: FiberInvoiceStatus;
    try {
      status = await ctx.fiber.getInvoiceStatus(event.sponsorPaymentHash);
    } catch (err) {
      throw new TurnupError(
        502,
        'SPONSOR_STATUS_FAILED',
        `Failed to query sponsor invoice status: ${safeErrorMessage(err)}`,
      );
    }
    ctx.persistEngines();
    if (status === 'Paid') {
      event.sponsorFundedShannons = event.sponsorPoolShannons;
      ctx.db.saveEvent(event);
      ctx.emitTelemetry(
        'sponsor_pool_funded',
        `Sponsor pool funded with ${event.sponsorPoolShannons} Shannons`,
        event.id,
        {
          sponsorPoolShannons: event.sponsorPoolShannons,
          sponsorFundedShannons: event.sponsorFundedShannons,
          paymentHash: event.sponsorPaymentHash,
        },
      );
      return { event: toPublicEvent(event, ctx.currentNow()), funded: true, invoiceStatus: status };
    }
    return { event: toPublicEvent(event, ctx.currentNow()), funded: false, invoiceStatus: status };
  });
}

export async function cancelEvent(ctx: ServiceContext, eventId: string): Promise<EventDetails> {
  return ctx.withEventLock(eventId, async () => {
    const event = ctx.requireEvent(eventId);
    if (event.status === 'settled') {
      throw new TurnupError(409, 'EVENT_ALREADY_SETTLED', 'Event is already settled');
    }
    if (event.status === 'settling') {
      throw new TurnupError(409, 'EVENT_SETTLING', 'Cannot cancel event during settlement');
    }
    if (event.status === 'cancelled') return getEventDetails(ctx, eventId, { isHost: true });

    const now = ctx.currentNow();
    const rsvps = ctx.db.listRsvpsByEvent(event.id);
    let releasedHolds = 0;
    let failedCancelError: string | null = null;

    for (const rsvp of rsvps) {
      let invoiceStatus = rsvp.invoiceStatus;
      if (rsvp.paymentHash && (rsvp.status === 'held' || rsvp.status === 'pending_hold')) {
        const rel = await ctx.releaseHoldInvoice(
          event.id,
          rsvp,
          `Hold cancelled at $0 fee because event was cancelled (${rsvp.attendeeName})`,
        );
        if (!rel.ok) {
          failedCancelError = rel.error ?? 'Hold invoice cancel failed';
          continue;
        }
        invoiceStatus = rel.invoiceStatus;
        releasedHolds++;
      }
      if (
        ['pending_hold', 'held', 'vip_confirmed', 'checked_in', 'waitlisted'].includes(rsvp.status)
      ) {
        ctx.db.updateRsvpStatusIf(rsvp.id, rsvp.status, {
          status: 'cancelled_early',
          waitlistPosition: null,
          holdDeadlineAt: null,
          invoiceStatus,
          updatedAt: now,
        });
      }
    }
    ctx.persistEngines();
    if (failedCancelError) {
      throw new TurnupError(
        502,
        'HOLD_CANCEL_FAILED',
        `Failed to cancel Hold Invoice during event cancellation: ${failedCancelError}`,
      );
    }

    event.status = 'cancelled';
    event.settlementPhase = 'idle';
    ctx.db.saveEvent(event);
    ctx.emitTelemetry('event_cancelled', `Event "${event.title}" cancelled by host`, event.id, {
      releasedHolds,
    });
    return getEventDetails(ctx, eventId, { isHost: true });
  });
}

export function getAttendanceProof(
  ctx: ServiceContext,
  eventId: string,
  rsvpId: string,
): AttendanceProofResult {
  const event = ctx.requireEvent(eventId);
  const leaves = ctx.db.listRsvpsByEvent(eventId).map((rsvp) => ({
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
  return { eventId, rsvpId, merkleRoot: proof.root, proof, verified, valid: verified };
}

export function getRsvpForViewer(
  ctx: ServiceContext,
  rsvpId: string,
  options: { hostToken?: string | null; rsvpSecret?: string | null } = {},
): PublicRsvpRecord {
  const rsvp = ctx.db.getRsvp(rsvpId);
  if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
  const event = ctx.requireEvent(rsvp.eventId);
  if (!ctx.verifyHostToken(event, options.hostToken) && !ctx.verifyRsvpSecret(rsvp, options.rsvpSecret)) {
    throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret or host token required');
  }
  return toPublicRsvp(rsvp);
}

export async function getInspectorState(ctx: ServiceContext) {
  const [cluster, ckbStatus] = await Promise.all([
    ctx.fiber.getClusterSnapshot(),
    ctx.ckb.getStatus(),
  ]);
  const events = ctx.db.listEvents();
  const participants: PublicParticipant[] = ctx.fiber.getParticipants().map((p) => ({
    id: p.id,
    name: p.name,
    role: p.role,
    pubkey: p.pubkey,
    ckbAddress: p.ckbAddress,
  }));
  return {
    fiberMode: ctx.fiber.mode,
    fiberCurrency: ctx.fiber.currency,
    ckbMode: ctx.ckb.mode,
    cluster,
    participants,
    ckb: ckbStatus,
    eventsCount: events.length,
    settledEventsCount: events.filter((e) => e.status === 'settled').length,
    telemetry: ctx.db.listRecentTelemetry(50),
  };
}
