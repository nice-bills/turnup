// Pure scene builders: server data in, membrane cell targets out.

import type { EventDetails, GuestRecord, PayoutRecord } from '../lib/api';
import { firstName, formatCkb, toBigInt } from '../lib/format';
import type { CellTarget, SceneBounds } from './renderer';
import { MAX_SEAT_CELLS, clusterRadius, seatLayout, weightedLayout } from './layout';

export const SEAT_STATUSES = new Set(['pending_hold', 'held', 'vip_confirmed', 'checked_in', 'no_show_settled']);

export function isSeat(g: Pick<GuestRecord, 'status'>): boolean {
  return SEAT_STATUSES.has(g.status);
}

export function seatKey(i: number): string {
  return `s${i}`;
}

/**
 * Stable slot assignment: a guest keeps their cell across refreshes, a freed
 * cell is reused by the next guest (a promoted waitlister lands where the
 * cancelled guest was).
 */
export function assignSlots(prev: Map<string, number>, guests: GuestRecord[], cells: number): Map<string, number> {
  // Stable sort: server order (creation order) wins when createdAt is not exposed.
  const seats = guests.filter(isSeat).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const next = new Map<string, number>();
  const used = new Set<number>();
  for (const g of seats) {
    const s = prev.get(g.id);
    if (s !== undefined && s < cells && !used.has(s)) {
      next.set(g.id, s);
      used.add(s);
    }
  }
  let cursor = 0;
  for (const g of seats) {
    if (next.has(g.id)) continue;
    while (used.has(cursor)) cursor++;
    if (cursor >= cells) break;
    next.set(g.id, cursor);
    used.add(cursor);
  }
  return next;
}

/** Liquid level for a held amount, proportional to the event's base stake (2x fills higher). */
export function liquidFor(heldShannons: string | bigint, stakeShannons: string | bigint): number {
  const held = toBigInt(heldShannons);
  const stake = toBigInt(stakeShannons);
  if (held <= 0n || stake <= 0n) return 0;
  const ratio = Number((held * 1000n) / (stake * 2n)) / 1000;
  return 0.18 + 0.26 * Math.min(1, ratio);
}

export interface EventScene {
  targets: CellTarget[];
  bounds: SceneBounds;
  keyToGuest: Map<string, string>;
  guestToKey: Map<string, string>;
  /** Cell that fills while the active persona presses and holds. */
  holdKey: string | null;
  /** Liquid level the hold cell reaches at 100%. */
  holdLevel: number;
  personaKey: string | null;
  shownSeats: number;
}

export interface EventSceneInput {
  details: EventDetails;
  slots: Map<string, number>;
  personaPubkey: string | null;
  personaName: string | null;
  selectedGuestId: string | null;
  canRsvp: boolean;
  /** Persona's stake multiplier (from reputation) for their prospective seat. */
  personaMultiplier: number;
}

const ORBIT_SPEED = 0.045;

export function buildEventScene(input: EventSceneInput): EventScene {
  const { details, slots, personaPubkey, selectedGuestId } = input;
  const ev = details.event;
  const cells = Math.min(MAX_SEAT_CELLS, Math.max(1, ev.capacity));
  const layout = seatLayout(cells, `seats:${cells}`);
  const R = clusterRadius(layout);
  const orbitR = R + 0.44;
  const pk = personaPubkey?.toLowerCase() ?? null;
  const settled = ev.status === 'settled';

  const targets: CellTarget[] = [];
  const keyToGuest = new Map<string, string>();
  const guestToKey = new Map<string, string>();
  const bySlot = new Map<number, GuestRecord>();
  for (const g of details.rsvps) {
    const s = slots.get(g.id);
    if (s !== undefined && isSeat(g)) bySlot.set(s, g);
  }

  let personaKey: string | null = null;
  const personaGuest = pk
    ? details.rsvps.find((g) => g.attendeePubkey.toLowerCase() === pk && (isSeat(g) || g.status === 'waitlisted'))
    : undefined;

  let firstFree: number | null = null;
  for (let i = 0; i < cells; i++) {
    const slot = layout[i]!;
    const key = seatKey(i);
    const g = bySlot.get(i);
    if (!g) {
      if (firstFree === null) firstFree = i;
      const mine = input.canRsvp && !personaGuest && firstFree === i;
      targets.push({
        key,
        x: slot.x,
        y: slot.y,
        r: slot.r,
        a: settled ? 0.55 : 1,
        lum: 0,
        lv: 0,
        dashed: !settled,
        l1: mine ? 'Your seat' : 'Open seat',
        l1s: mine ? 'Yours' : 'Open',
        l2: settled ? 'Stayed open' : mine ? 'Hold to lock' : `${formatCkb(ev.stakeShannons)} CKB hold`,
        faint: !mine,
      });
      continue;
    }
    keyToGuest.set(key, g.id);
    guestToKey.set(g.id, key);
    const isMe = pk !== null && g.attendeePubkey.toLowerCase() === pk;
    if (isMe) personaKey = key;
    const name = isMe ? `${g.attendeeName} (you)` : g.attendeeName;
    const short = isMe ? 'You' : firstName(g.attendeeName);
    const t: CellTarget = {
      key,
      x: slot.x,
      y: slot.y,
      r: slot.r,
      a: 1,
      lum: 0,
      lv: 0,
      l1: name,
      l1s: short,
      l2: '',
      sel: selectedGuestId === g.id,
    };
    const payout = toBigInt(g.payoutReceivedShannons);
    switch (g.status) {
      case 'checked_in':
        t.lum = 1;
        t.l2 = payout > 0n ? `+${formatCkb(payout)} CKB` : 'Here';
        break;
      case 'held':
        t.lv = liquidFor(g.requiredStakeShannons, ev.stakeShannons);
        t.l2 = `${formatCkb(g.requiredStakeShannons)} CKB held`;
        break;
      case 'pending_hold':
        t.lv = 0.05;
        t.dashed = true;
        t.l2 = 'Paying hold';
        break;
      case 'vip_confirmed':
        t.ring = true;
        t.l2 = 'No hold needed';
        break;
      case 'no_show_settled':
        t.faint = true;
        t.l2 = `Gave ${formatCkb(g.requiredStakeShannons)} CKB`;
        break;
      default:
        break;
    }
    targets.push(t);
  }

  // Orbit: waitlist (lower left, trailing), venue + sponsor (upper right).
  const waiting = details.rsvps
    .filter((g) => g.status === 'waitlisted')
    .sort((a, b) => (a.waitlistPosition ?? 0) - (b.waitlistPosition ?? 0));
  const orbitCellR = Math.min(0.22, layout[0]?.r ?? 0.22);
  waiting.slice(0, 8).forEach((g, i) => {
    const key = `w:${g.id}`;
    const isMe = pk !== null && g.attendeePubkey.toLowerCase() === pk;
    if (isMe) personaKey = key;
    keyToGuest.set(key, g.id);
    guestToKey.set(g.id, key);
    targets.push({
      key,
      x: 0,
      y: 0,
      r: orbitCellR,
      a: settled ? 0 : 1,
      lum: 0,
      lv: 0,
      faint: true,
      l1: isMe ? `${g.attendeeName} (you)` : g.attendeeName,
      l1s: isMe ? 'You' : firstName(g.attendeeName),
      l2: `Waitlist ${g.waitlistPosition ?? i + 1}`,
      sel: selectedGuestId === g.id,
      orbit: { radius: orbitR, angle: (3 * Math.PI) / 4 + i * 0.62, speed: ORBIT_SPEED },
    });
  });

  let holdKey: string | null = null;
  let holdLevel = 0;
  const personaStake = toBigInt(ev.stakeShannons) * BigInt(Math.max(0, input.personaMultiplier));
  if (input.canRsvp && !personaGuest) {
    if (firstFree !== null) {
      holdKey = seatKey(firstFree);
      holdLevel = personaStake > 0n ? liquidFor(personaStake, ev.stakeShannons) : 0.3;
    } else {
      holdKey = 'w:pending';
      holdLevel = 0.3;
      targets.push({
        key: holdKey,
        x: 0,
        y: 0,
        r: orbitCellR,
        a: 1,
        lum: 0,
        lv: 0,
        dashed: true,
        l1: 'Join waitlist',
        l1s: 'You',
        l2: 'Hold to join',
        orbit: { radius: orbitR, angle: (3 * Math.PI) / 4 + waiting.length * 0.62, speed: ORBIT_SPEED },
      });
    }
  }

  if (ev.splitMode === 'venue_recovery') {
    const paid = sumPayouts(details.payouts, (p) => p.reason === 'venue_recovery');
    targets.push({
      key: 'venue',
      x: 0,
      y: 0,
      r: orbitCellR,
      a: 1,
      lum: paid > 0n ? 0.35 : 0,
      lv: paid > 0n ? 0.38 : 0,
      ring: paid === 0n,
      l1: ev.venue,
      l1s: 'Venue',
      l2: paid > 0n ? `+${formatCkb(paid)} CKB` : 'Venue',
      orbit: { radius: orbitR, angle: -Math.PI / 4, speed: ORBIT_SPEED },
    });
  }
  if (ev.splitMode === 'sponsor_boosted') {
    const funded = toBigInt(ev.sponsorFundedShannons);
    const requested = toBigInt(ev.sponsorPoolShannons);
    targets.push({
      key: 'sponsor',
      x: 0,
      y: 0,
      r: orbitCellR,
      a: 1,
      lum: 0,
      lv: settled ? 0 : funded > 0n ? 0.4 : 0,
      dashed: funded === 0n && !settled,
      l1: 'Sponsor pool',
      l1s: 'Sponsor',
      l2: settled ? 'Paid out' : funded > 0n ? `${formatCkb(funded)} CKB` : `${formatCkb(requested)} CKB pending`,
      orbit: { radius: orbitR, angle: -Math.PI / 4 - 0.66, speed: ORBIT_SPEED },
    });
  }

  const hasOrbit = targets.some((t) => t.orbit);
  return {
    targets,
    bounds: { extent: hasOrbit ? orbitR + orbitCellR + 0.06 : 0 },
    keyToGuest,
    guestToKey,
    holdKey,
    holdLevel,
    personaKey,
    shownSeats: cells,
  };
}

function sumPayouts(payouts: PayoutRecord[], pred: (p: PayoutRecord) => boolean): bigint {
  return payouts.filter((p) => pred(p) && p.status === 'success').reduce((s, p) => s + toBigInt(p.amountShannons), 0n);
}

/** Droplet routes for a settlement: from forfeiting cells (and sponsor) to paid cells. */
export function settlementRoutes(
  details: EventDetails,
  guestToKey: Map<string, string>,
): { from: string[]; to: Array<{ key: string; text: string }> } {
  const from: string[] = [];
  for (const g of details.rsvps) {
    if (g.status === 'no_show_settled') {
      const k = guestToKey.get(g.id);
      if (k) from.push(k);
    }
  }
  if (details.event.splitMode === 'sponsor_boosted' && toBigInt(details.event.sponsorFundedShannons) > 0n) from.push('sponsor');
  const to: Array<{ key: string; text: string }> = [];
  const byAttendee = new Map(details.rsvps.map((g) => [g.attendeeId, g] as const));
  const byPubkey = new Map(details.rsvps.map((g) => [g.attendeePubkey.toLowerCase(), g] as const));
  for (const p of details.payouts) {
    if (p.reason === 'protocol_fee') continue;
    let key: string | undefined;
    if (p.reason === 'venue_recovery') key = 'venue';
    else {
      const g = byPubkey.get(p.recipientPubkey.toLowerCase()) ?? byAttendee.get(p.recipientId);
      key = g ? guestToKey.get(g.id) : undefined;
    }
    if (key) to.push({ key, text: `+${formatCkb(p.amountShannons)}` });
  }
  return { from, to };
}

export interface PassportCell {
  label: string;
  came: number;
  total: number;
  current?: boolean;
  events: Array<{ title: string; outcome: 'came' | 'missed' | 'held' | 'upcoming' | 'released' }>;
}

export function buildPassportScene(groups: PassportCell[], selected: number | null): { targets: CellTarget[]; bounds: SceneBounds } {
  const weights = groups.map((g) => (g.total ? Math.min(1, g.total / 3) : 0.2));
  const layout = weightedLayout(weights, `passport:${groups.length}`);
  const targets: CellTarget[] = groups.map((g, i) => {
    const s = layout[i]!;
    const full = g.total > 0 && g.came === g.total;
    const pending = g.events.some((e) => e.outcome === 'held' || e.outcome === 'upcoming');
    let lv = g.total ? (g.came / g.total) * 0.7 : 0;
    if (full) lv = 0;
    let l2 = `${g.came} of ${g.total}`;
    if (g.total === 0 && pending) {
      l2 = 'On hold';
      lv = 0.28;
    } else if (g.total === 0) {
      l2 = 'Not yet';
    }
    return {
      key: `m${i}`,
      x: s.x,
      y: s.y,
      r: s.r,
      a: 1,
      lum: full ? 1 : 0,
      lv,
      dashed: g.total === 0 && !pending,
      l1: g.label,
      l1s: g.label,
      l2,
      sel: selected === i,
    };
  });
  return { targets, bounds: {} };
}

export function buildDoorScene(state: 'none' | 'held' | 'in'): { targets: CellTarget[]; bounds: SceneBounds } {
  return {
    targets: [
      {
        key: 'pass',
        x: 0,
        y: 0,
        r: 0.5,
        a: 1,
        lum: state === 'none' ? 0 : 1,
        lv: 0,
        dashed: state === 'none',
        l1: '',
        l1s: '',
        l2: '',
        nolabel: true,
      },
    ],
    bounds: { door: true },
  };
}
