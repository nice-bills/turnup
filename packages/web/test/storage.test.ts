import { describe, expect, it } from 'vitest';
import { STORAGE_KEY, emptyState, loadState, pruneToEvents, rsvpKey, saveState, type KV } from '../src/lib/storage';

function memory(): KV & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe('storage', () => {
  it('round-trips state', () => {
    const kv = memory();
    const s = { ...emptyState(), activeEventId: 'e1', events: { e1: { hostToken: 'h', kioskToken: 'k' } } };
    saveState(s, kv);
    expect(loadState(kv)).toEqual(s);
  });
  it('survives corrupt or foreign data', () => {
    const kv = memory();
    kv.setItem(STORAGE_KEY, '{oops');
    expect(loadState(kv)).toEqual(emptyState());
    kv.setItem(STORAGE_KEY, JSON.stringify({ version: 9 }));
    expect(loadState(kv)).toEqual(emptyState());
    kv.setItem(STORAGE_KEY, JSON.stringify({ version: 1, events: [], rsvps: 'x' }));
    expect(loadState(kv).events).toEqual({});
    expect(loadState(kv).rsvps).toEqual({});
  });
  it('tolerates throwing storage', () => {
    const bad: KV = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    };
    expect(loadState(bad)).toEqual(emptyState());
    expect(() => saveState(emptyState(), bad)).not.toThrow();
  });
  it('keys rsvps by lowercase pubkey', () => {
    expect(rsvpKey('e1', '0xABC')).toBe('e1|0xabc');
  });
  it('prunes secrets for unknown events', () => {
    const s = {
      ...emptyState(),
      activeEventId: 'gone',
      events: { keep: { hostToken: 'a' }, gone: { hostToken: 'b' } },
      rsvps: { 'keep|0x1': { rsvpId: 'r1', rsvpSecret: 's1' }, 'gone|0x1': { rsvpId: 'r2', rsvpSecret: 's2' } },
    };
    const p = pruneToEvents(s, ['keep']);
    expect(Object.keys(p.events)).toEqual(['keep']);
    expect(Object.keys(p.rsvps)).toEqual(['keep|0x1']);
    expect(p.activeEventId).toBeNull();
  });
});
