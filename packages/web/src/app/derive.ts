import type { EventDetails, GuestRecord, PublicRsvpRecord, PublicTurnupEvent } from '../lib/api';

export const ACTIVE_STATUSES = new Set(['pending_hold', 'held', 'vip_confirmed', 'checked_in', 'no_show_settled', 'waitlisted']);

/** The active persona's most relevant RSVP in this event (active one first, else the latest). */
export function myGuest(details: EventDetails | null, pubkey: string | null | undefined): GuestRecord | null {
  if (!details || !pubkey) return null;
  const pk = pubkey.toLowerCase();
  const mine = details.rsvps.filter((g) => g.attendeePubkey.toLowerCase() === pk);
  const active = mine.filter((g) => ACTIVE_STATUSES.has(g.status));
  const pick = active[active.length - 1] ?? mine[mine.length - 1] ?? null;
  if (!pick) return null;
  const full: PublicRsvpRecord | null | undefined = details.viewerRsvp;
  return full && full.id === pick.id ? { ...pick, ...full } : pick;
}

export function acceptsRsvps(ev: PublicTurnupEvent): boolean {
  return (ev.status === 'open' || ev.status === 'checkin_open') && ev.phase !== 'cutoff_passed';
}

export function canRsvpNow(details: EventDetails | null, pubkey: string | null | undefined): boolean {
  if (!details || !pubkey) return false;
  if (!acceptsRsvps(details.event)) return false;
  const g = myGuest(details, pubkey);
  return !g || !ACTIVE_STATUSES.has(g.status);
}

export const STATUS_LABEL: Record<string, string> = {
  waitlisted: 'Waitlist',
  pending_hold: 'Paying',
  held: 'On hold',
  vip_confirmed: 'Confirmed',
  checked_in: 'Here',
  cancelled_early: 'Released',
  no_show_settled: 'No-show',
  expired: 'Expired',
};

export const STAMP_LABEL: Record<string, string> = {
  held: 'Held',
  vip_confirmed: 'Confirmed',
  checked_in: 'Checked in',
  no_show_settled: 'Forfeit',
  cancelled_early: 'Released',
  waitlisted: 'Waitlist',
  pending_hold: 'Paying',
  expired: 'Expired',
};

export const SPLIT_LABEL: Record<string, string> = {
  attendee_pool: 'Guests who came',
  venue_recovery: 'Venue',
  sponsor_boosted: 'Sponsor top-up',
};
