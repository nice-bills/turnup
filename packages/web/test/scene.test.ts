import { describe, expect, it } from 'vitest';
import type { GuestRecord } from '../src/lib/api';
import { assignSlots, isSeat, liquidFor } from '../src/membrane/scene';

function guest(id: string, status: GuestRecord['status'], createdAt?: number): GuestRecord {
  return {
    id,
    attendeeId: id,
    attendeeName: id,
    attendeePubkey: `0x02${'0'.repeat(64)}`,
    status,
    reputationTier: 'standard',
    stakeMultiplier: 1,
    requiredStakeShannons: '500000000',
    waitlistPosition: null,
    checkedInAt: null,
    payoutReceivedShannons: '0',
    paymentHash: null,
    revealedPreimage: null,
    ...(createdAt !== undefined ? { createdAt } : {}),
  } as GuestRecord;
}

describe('assignSlots', () => {
  it('fills seats in creation order and skips waitlist', () => {
    const m = assignSlots(new Map(), [guest('b', 'held', 2), guest('a', 'held', 1), guest('w', 'waitlisted', 0)], 6);
    expect(m.get('a')).toBe(0);
    expect(m.get('b')).toBe(1);
    expect(m.has('w')).toBe(false);
  });
  it('keeps existing guests in their cell when someone leaves', () => {
    const first = assignSlots(new Map(), [guest('a', 'held', 1), guest('b', 'held', 2), guest('c', 'held', 3)], 6);
    const second = assignSlots(first, [guest('a', 'cancelled_early', 1), guest('b', 'held', 2), guest('c', 'held', 3), guest('d', 'held', 4)], 6);
    expect(second.get('b')).toBe(1);
    expect(second.get('c')).toBe(2);
    expect(second.get('d')).toBe(0);
  });
  it('never exceeds the cell count', () => {
    const m = assignSlots(new Map(), [guest('a', 'held', 1), guest('b', 'held', 2), guest('c', 'held', 3)], 2);
    expect(m.size).toBe(2);
  });
  it('keeps server order when createdAt is hidden', () => {
    const m = assignSlots(new Map(), [guest('z', 'held'), guest('y', 'held'), guest('x', 'held')], 6);
    expect([...m.entries()]).toEqual([
      ['z', 0],
      ['y', 1],
      ['x', 2],
    ]);
  });
});

describe('scene helpers', () => {
  it('counts only seat-holding statuses', () => {
    expect(isSeat({ status: 'held' })).toBe(true);
    expect(isSeat({ status: 'waitlisted' })).toBe(false);
  });
  it('fills a 2x hold higher than a 1x hold', () => {
    expect(liquidFor('1000000000', '500000000')).toBeGreaterThan(liquidFor('500000000', '500000000'));
    expect(liquidFor('0', '500000000')).toBe(0);
  });
});
