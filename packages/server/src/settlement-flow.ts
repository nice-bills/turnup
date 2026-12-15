import { randomUUID } from 'node:crypto';
import { PROTOCOL_FEE_BPS, computeAttendanceMerkleRoot } from '@turnup/shared';
import type { EventStatus, FiberEngine, FiberInvoiceStatus, Hex, PayoutRecord, RsvpRecord, TurnupEvent } from '@turnup/shared';
import type { ServiceContext } from './context.js';
import { getEventDetails } from './event-flow.js';
import { TurnupError, payoutRef, rsvpRef, safeErrorMessage, splitEvenly, toPublicEvent } from './types.js';
import type { EventDetails, PlannedPayout, SettlementPreview } from './types.js';

export function planPayouts(
  ctx: ServiceContext, event: TurnupEvent, checkedIn: RsvpRecord[], forfeitedPool: bigint,
): { planned: PlannedPayout[]; protocolFee: bigint } {
  const hub = ctx.fiber.getParticipants().find((p) => p.role === 'hub');
  const planned: PlannedPayout[] = [];
  let protocolFee = 0n;

  const addVenueFallback = (pool: bigint): void => {
    protocolFee = (pool * PROTOCOL_FEE_BPS) / 10000n;
    const hostAmount = pool - protocolFee;
    if (hostAmount > 0n) {
      planned.push({ recipientId: event.hostId, recipientName: event.hostName, recipientPubkey: event.hostPubkey, reason: 'venue_recovery', amount: hostAmount });
    }
    if (protocolFee > 0n) {
      planned.push({
        recipientId: hub?.id ?? 'turnup-hub', recipientName: hub?.name ?? 'Turnup Hub',
        recipientPubkey: (hub?.pubkey ?? (`0x${'ff'.repeat(32)}` as Hex)) as Hex, reason: 'protocol_fee', amount: protocolFee,
      });
    }
  };

  if (event.splitMode === 'venue_recovery') {
    if (forfeitedPool > 0n) addVenueFallback(forfeitedPool);
  } else {
    const sponsorPool = event.splitMode === 'sponsor_boosted' ? BigInt(event.sponsorFundedShannons) : 0n;
    const totalPool = sponsorPool + forfeitedPool;
    if (checkedIn.length > 0 && totalPool > 0n) {
      const reason: PayoutRecord['reason'] = event.splitMode === 'sponsor_boosted' && forfeitedPool === 0n ? 'sponsor_bonus' : 'attendee_reward';
      const shares = splitEvenly(totalPool, checkedIn.length);
      checkedIn.forEach((rsvp, idx) => {
        const amount = shares[idx] ?? 0n;
        if (amount > 0n) planned.push({ recipientId: rsvp.attendeeId, recipientName: rsvp.attendeeName, recipientPubkey: rsvp.attendeePubkey, reason, amount });
      });
    } else if (checkedIn.length === 0 && forfeitedPool > 0n) {
      addVenueFallback(forfeitedPool);
    }
  }
  return { planned, protocolFee };
}

export function previewSettlement(ctx: ServiceContext, eventId: string): SettlementPreview {
  const event = ctx.requireEvent(eventId);
  const rsvps = ctx.db.listRsvpsByEvent(eventId);
  const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
  const isActiveHold = (r: RsvpRecord) => r.status === 'held' && r.invoiceStatus !== 'Cancelled' && r.invoiceStatus !== 'Expired';
  const potentialNoShows = rsvps.filter((r) => r.status === 'no_show_settled' || r.status === 'vip_confirmed' || isActiveHold(r));
  const forfeitedPool = rsvps.reduce((s, r) => (r.status === 'no_show_settled' || isActiveHold(r) ? s + BigInt(r.requiredStakeShannons) : s), 0n);
  const { planned, protocolFee } = planPayouts(ctx, event, checkedIn, forfeitedPool);
  const sponsorFunded = BigInt(event.sponsorFundedShannons);
  const totalPool = event.splitMode === 'sponsor_boosted' ? sponsorFunded + forfeitedPool : forfeitedPool;

  return {
    eventId: event.id,
    phase: event.status === 'settling' ? event.settlementPhase : toPublicEvent(event, ctx.currentNow()).phase,
    checkedInCount: checkedIn.length,
    potentialNoShowCount: potentialNoShows.length,
    forfeitedPoolShannons: forfeitedPool.toString(),
    sponsorFundedShannons: sponsorFunded.toString(),
    totalPoolShannons: totalPool.toString(),
    protocolFeeShannons: protocolFee.toString(),
    plannedPayouts: planned.map((p) => ({
      recipientId: p.recipientId, recipientName: p.recipientName, recipientPubkey: p.recipientPubkey,
      reason: p.reason, amountShannons: p.amount.toString(),
    })),
  };
}

function retainProtocolFee(ctx: ServiceContext, event: TurnupEvent, payout: PayoutRecord): PayoutRecord {
  const updated: PayoutRecord = { ...payout, paymentHash: null, status: 'success', feeShannons: '0', latencyMs: 0, error: null };
  ctx.db.savePayout(updated);
  ctx.emitTelemetry('payout_sent', `Retained ${updated.amountShannons} Shannons protocol fee on Hub`, event.id, {
    ...payoutRef(updated), feeShannons: '0', latencyMs: 0, retainedByHub: true,
  });
  return updated;
}

async function applyPayoutSuccessAccounting(
  ctx: ServiceContext, event: TurnupEvent, payout: PayoutRecord, previousStatus: PayoutRecord['status'],
): Promise<void> {
  if (previousStatus === 'success' || payout.reason === 'protocol_fee') return;
  const amount = BigInt(payout.amountShannons);
  const now = ctx.currentNow();

  if (event.status === 'settled') {
    event.totalDistributedShannons = (BigInt(event.totalDistributedShannons) + amount).toString();
    ctx.db.saveEvent(event);
  }
  if (payout.reason !== 'attendee_reward' && payout.reason !== 'sponsor_bonus') return;

  const rsvp = ctx.db
    .listRsvpsByEvent(event.id)
    .find((r) => r.status === 'checked_in' && r.attendeePubkey.toLowerCase() === payout.recipientPubkey.toLowerCase());
  if (!rsvp) return;

  ctx.db.updateRsvpStatusIf(rsvp.id, 'checked_in', {
    payoutReceivedShannons: (BigInt(rsvp.payoutReceivedShannons) + amount).toString(),
    payoutPaymentHash: payout.paymentHash,
    updatedAt: now,
  });
  if (event.status === 'settled') {
    await ctx.withPubkeyLock(rsvp.attendeePubkey, async () => {
      const rep = ctx.db.getReputation(rsvp.attendeePubkey);
      if (rep) {
        rep.totalEarnedShannons = (BigInt(rep.totalEarnedShannons) + amount).toString();
        rep.updatedAt = ctx.currentNow();
        ctx.db.saveReputation(rep);
      }
    });
  }
}

async function dispatchPayout(
  ctx: ServiceContext, event: TurnupEvent, payout: PayoutRecord, previousStatus: PayoutRecord['status'],
): Promise<PayoutRecord> {
  // B3 + H1: Clear any stale paymentHash and mark inflight BEFORE sendPayout so a throw
  // before onDispatched never re-queries a stale failed hash and double-pays.
  const cleared: PayoutRecord = { ...payout, paymentHash: null, status: 'inflight', error: null };
  ctx.db.savePayout(cleared);
  let dispatchedHash: Hex | null = null;

  let result: Awaited<ReturnType<FiberEngine['sendPayout']>> | null = null;
  let threwError: string | null = null;
  try {
    result = await ctx.fiber.sendPayout({
      targetPubkey: payout.recipientPubkey,
      amountShannons: payout.amountShannons,
      customRecords: { '0x1': 'turnup', '0x2': event.id, '0x3': payout.reason },
      onDispatched: (paymentHash) => {
        dispatchedHash = paymentHash;
        ctx.db.savePayout({ ...cleared, paymentHash, status: 'inflight', error: null });
      },
    });
  } catch (err) {
    threwError = safeErrorMessage(err);
  }
  ctx.persistEngines();

  const nextStatus: PayoutRecord['status'] = threwError
    ? 'inflight'
    : result!.status === 'Success' ? 'success' : result!.status === 'Failed' ? 'failed' : 'inflight';
  const success = nextStatus === 'success';
  const updated: PayoutRecord = {
    ...cleared, paymentHash: (result?.paymentHash ?? dispatchedHash) as Hex | null, status: nextStatus,
    feeShannons: result?.feeShannons ?? '0', latencyMs: result?.latencyMs ?? null,
    error: success ? null : (threwError ?? result?.failedError ?? 'Fiber payout did not confirm'),
  };
  ctx.db.savePayout(updated);

  if (success) {
    ctx.emitTelemetry('payout_sent', `Paid ${updated.recipientName} ${updated.amountShannons} Shannons (${updated.reason})`, event.id, {
      ...payoutRef(updated), feeShannons: updated.feeShannons, latencyMs: updated.latencyMs,
    });
    await applyPayoutSuccessAccounting(ctx, event, updated, previousStatus);
  } else {
    ctx.emitTelemetry('payout_failed', `Failed to pay ${updated.recipientName} ${updated.amountShannons} Shannons (${updated.reason})`, event.id, {
      ...payoutRef(updated), error: updated.error,
    });
  }
  return updated;
}

export async function closeAndSettleEvent(ctx: ServiceContext, eventId: string): Promise<EventDetails> {
  return ctx.withEventLock(eventId, async () => {
    const event = ctx.requireEvent(eventId);
    if (event.status === 'settled') throw new TurnupError(409, 'EVENT_ALREADY_SETTLED', 'Event is already settled');
    if (event.status === 'cancelled') throw new TurnupError(409, 'EVENT_CANCELLED', 'Cancelled event cannot be settled');
    if (event.status === 'settling') throw new TurnupError(409, 'EVENT_SETTLING', 'Event is already settling');
    if (ctx.currentNow() < event.checkinCutoffAt) throw new TurnupError(400, 'SETTLEMENT_TOO_EARLY', 'Event cannot be settled before checkinCutoffAt');
    event.status = 'settling' as EventStatus;
    event.settlementPhase = 'settling_holds';
    ctx.db.saveEvent(event);
    return executeSettlementLocked(ctx, eventId);
  });
}

export async function resumeSettlement(ctx: ServiceContext, eventId: string): Promise<EventDetails> {
  return ctx.withEventLock(eventId, async () => {
    const event = ctx.requireEvent(eventId);
    if (event.status === 'cancelled') throw new TurnupError(409, 'EVENT_CANCELLED', 'Cancelled event cannot be settled');
    if (event.status === 'settled') return getEventDetails(ctx, eventId, { isHost: true });
    if (event.status !== 'settling') throw new TurnupError(409, 'EVENT_NOT_SETTLING', 'Event is not currently settling');
    if (ctx.currentNow() < event.checkinCutoffAt) throw new TurnupError(400, 'SETTLEMENT_TOO_EARLY', 'Event cannot be settled before checkinCutoffAt');
    return executeSettlementLocked(ctx, eventId);
  });
}

async function settleHeldRsvp(ctx: ServiceContext, event: TurnupEvent, rsvp: RsvpRecord, now: number): Promise<string | null> {
  if (!rsvp.paymentHash || !rsvp.paymentPreimage) {
    const msg = `Held RSVP ${rsvp.id} missing invoice data`;
    ctx.emitTelemetry('settle_error', msg, event.id, { rsvpId: rsvp.id, error: msg });
    return msg;
  }
  let invoiceStatus: FiberInvoiceStatus;
  try { invoiceStatus = await ctx.fiber.getInvoiceStatus(rsvp.paymentHash); } catch (err) {
    const msg = `Failed to query hold status for ${rsvp.id}: ${safeErrorMessage(err)}`;
    ctx.emitTelemetry('settle_error', msg, event.id, { ...rsvpRef(rsvp), error: safeErrorMessage(err) });
    return msg;
  }
  ctx.persistEngines();

  if (invoiceStatus === 'Paid' || invoiceStatus === 'Received') {
    let settledStatus: FiberInvoiceStatus = 'Paid';
    let latencyMs = 0;
    const alreadySettled = invoiceStatus === 'Paid';
    if (!alreadySettled) {
      try {
        const settled = await ctx.fiber.settleHoldInvoice({ paymentHash: rsvp.paymentHash, paymentPreimage: rsvp.paymentPreimage });
        settledStatus = settled.status;
        latencyMs = settled.latencyMs;
        ctx.persistEngines();
      } catch (err) {
        let after: FiberInvoiceStatus | null = null;
        try { after = await ctx.fiber.getInvoiceStatus(rsvp.paymentHash); } catch { after = null; }
        if (after !== 'Paid') {
          const msg = `Hold settlement failed for ${rsvp.id}: ${safeErrorMessage(err)}`;
          ctx.emitTelemetry('settle_error', msg, event.id, { ...rsvpRef(rsvp), error: safeErrorMessage(err) });
          return msg;
        }
      }
    }
    if (ctx.db.updateRsvpStatusIf(rsvp.id, 'held', { status: 'no_show_settled', invoiceStatus: settledStatus, settledAt: now, updatedAt: now })) {
      ctx.emitTelemetry(
        'noshow_hold_settled',
        alreadySettled ? `No-show stake already settled for ${rsvp.attendeeName}` : `No-show stake settled for ${rsvp.attendeeName}`,
        event.id,
        { ...rsvpRef(rsvp), amountShannons: rsvp.requiredStakeShannons, latencyMs, ...(alreadySettled ? { alreadySettled: true } : {}) },
      );
    }
    return null;
  }
  if (invoiceStatus === 'Cancelled' || invoiceStatus === 'Expired') {
    if (ctx.db.updateRsvpStatusIf(rsvp.id, 'held', { status: 'expired', invoiceStatus, settledAt: now, updatedAt: now, holdDeadlineAt: null })) {
      ctx.emitTelemetry('hold_expired', `Held invoice was ${invoiceStatus}; ${rsvp.attendeeName} not counted as forfeited`, event.id, { ...rsvpRef(rsvp), invoiceStatus });
    }
    return null;
  }
  try {
    const cancelled = await ctx.fiber.cancelHoldInvoice(rsvp.paymentHash);
    ctx.persistEngines();
    ctx.db.updateRsvpStatusIf(rsvp.id, 'held', { status: 'expired', invoiceStatus: cancelled.status, settledAt: now, updatedAt: now, holdDeadlineAt: null });
    return null;
  } catch (err) {
    const msg = `Failed to cancel open hold for ${rsvp.id}: ${safeErrorMessage(err)}`;
    ctx.emitTelemetry('settle_error', msg, event.id, { ...rsvpRef(rsvp), error: safeErrorMessage(err) });
    return msg;
  }
}

async function settleHoldsPhase(ctx: ServiceContext, event: TurnupEvent, now: number): Promise<void> {
  let holdPhaseError: string | null = null;
  for (const rsvp of ctx.db.listRsvpsByEvent(event.id)) {
    if (rsvp.status === 'vip_confirmed') {
      if (ctx.db.updateRsvpStatusIf(rsvp.id, 'vip_confirmed', { status: 'no_show_settled', settledAt: now, updatedAt: now, holdDeadlineAt: null })) {
        ctx.emitTelemetry('noshow_hold_settled', `VIP attendee ${rsvp.attendeeName} recorded as no-show (0 stake, reputation penalized)`, event.id, {
          ...rsvpRef(rsvp), amountShannons: '0', latencyMs: 0, vipNoShow: true,
        });
      }
    } else if (rsvp.status === 'held') {
      const err = await settleHeldRsvp(ctx, event, rsvp, now);
      if (err) holdPhaseError = err;
    } else if (rsvp.status === 'pending_hold') {
      let invoiceStatus = rsvp.invoiceStatus;
      if (rsvp.paymentHash) {
        try { invoiceStatus = (await ctx.fiber.cancelHoldInvoice(rsvp.paymentHash)).status; ctx.persistEngines(); } catch { /* ignore */ }
      }
      ctx.db.updateRsvpStatusIf(rsvp.id, 'pending_hold', { status: 'expired', invoiceStatus, holdDeadlineAt: null, waitlistPosition: null, updatedAt: now });
    } else if (rsvp.status === 'waitlisted') {
      ctx.db.updateRsvpStatusIf(rsvp.id, 'waitlisted', { status: 'expired', waitlistPosition: null, updatedAt: now });
    }
  }
  if (holdPhaseError) {
    event.settlementPhase = 'settling_holds';
    ctx.db.saveEvent(event);
    throw new TurnupError(502, 'SETTLEMENT_HOLD_ERROR', holdPhaseError);
  }
  event.settlementPhase = 'paying_out';
  ctx.db.saveEvent(event);
}

async function executeSettlementLocked(ctx: ServiceContext, eventId: string): Promise<EventDetails> {
  const event = ctx.requireEvent(eventId);
  if (event.settlementPhase === 'idle') { event.settlementPhase = 'settling_holds'; ctx.db.saveEvent(event); }
  const now = ctx.currentNow();

  if (event.settlementPhase === 'settling_holds') await settleHoldsPhase(ctx, event, now);

  if (event.settlementPhase === 'paying_out') {
    if (event.splitMode === 'sponsor_boosted' && event.sponsorPaymentHash && BigInt(event.sponsorFundedShannons) < BigInt(event.sponsorPoolShannons)) {
      try {
        if ((await ctx.fiber.getInvoiceStatus(event.sponsorPaymentHash)) === 'Paid') {
          event.sponsorFundedShannons = event.sponsorPoolShannons;
          ctx.db.saveEvent(event);
          ctx.emitTelemetry('sponsor_pool_funded', `Sponsor pool funded with ${event.sponsorPoolShannons} Shannons`, event.id, {
            sponsorPoolShannons: event.sponsorPoolShannons, sponsorFundedShannons: event.sponsorFundedShannons, paymentHash: event.sponsorPaymentHash,
          });
        }
      } catch { /* Transient status query error leaves unfunded balance at 0. */ }
    }

    const rsvps = ctx.db.listRsvpsByEvent(event.id);
    const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
    const forfeitedPool = rsvps.filter((r) => r.status === 'no_show_settled').reduce((s, r) => s + BigInt(r.requiredStakeShannons), 0n);
    const { planned } = planPayouts(ctx, event, checkedIn, forfeitedPool);
    const existingKeys = new Set(ctx.db.listPayoutsByEvent(event.id).map((p) => `${p.recipientPubkey.toLowerCase()}|${p.reason}`));
    ctx.db.transaction(() => {
      for (const item of planned) {
        const key = `${item.recipientPubkey.toLowerCase()}|${item.reason}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        ctx.db.savePayout({
          id: `pay_${randomUUID()}`, eventId: event.id, recipientId: item.recipientId, recipientName: item.recipientName,
          recipientPubkey: item.recipientPubkey, reason: item.reason, amountShannons: item.amount.toString(),
          paymentHash: null, status: 'pending', feeShannons: '0', latencyMs: null, error: null, createdAt: now,
        });
      }
    });
    for (const payout of ctx.db.listPayoutsByEvent(event.id).filter((p) => p.status === 'pending')) {
      if (payout.reason === 'protocol_fee') retainProtocolFee(ctx, event, payout);
      else await dispatchPayout(ctx, event, payout, payout.status);
    }
    event.settlementPhase = 'anchoring_reputation';
    ctx.db.saveEvent(event);
  }

  if (event.settlementPhase === 'anchoring_reputation') {
    for (const rsvp of ctx.db.listRsvpsByEvent(event.id)) {
      if ((rsvp.status !== 'checked_in' && rsvp.status !== 'no_show_settled') || rsvp.reputationApplied) continue;
      await ctx.withPubkeyLock(rsvp.attendeePubkey, async () => {
        const latest = ctx.db.getRsvp(rsvp.id);
        if (!latest || latest.reputationApplied) return;
        const outcome = latest.status === 'checked_in' ? 'attended' : 'no_show';
        const existingLocal = ctx.db.getReputation(latest.attendeePubkey);
        const onChain =
          !existingLocal?.ckbReputationTxHash && ctx.ckb.readReputation
            ? await ctx.ckb.readReputation(latest.attendeePubkey)
            : null;
        const rep = ctx.db.transaction(() => {
          const saved = ctx.upsertReputation(latest, now, (rec) => {
            if (onChain) {
              rec.attendedCount = Math.max(rec.attendedCount, onChain.attendedCount);
              rec.noShowCount = Math.max(rec.noShowCount, onChain.noShowCount);
              rec.ckbReputationTxHash = rec.ckbReputationTxHash ?? onChain.txHash;
            }
            if (outcome === 'attended') {
              rec.attendedCount += 1;
              rec.totalEarnedShannons = (BigInt(rec.totalEarnedShannons) + BigInt(latest.payoutReceivedShannons)).toString();
            } else {
              rec.noShowCount += 1;
              rec.totalForfeitedShannons = (BigInt(rec.totalForfeitedShannons) + BigInt(latest.requiredStakeShannons)).toString();
            }
          });
          ctx.db.updateRsvpStatusIf(latest.id, latest.status, { reputationApplied: true, updatedAt: now });
          return saved;
        });
        try {
          const receipt = await ctx.ckb.updateReputation({
            attendeePubkey: latest.attendeePubkey, attendedCount: rep.attendedCount, noShowCount: rep.noShowCount,
            reliabilityScore: rep.reliabilityScore, lastEventId: event.id, previousTxHash: rep.ckbReputationTxHash,
          });
          ctx.persistEngines();
          ctx.db.updateReputationTxHash(latest.attendeePubkey, receipt.txHash, ctx.currentNow());
          ctx.emitTelemetry('ckb_reputation_updated', `Reputation cell updated for ${latest.attendeeName} (${rep.tier}, ${rep.reliabilityScore}%)`, event.id, {
            attendeeId: latest.attendeeId, attendeePubkey: latest.attendeePubkey, txHash: receipt.txHash, explorerUrl: receipt.explorerUrl,
            tier: rep.tier, stakeMultiplier: rep.stakeMultiplier, reliabilityScore: rep.reliabilityScore,
            attendedCount: rep.attendedCount, noShowCount: rep.noShowCount, outcome,
          });
        } catch (err) {
          ctx.emitTelemetry('settle_error', `CKB reputation update failed for ${latest.attendeeName}`, event.id, {
            rsvpId: latest.id, attendeePubkey: latest.attendeePubkey, error: safeErrorMessage(err), outcome,
          });
        }
      });
    }
    event.settlementPhase = 'anchoring_proof';
    ctx.db.saveEvent(event);
  }

  if (event.settlementPhase === 'anchoring_proof') {
    if (event.anchorStatus === 'anchor_pending' || !event.ckbCreateTxHash) {
      await ctx.anchorEventOnCkb(event, { throwOnError: true, failKind: 'settle_error', failSummary: `Failed to anchor event "${event.title}" on CKB before finalize` });
    }
    const rsvps = ctx.db.listRsvpsByEvent(event.id);
    const checkedIn = rsvps.filter((r) => r.status === 'checked_in');
    const noShows = rsvps.filter((r) => r.status === 'no_show_settled');
    const forfeitedPool = noShows.reduce((sum, r) => sum + BigInt(r.requiredStakeShannons), 0n);
    const attendanceMerkleRoot = computeAttendanceMerkleRoot(
      rsvps.map((r) => ({ rsvpId: r.id, attendeeId: r.attendeeId, attendeePubkey: r.attendeePubkey, status: r.status, paymentHash: r.paymentHash })),
    );
    const payouts = ctx.db.listPayoutsByEvent(event.id);
    const totalDistributed = payouts.filter((p) => p.status === 'success' && p.reason !== 'protocol_fee').reduce((s, p) => s + BigInt(p.amountShannons), 0n);
    const protocolFee = payouts.filter((p) => p.status === 'success' && p.reason === 'protocol_fee').reduce((s, p) => s + BigInt(p.amountShannons), 0n);

    let finalizeReceipt;
    try {
      finalizeReceipt = await ctx.ckb.finalizeEventProof({
        eventId: event.id, previousTxHash: event.ckbCreateTxHash, attendanceMerkleRoot,
        checkedInCount: checkedIn.length, noShowCount: noShows.length, totalDistributedShannons: totalDistributed.toString(),
      });
    } catch (err) {
      const msg = `Failed to finalize event proof on CKB: ${safeErrorMessage(err)}`;
      ctx.emitTelemetry('settle_error', msg, event.id, { error: safeErrorMessage(err) });
      throw new TurnupError(502, 'SETTLEMENT_FINALIZE_FAILED', msg);
    }
    ctx.persistEngines();
    Object.assign(event, {
      status: 'settled' as EventStatus, settlementPhase: 'settled', settledAt: ctx.currentNow(),
      ckbSettleTxHash: finalizeReceipt.txHash, attendanceMerkleRoot,
      totalForfeitedShannons: forfeitedPool.toString(), totalDistributedShannons: totalDistributed.toString(), protocolFeeShannons: protocolFee.toString(),
    });
    ctx.db.saveEvent(event);

    ctx.emitTelemetry('ckb_proof_committed', `Final attendance proof committed on CKB (${finalizeReceipt.mode})`, event.id, {
      txHash: finalizeReceipt.txHash, explorerUrl: finalizeReceipt.explorerUrl, attendanceMerkleRoot,
      checkedInCount: checkedIn.length, noShowCount: noShows.length, totalDistributedShannons: totalDistributed.toString(),
    });
    ctx.emitTelemetry('event_settled', `Event "${event.title}" settled: ${totalDistributed} Shannons distributed`, event.id, {
      totalForfeitedShannons: event.totalForfeitedShannons, totalDistributedShannons: event.totalDistributedShannons,
      protocolFeeShannons: event.protocolFeeShannons, checkedInCount: checkedIn.length, noShowCount: noShows.length,
      ckbSettleTxHash: event.ckbSettleTxHash, attendanceMerkleRoot,
    });
  }

  return getEventDetails(ctx, eventId, { isHost: true });
}

export async function retryPayout(
  ctx: ServiceContext, payoutId: string, options: { confirmResend?: boolean } = {},
): Promise<PayoutRecord> {
  const initial = ctx.db.getPayout(payoutId);
  if (!initial) throw new TurnupError(404, 'PAYOUT_NOT_FOUND', `Payout not found: ${payoutId}`);
  return ctx.withEventLock(initial.eventId, async () => {
    const payout = ctx.db.getPayout(payoutId);
    if (!payout) throw new TurnupError(404, 'PAYOUT_NOT_FOUND', `Payout not found: ${payoutId}`);
    if (payout.status === 'success') return payout;
    const event = ctx.requireEvent(payout.eventId);
    if (payout.reason === 'protocol_fee') return retainProtocolFee(ctx, event, payout);

    if (payout.paymentHash && typeof ctx.fiber.getPaymentStatus === 'function') {
      let existing = null;
      try { existing = await ctx.fiber.getPaymentStatus(payout.paymentHash); } catch { existing = null; }
      ctx.persistEngines();
      if (existing?.status === 'Success') {
        const previousStatus = payout.status;
        const updated: PayoutRecord = {
          ...payout, status: 'success',
          feeShannons: existing.feeShannons ?? payout.feeShannons,
          latencyMs: existing.latencyMs ?? payout.latencyMs, error: null,
        };
        ctx.db.savePayout(updated);
        ctx.emitTelemetry('payout_sent', `Confirmed existing payout to ${updated.recipientName} (${updated.amountShannons} Shannons)`, event.id, {
          ...payoutRef(updated), alreadyDelivered: true,
        });
        await applyPayoutSuccessAccounting(ctx, event, updated, previousStatus);
        return updated;
      }
      if (existing && (existing.status === 'Inflight' || existing.status === 'Created')) {
        throw new TurnupError(409, 'PAYOUT_STILL_INFLIGHT', `Payout ${payout.id} (${payout.paymentHash}) is still ${existing.status}; refusing duplicate send`);
      }
      if (!existing && payout.status === 'inflight' && !options.confirmResend) {
        throw new TurnupError(409, 'PAYOUT_OUTCOME_UNKNOWN', `Payout ${payout.id} outcome is unknown; verify node status before setting confirmResend=true`);
      }
    } else if (payout.status === 'inflight' && !options.confirmResend) {
      throw new TurnupError(409, 'PAYOUT_OUTCOME_UNKNOWN', `Payout ${payout.id} previously interrupted in flight with no hash; verify node status before setting confirmResend=true`);
    }
    return dispatchPayout(ctx, event, payout, payout.status);
  });
}
