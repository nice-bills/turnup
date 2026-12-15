import { randomUUID } from 'node:crypto';
import {
  CHECKIN_EARLY_GRACE_MS, computeReputationTier, generateRotatingQr, randomHex32,
  sha256Utf8, signCheckinReceipt, timingSafeHexEqual, verifyRotatingQr,
} from '@turnup/shared';
import type {
  FiberInvoiceStatus, Hex, HoldInvoiceResult, PublicRsvpRecord, RsvpRecord, RsvpStatus, TurnupEvent,
} from '@turnup/shared';
import type { ServiceContext } from './context.js';
import {
  DUPLICATE_BLOCKING_STATUSES, TurnupError, isAlreadyCancelledError,
  normalizePubkeyInput, rsvpRef, safeErrorMessage, toPublicEvent, toPublicRsvp,
} from './types.js';
import type {
  CancelRsvpOptions, CancelRsvpResult, CheckInAttendeeInput, CheckInResult,
  RsvpForEventInput, RsvpResult, SandboxPayResult, SweepResult,
} from './types.js';

function lockHoldRsvp(
  ctx: ServiceContext, eventId: string, rsvp: RsvpRecord,
  invoiceStatus: FiberInvoiceStatus, summary: string, now: number,
): boolean {
  const locked = ctx.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
    status: 'held', invoiceStatus, holdLockedAt: now, holdDeadlineAt: null, updatedAt: now,
  });
  if (locked) {
    ctx.emitTelemetry('rsvp_hold_locked', summary, eventId, {
      ...rsvpRef(rsvp), amountShannons: rsvp.requiredStakeShannons,
    });
  }
  return locked;
}

async function expireHoldRsvp(
  ctx: ServiceContext, event: TurnupEvent, rsvp: RsvpRecord,
  invoiceStatus: FiberInvoiceStatus | null, summary: string, now: number, promote: boolean,
): Promise<{ expired: boolean; promoted: PublicRsvpRecord | null }> {
  const expired = ctx.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', {
    status: 'expired', invoiceStatus, holdDeadlineAt: null, waitlistPosition: null, updatedAt: now,
  });
  if (!expired) return { expired: false, promoted: null };
  ctx.emitTelemetry('hold_expired', summary, event.id, {
    ...rsvpRef(rsvp), amountShannons: rsvp.requiredStakeShannons,
  });
  return { expired: true, promoted: promote ? await promoteNextWaitlistedLocked(ctx, event, now) : null };
}

async function createHoldInvoiceForRsvp(
  ctx: ServiceContext, amountShannons: string, description: string, finalExpiryDeltaMs: number,
): Promise<HoldInvoiceResult> {
  try {
    const invoice = await ctx.fiber.createHoldInvoice({
      amountShannons, description,
      expirySeconds: Math.max(1, Math.ceil(ctx.holdPaymentWindowMs / 1000)),
      finalExpiryDeltaMs,
    });
    ctx.persistEngines();
    return invoice;
  } catch (err) {
    throw new TurnupError(502, 'HOLD_INVOICE_FAILED', `Failed to create Hold Invoice: ${safeErrorMessage(err)}`);
  }
}

function verifyDemoPayerNode(
  ctx: ServiceContext, autoPayFromNodeId: string | undefined,
  attendeePubkey: Hex, demoAdminVerified: boolean | undefined,
): boolean {
  if (!autoPayFromNodeId) return false;
  const payer = ctx.fiber.getParticipants().find((p) => p.id === autoPayFromNodeId);
  if (!payer || payer.role === 'hub') {
    throw new TurnupError(400, 'INVALID_DEMO_NODE', `Unknown or non-payer demo node: ${autoPayFromNodeId}`);
  }
  if (payer.pubkey.toLowerCase() !== attendeePubkey) {
    throw new TurnupError(403, 'DEMO_NODE_PUBKEY_MISMATCH', 'Demo auto-pay node pubkey must match attendeePubkey');
  }
  return Boolean(demoAdminVerified);
}

export async function rsvpForEvent(ctx: ServiceContext, input: RsvpForEventInput): Promise<RsvpResult> {
  const attendeeId = input.attendeeId?.trim() ?? '';
  const attendeeName = input.attendeeName?.trim() ?? '';
  if (!attendeeId || attendeeId.length > 120) throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeId is required (max 120 chars)');
  if (!attendeeName || attendeeName.length > 140) throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeName is required (max 140 chars)');
  const attendeePubkey = normalizePubkeyInput(input.attendeePubkey, 'attendeePubkey');
  const attendeeCkbAddress = input.attendeeCkbAddress ?? '';
  if (attendeeCkbAddress.length > 300) throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeCkbAddress is too long');

  return ctx.withEventLock(input.eventId, async () => {
    const event = ctx.requireEvent(input.eventId);
    if (event.status !== 'open' && event.status !== 'checkin_open') {
      throw new TurnupError(409, 'EVENT_NOT_OPEN', 'Event is not accepting RSVPs');
    }
    const now = ctx.currentNow();
    if (now > event.checkinCutoffAt) throw new TurnupError(409, 'EVENT_CLOSED', 'Event RSVP window has closed');
    await sweepExpiredHoldsLocked(ctx, event, now);

    // B1 + B2: Verify demo payer node ownership and pubkey identity token.
    const demoNodeOwnsPubkey = verifyDemoPayerNode(ctx, input.autoPayFromNodeId, attendeePubkey, input.demoAdminVerified);
    const existingRep = ctx.db.getReputation(attendeePubkey);
    const existingIdentityHash = ctx.db.getIdentityTokenHash(attendeePubkey);
    const hasValidToken = Boolean(
      existingIdentityHash && input.identityToken && timingSafeHexEqual(sha256Utf8(input.identityToken), existingIdentityHash),
    );
    const tierInfo = existingRep
      ? computeReputationTier(existingRep.attendedCount, existingRep.noShowCount)
      : computeReputationTier(0, 0);

    const isBuiltInDemoPersona = Boolean(
      input.allowDemoPersonaWithoutToken &&
      ctx.fiber.getParticipants().some((p) => p.role !== 'hub' && p.pubkey.toLowerCase() === attendeePubkey),
    );
    if (existingRep && (existingIdentityHash || tierInfo.tier === 'vip') && !(hasValidToken || demoNodeOwnsPubkey || isBuiltInDemoPersona)) {
      throw new TurnupError(403, 'PUBKEY_OWNERSHIP_REQUIRED', 'Valid identityToken required to RSVP with this pubkey');
    }

    const pendingIdentityToken = !existingIdentityHash ? randomHex32() : undefined;
    const requiredStakeShannons = (BigInt(event.stakeShannons) * BigInt(tierInfo.stakeMultiplier)).toString();
    const rsvpSecret = randomHex32();
    let finalExpiryDeltaMs = 0;
    let reserved: RsvpRecord;

    try {
      reserved = ctx.db.transaction(() => {
        const existingRsvps = ctx.db.listRsvpsByEvent(event.id);
        if (existingRsvps.some((r) => r.attendeePubkey.toLowerCase() === attendeePubkey && DUPLICATE_BLOCKING_STATUSES.includes(r.status))) {
          throw new TurnupError(409, 'DUPLICATE_RSVP', 'Attendee already has an active RSVP for this event');
        }
        const occupied = ctx.countOccupiedSeats(existingRsvps, now);
        const rsvp: RsvpRecord = {
          id: `rsvp_${randomUUID()}`, eventId: event.id, attendeeId, attendeeName, attendeePubkey, attendeeCkbAddress,
          status: 'pending_hold', reputationTier: tierInfo.tier, stakeMultiplier: tierInfo.stakeMultiplier,
          requiredStakeShannons, rsvpSecretHash: sha256Utf8(rsvpSecret), holdDeadlineAt: null,
          paymentHash: null, paymentPreimage: null, invoiceAddress: null, invoiceStatus: null,
          holdLockedAt: null, checkedInAt: null, checkinReceiptSig: null, settledAt: null,
          payoutReceivedShannons: '0', payoutPaymentHash: null, waitlistPosition: null,
          reputationApplied: false, createdAt: now, updatedAt: now,
        };
        if (occupied >= event.capacity) {
          rsvp.status = 'waitlisted';
          rsvp.waitlistPosition = existingRsvps.filter((r) => r.status === 'waitlisted').reduce((m, r) => Math.max(m, r.waitlistPosition ?? 0), 0) + 1;
        } else if (tierInfo.stakeMultiplier === 0) {
          rsvp.status = 'vip_confirmed';
          rsvp.requiredStakeShannons = '0';
        } else {
          rsvp.holdDeadlineAt = now + ctx.holdPaymentWindowMs;
          finalExpiryDeltaMs = ctx.computeHoldExpiryDelta(event, now);
        }
        ctx.db.saveRsvp(rsvp);
        return rsvp;
      });
    } catch (err) {
      if (err instanceof TurnupError) throw err;
      if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
        throw new TurnupError(409, 'DUPLICATE_RSVP', 'Attendee already has an active RSVP for this event');
      }
      throw err;
    }

    const commitIdentity = async (): Promise<string | undefined> => {
      let issued: string | undefined;
      await ctx.withPubkeyLock(attendeePubkey, async () => {
        ctx.db.transaction(() => {
          ctx.upsertReputation({ attendeeId, attendeeName, attendeePubkey }, now);
          if (pendingIdentityToken && !ctx.db.getIdentityTokenHash(attendeePubkey)) {
            ctx.db.setIdentityTokenHash(attendeePubkey, sha256Utf8(pendingIdentityToken));
            issued = pendingIdentityToken;
          }
        });
      });
      return issued;
    };

    if (reserved.status === 'waitlisted' || reserved.status === 'vip_confirmed') {
      const issuedToken = await commitIdentity();
      ctx.emitTelemetry(
        reserved.status === 'waitlisted' ? 'rsvp_waitlisted' : 'rsvp_vip_confirmed',
        reserved.status === 'waitlisted'
          ? `${attendeeName} joined the waitlist at position ${reserved.waitlistPosition}`
          : `${attendeeName} confirmed as VIP (0x deposit, no Hold Invoice)`,
        event.id,
        reserved.status === 'waitlisted'
          ? { rsvpId: reserved.id, attendeeId, waitlistPosition: reserved.waitlistPosition }
          : { rsvpId: reserved.id, attendeeId, tier: tierInfo.tier, reliabilityScore: tierInfo.reliabilityScore },
      );
      return { rsvp: toPublicRsvp(reserved), rsvpSecret, ...(issuedToken ? { identityToken: issuedToken } : {}) };
    }

    let invoice: HoldInvoiceResult;
    try { invoice = await createHoldInvoiceForRsvp(ctx, requiredStakeShannons, `Turnup RSVP: ${event.title}`, finalExpiryDeltaMs); }
    catch (err) { ctx.db.deleteRsvp(reserved.id); throw err; }

    const transitioned = ctx.db.updateRsvpStatusIf(reserved.id, 'pending_hold', {
      paymentHash: invoice.paymentHash, paymentPreimage: invoice.paymentPreimage,
      invoiceAddress: invoice.invoiceAddress, invoiceStatus: invoice.status,
      holdDeadlineAt: reserved.holdDeadlineAt, updatedAt: now,
    });
    if (!transitioned) { ctx.db.deleteRsvp(reserved.id); throw new TurnupError(409, 'CONCURRENT_MODIFICATION', 'RSVP state changed unexpectedly'); }
    ctx.emitTelemetry('rsvp_hold_created', `Hold Invoice created for ${attendeeName} (${tierInfo.stakeMultiplier}x stake)`, event.id, {
      rsvpId: reserved.id, attendeeId, paymentHash: invoice.paymentHash,
      amountShannons: requiredStakeShannons, tier: tierInfo.tier, holdDeadlineAt: reserved.holdDeadlineAt,
    });

    let latest = ctx.db.getRsvp(reserved.id)!;
    if (input.autoPayFromNodeId) {
      const cleanupFailedHold = async () => {
        try { await ctx.fiber.cancelHoldInvoice(invoice.paymentHash); } catch { /* ignore */ }
        ctx.db.deleteRsvp(reserved.id);
        ctx.persistEngines();
      };
      let paid;
      try {
        paid = await ctx.fiber.payHoldInvoiceFromNode({
          payerNodeId: input.autoPayFromNodeId, invoiceAddress: invoice.invoiceAddress, paymentHash: invoice.paymentHash,
        });
      } catch (err) {
        await cleanupFailedHold();
        ctx.emitTelemetry('settle_error', `Hold payment failed for ${attendeeName}`, event.id, { rsvpId: reserved.id, error: safeErrorMessage(err) });
        throw new TurnupError(502, 'HOLD_PAYMENT_FAILED', `Hold payment failed: ${safeErrorMessage(err)}`);
      }
      ctx.persistEngines();
      if (paid.status !== 'Received') {
        await cleanupFailedHold();
        throw new TurnupError(502, 'HOLD_PAYMENT_FAILED', `Demo node payment did not reach Received state (got ${paid.status}/${paid.paymentStatus})`);
      }
      lockHoldRsvp(ctx, event.id, latest, 'Received', `Hold locked for ${attendeeName} via ${input.autoPayFromNodeId}`, ctx.currentNow());
      latest = ctx.db.getRsvp(reserved.id)!;
    }

    const issuedToken = await commitIdentity();
    return { rsvp: toPublicRsvp(latest), rsvpSecret, ...(issuedToken ? { identityToken: issuedToken } : {}) };
  });
}

export async function syncExternalHoldPayment(ctx: ServiceContext, rsvpId: string): Promise<PublicRsvpRecord> {
  const initial = ctx.db.getRsvp(rsvpId);
  if (!initial) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
  return ctx.withEventLock(initial.eventId, async () => {
    const rsvp = ctx.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    if (rsvp.status === 'held') return toPublicRsvp(rsvp);
    if (rsvp.status !== 'pending_hold' || !rsvp.paymentHash) {
      throw new TurnupError(409, 'INVALID_RSVP_STATE', `RSVP is ${rsvp.status}, not pending_hold`);
    }
    const event = ctx.requireEvent(rsvp.eventId);
    const now = ctx.currentNow();
    let invoiceStatus: FiberInvoiceStatus;
    try { invoiceStatus = await ctx.fiber.getInvoiceStatus(rsvp.paymentHash); } catch (err) {
      throw new TurnupError(502, 'INVOICE_STATUS_FAILED', `Failed to query Hold Invoice status: ${safeErrorMessage(err)}`);
    }
    if (invoiceStatus === 'Received' || invoiceStatus === 'Paid') {
      lockHoldRsvp(ctx, rsvp.eventId, rsvp, invoiceStatus, `Hold locked for ${rsvp.attendeeName} (external wallet payment confirmed)`, now);
    } else if (invoiceStatus === 'Cancelled' || invoiceStatus === 'Expired') {
      await expireHoldRsvp(ctx, event, rsvp, invoiceStatus, `Hold expired for ${rsvp.attendeeName}`, now, true);
    } else {
      ctx.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', { invoiceStatus, updatedAt: now });
    }
    ctx.persistEngines();
    return toPublicRsvp(ctx.db.getRsvp(rsvp.id)!);
  });
}

export async function sandboxPayHold(
  ctx: ServiceContext, rsvpId: string, rsvpSecret: string,
): Promise<SandboxPayResult> {
  const initial = ctx.db.getRsvp(rsvpId);
  if (!initial) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
  if (!ctx.verifyRsvpSecret(initial, rsvpSecret)) {
    throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret required');
  }
  return ctx.withEventLock(initial.eventId, async () => {
    const rsvp = ctx.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    if (!ctx.verifyRsvpSecret(rsvp, rsvpSecret)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret required');
    }
    if (rsvp.status !== 'pending_hold' || !rsvp.invoiceAddress || !rsvp.paymentHash) {
      throw new TurnupError(409, 'INVALID_RSVP_STATE', `RSVP is ${rsvp.status}, not pending_hold with an invoice`);
    }
    const participant = ctx.fiber
      .getParticipants()
      .find((p) => p.role !== 'hub' && p.pubkey.toLowerCase() === rsvp.attendeePubkey.toLowerCase());
    if (!participant) {
      throw new TurnupError(400, 'INVALID_SANDBOX_PAYER', 'Only built-in Testnet cluster participants can use sandbox pay');
    }
    let paid: { status: FiberInvoiceStatus };
    try {
      paid = await ctx.fiber.payHoldInvoiceFromNode({
        payerNodeId: participant.id,
        invoiceAddress: rsvp.invoiceAddress,
        paymentHash: rsvp.paymentHash,
      });
    } catch (err) {
      ctx.emitTelemetry('settle_error', `Sandbox hold payment failed for ${rsvp.attendeeName}`, rsvp.eventId, {
        rsvpId: rsvp.id, error: safeErrorMessage(err),
      });
      throw new TurnupError(502, 'HOLD_PAYMENT_FAILED', `Hold payment failed: ${safeErrorMessage(err)}`);
    }
    ctx.persistEngines();
    if (paid.status !== 'Received' && paid.status !== 'Paid') {
      throw new TurnupError(502, 'HOLD_PAYMENT_FAILED', `Hold payment did not reach Received state (got ${paid.status})`);
    }
    lockHoldRsvp(
      ctx, rsvp.eventId, rsvp, paid.status,
      `Hold locked for ${rsvp.attendeeName} via Testnet wallet ${participant.id}`,
      ctx.currentNow(),
    );
    return { rsvp: toPublicRsvp(ctx.db.getRsvp(rsvpId)!) };
  });
}

export async function sweepExpiredHolds(ctx: ServiceContext, eventId?: string): Promise<SweepResult> {
  if (eventId) {
    return ctx.withEventLock(eventId, async () => sweepExpiredHoldsLocked(ctx, ctx.requireEvent(eventId), ctx.currentNow()));
  }
  const combined: SweepResult = { expiredRsvpIds: [], promoted: [] };
  for (const ev of ctx.db.listEvents()) {
    const res = await ctx.withEventLock(ev.id, async () => {
      const event = ctx.db.getEvent(ev.id);
      return event ? sweepExpiredHoldsLocked(ctx, event, ctx.currentNow()) : { expiredRsvpIds: [], promoted: [] };
    });
    combined.expiredRsvpIds.push(...res.expiredRsvpIds);
    combined.promoted.push(...res.promoted);
  }
  return combined;
}

export async function sweepExpiredHoldsLocked(ctx: ServiceContext, event: TurnupEvent, now: number): Promise<SweepResult> {
  const result: SweepResult = { expiredRsvpIds: [], promoted: [] };
  if (event.status === 'settled' || event.status === 'cancelled') return result;

  for (const rsvp of ctx.db.listRsvpsByEvent(event.id)) {
    if (rsvp.status !== 'pending_hold' || rsvp.holdDeadlineAt === null || rsvp.holdDeadlineAt > now) continue;
    let invoiceStatus: FiberInvoiceStatus | null = rsvp.invoiceStatus;
    if (rsvp.paymentHash) {
      let observed: FiberInvoiceStatus | null = null;
      try { observed = await ctx.fiber.getInvoiceStatus(rsvp.paymentHash); } catch { observed = null; }
      if (observed === null) continue; // Retry on next sweep instead of stranding a live TLC.
      if (observed === 'Received' || observed === 'Paid') {
        lockHoldRsvp(ctx, event.id, rsvp, observed, `Hold locked for ${rsvp.attendeeName} before expiry`, now);
        continue;
      }
      if (observed === 'Open') {
        try {
          invoiceStatus = (await ctx.fiber.cancelHoldInvoice(rsvp.paymentHash)).status;
          ctx.persistEngines();
        } catch (err) {
          if (isAlreadyCancelledError(err)) invoiceStatus = 'Cancelled';
          else continue; // Retry on next sweep if cancel failed.
        }
      } else {
        invoiceStatus = observed;
      }
    }
    const { expired, promoted } = await expireHoldRsvp(
      ctx, event, rsvp, invoiceStatus, `Unpaid hold expired for ${rsvp.attendeeName}`, now, true,
    );
    if (expired) {
      result.expiredRsvpIds.push(rsvp.id);
      if (promoted) result.promoted.push(promoted);
    }
  }
  return result;
}

export async function promoteNextWaitlistedLocked(
  ctx: ServiceContext, event: TurnupEvent, now: number,
): Promise<PublicRsvpRecord | null> {
  const waitlisted = ctx.db
    .listRsvpsByEvent(event.id)
    .filter((r) => r.status === 'waitlisted')
    .sort((a, b) => (a.waitlistPosition ?? Number.MAX_SAFE_INTEGER) - (b.waitlistPosition ?? Number.MAX_SAFE_INTEGER) || a.createdAt - b.createdAt);
  const next = waitlisted[0];
  if (!next) return null;

  const latestRep = ctx.db.getReputation(next.attendeePubkey);
  const tierInfo = latestRep
    ? computeReputationTier(latestRep.attendedCount, latestRep.noShowCount)
    : computeReputationTier(0, 0);

  let data: Record<string, unknown>;
  if (tierInfo.stakeMultiplier === 0) {
    const ok = ctx.db.updateRsvpStatusIf(next.id, 'waitlisted', {
      status: 'vip_confirmed', reputationTier: tierInfo.tier, stakeMultiplier: 0, requiredStakeShannons: '0',
      paymentHash: null, paymentPreimage: null, invoiceAddress: null, invoiceStatus: null,
      waitlistPosition: null, holdDeadlineAt: null, updatedAt: now,
    });
    if (!ok) return null;
    data = { rsvpId: next.id, attendeeId: next.attendeeId, tier: tierInfo.tier, depositShannons: '0' };
  } else {
    let finalExpiryDeltaMs: number;
    try { finalExpiryDeltaMs = ctx.computeHoldExpiryDelta(event, now); } catch { return null; }
    const requiredStakeShannons = (BigInt(event.stakeShannons) * BigInt(tierInfo.stakeMultiplier)).toString();
    const invoice = await createHoldInvoiceForRsvp(
      ctx, requiredStakeShannons, `Turnup RSVP (waitlist promotion): ${event.title}`, finalExpiryDeltaMs,
    );
    const holdDeadlineAt = now + ctx.holdPaymentWindowMs;
    const ok = ctx.db.updateRsvpStatusIf(next.id, 'waitlisted', {
      status: 'pending_hold', reputationTier: tierInfo.tier, stakeMultiplier: tierInfo.stakeMultiplier,
      requiredStakeShannons, paymentHash: invoice.paymentHash, paymentPreimage: invoice.paymentPreimage,
      invoiceAddress: invoice.invoiceAddress, invoiceStatus: invoice.status,
      holdDeadlineAt, waitlistPosition: null, updatedAt: now,
    });
    if (!ok) {
      try { await ctx.fiber.cancelHoldInvoice(invoice.paymentHash); } catch { /* ignore */ }
      return null;
    }
    data = {
      rsvpId: next.id, attendeeId: next.attendeeId, tier: tierInfo.tier,
      paymentHash: invoice.paymentHash, amountShannons: requiredStakeShannons, holdDeadlineAt,
    };
  }

  ctx.db.transaction(() => {
    waitlisted.slice(1).forEach((r, idx) => ctx.db.updateRsvpStatusIf(r.id, 'waitlisted', { waitlistPosition: idx + 1, updatedAt: now }));
  });
  const latest = ctx.db.getRsvp(next.id)!;
  ctx.emitTelemetry('rsvp_waitlist_promoted', `${next.attendeeName} promoted from waitlist into a ${latest.status} seat`, event.id, { ...data, newStatus: latest.status });
  return toPublicRsvp(latest);
}

export async function cancelRsvpEarly(
  ctx: ServiceContext, rsvpId: string, options: CancelRsvpOptions = {},
): Promise<CancelRsvpResult> {
  const initial = ctx.db.getRsvp(rsvpId);
  if (!initial) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
  return ctx.withEventLock(initial.eventId, async () => {
    const rsvp = ctx.db.getRsvp(rsvpId);
    if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `RSVP not found: ${rsvpId}`);
    const event = ctx.requireEvent(rsvp.eventId);
    const force = options.force === true;
    const now = ctx.currentNow();

    const cancellable: RsvpStatus[] = ['held', 'pending_hold', 'vip_confirmed', 'waitlisted'];
    if (!cancellable.includes(rsvp.status)) throw new TurnupError(409, 'INVALID_RSVP_STATE', `RSVP with status "${rsvp.status}" cannot be cancelled`);
    if (event.status === 'settled' || event.status === 'settling' || event.status === 'cancelled') {
      throw new TurnupError(409, 'EVENT_NOT_CANCELLABLE', `Event is ${event.status}`);
    }
    if (now > event.earlyCancelDeadlineAt && !force) throw new TurnupError(400, 'EARLY_CANCEL_DEADLINE_PASSED', 'Early cancel deadline has passed');
    if (!force && !ctx.verifyRsvpSecret(rsvp, options.rsvpSecret)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret or host token required to cancel this RSVP');
    }

    const previousStatus = rsvp.status;
    const wasSeated = ['held', 'pending_hold', 'vip_confirmed'].includes(previousStatus);
    let invoiceStatus = rsvp.invoiceStatus;
    if (rsvp.paymentHash && (previousStatus === 'held' || previousStatus === 'pending_hold')) {
      invoiceStatus = (await ctx.releaseHoldInvoice(
        event.id, rsvp, `Hold cancelled at $0 fee for early cancellation by ${rsvp.attendeeName}`, { throwOnError: true },
      )).invoiceStatus;
    }

    const ok = ctx.db.updateRsvpStatusIf(rsvp.id, previousStatus, {
      status: 'cancelled_early', waitlistPosition: null, holdDeadlineAt: null, invoiceStatus, updatedAt: now,
    });
    if (!ok) throw new TurnupError(409, 'CONCURRENT_MODIFICATION', 'RSVP state changed unexpectedly');

    const latest = ctx.db.getRsvp(rsvp.id)!;
    await ctx.withPubkeyLock(latest.attendeePubkey, async () => { ctx.upsertReputation(latest, now, (rep) => { rep.earlyCancelCount += 1; }); });
    ctx.emitTelemetry('rsvp_cancelled_early', `${latest.attendeeName} cancelled early with $0 fee`, event.id, { ...rsvpRef(latest), previousStatus });
    const promoted = wasSeated ? await promoteNextWaitlistedLocked(ctx, event, now) : null;
    return { rsvp: toPublicRsvp(ctx.db.getRsvp(rsvp.id)!), promoted };
  });
}

export function getLiveDoorQr(ctx: ServiceContext, eventId: string, nowMs?: number) {
  const event = ctx.requireEvent(eventId);
  return generateRotatingQr(event.id, event.qrSecret, nowMs ?? ctx.currentNow());
}

function resolveCheckInRsvp(ctx: ServiceContext, rsvps: RsvpRecord[], input: CheckInAttendeeInput): RsvpRecord {
  const hostOverride = input.hostOverride === true;
  let rsvp = input.rsvpId ? rsvps.find((r) => r.id === input.rsvpId) : undefined;
  if (input.rsvpSecret) {
    const match = rsvps.find((r) => ctx.verifyRsvpSecret(r, input.rsvpSecret));
    if (!match && !hostOverride) throw new TurnupError(401, 'UNAUTHORIZED', 'Invalid rsvpSecret');
    if (match && rsvp && rsvp.id !== match.id && !hostOverride) throw new TurnupError(401, 'UNAUTHORIZED', 'rsvpSecret does not match rsvpId');
    if (match && !rsvp) rsvp = match;
  }
  if (!rsvp && !hostOverride) throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret or host/kiosk token required for check-in');
  if (!rsvp && hostOverride) {
    if (!input.attendeeId) throw new TurnupError(400, 'VALIDATION_ERROR', 'attendeeId or rsvpId is required');
    rsvp =
      rsvps.find((r) => r.attendeeId === input.attendeeId && r.status === 'held') ??
      rsvps.find((r) => r.attendeeId === input.attendeeId && r.status === 'vip_confirmed') ??
      rsvps.find((r) => r.attendeeId === input.attendeeId);
  }
  if (!rsvp) throw new TurnupError(404, 'RSVP_NOT_FOUND', `No RSVP found for attendee ${input.attendeeId ?? input.rsvpId ?? ''}`);
  return rsvp;
}

export async function checkInAttendee(ctx: ServiceContext, input: CheckInAttendeeInput): Promise<CheckInResult> {
  return ctx.withEventLock(input.eventId, async () => {
    const event = ctx.requireEvent(input.eventId);
    if (event.status !== 'open' && event.status !== 'checkin_open') {
      throw new TurnupError(409, 'EVENT_NOT_CHECKIN_OPEN', `Event is ${event.status}`);
    }
    const now = ctx.currentNow();
    const rsvp = resolveCheckInRsvp(ctx, ctx.db.listRsvpsByEvent(event.id), input);
    if (rsvp.status === 'checked_in') throw new TurnupError(409, 'INVALID_RSVP_STATE', 'Attendee is already checked in');
    if (rsvp.status !== 'held' && rsvp.status !== 'vip_confirmed') {
      throw new TurnupError(409, 'INVALID_RSVP_STATE', `RSVP is in status "${rsvp.status}", not eligible for check-in`);
    }
    if (now < event.startsAt - CHECKIN_EARLY_GRACE_MS) {
      throw new TurnupError(400, 'CHECKIN_NOT_OPEN', 'Check-in has not opened yet (opens 15 minutes before event start)');
    }
    if (now > event.checkinCutoffAt) throw new TurnupError(400, 'CHECKIN_CLOSED', 'Check-in window has closed at cutoff');

    const qrCheck = verifyRotatingQr({ eventId: event.id, qrSecret: event.qrSecret, tokenOrEncoded: input.qrToken ?? '', nowMs: now });
    if (!qrCheck.valid) throw new TurnupError(400, 'INVALID_QR_TOKEN', qrCheck.reason ?? 'Invalid QR token');

    const previousStatus = rsvp.status;
    let invoiceStatus = rsvp.invoiceStatus;
    if (rsvp.status === 'held') {
      if (!rsvp.paymentHash) throw new TurnupError(500, 'MISSING_PAYMENT_HASH', 'Held RSVP has no payment hash');
      invoiceStatus = (await ctx.releaseHoldInvoice(
        event.id, rsvp, `Hold cancelled at $0 fee on check-in for ${rsvp.attendeeName}`, { throwOnError: true },
      )).invoiceStatus;
    }

    const receiptSig = signCheckinReceipt({ eventId: event.id, attendeeId: rsvp.attendeeId, checkedInAt: now, qrSecret: event.qrSecret });
    const ok = ctx.db.updateRsvpStatusIf(rsvp.id, previousStatus, {
      status: 'checked_in', checkedInAt: now, checkinReceiptSig: receiptSig, invoiceStatus, holdDeadlineAt: null, updatedAt: now,
    });
    if (!ok) throw new TurnupError(409, 'CONCURRENT_MODIFICATION', 'RSVP state changed unexpectedly');
    if (event.status === 'open') { event.status = 'checkin_open'; ctx.db.saveEvent(event); }

    const latest = ctx.db.getRsvp(rsvp.id)!;
    ctx.emitTelemetry('checkin_verified', `${latest.attendeeName} verified at the door (rotating QR window ${qrCheck.matchedWindow})`, event.id, {
      rsvpId: latest.id, attendeeId: latest.attendeeId, matchedWindow: qrCheck.matchedWindow, checkedInAt: now,
    });
    return { rsvp: toPublicRsvp(latest), event: toPublicEvent(event, now), receiptSig };
  });
}
