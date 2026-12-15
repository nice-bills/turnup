import { describe, expect, it } from 'vitest';
import {
  computeTier,
  formatCkb,
  isCompressedPubkey,
  parseCkbToShannons,
  randomCompressedPubkey,
  shannonRatio,
  shortHash,
} from '../src/lib/format';

describe('formatCkb', () => {
  it('formats whole and fractional Shannons exactly', () => {
    expect(formatCkb('500000000')).toBe('5');
    expect(formatCkb(250_000_000n)).toBe('2.5');
    expect(formatCkb('123456789012345678')).toBe('1,234,567,890.12');
  });
  it('truncates rather than rounds', () => {
    expect(formatCkb('199999999')).toBe('1.99');
    expect(formatCkb('1')).toBe('0');
    expect(formatCkb('1', 8)).toBe('0.00000001');
  });
  it('treats junk as zero', () => {
    expect(formatCkb('nope')).toBe('0');
    expect(formatCkb(null)).toBe('0');
  });
});

describe('parseCkbToShannons', () => {
  it('parses user input to Shannons', () => {
    expect(parseCkbToShannons('5')).toBe(500_000_000n);
    expect(parseCkbToShannons(' 2.5 ')).toBe(250_000_000n);
    expect(parseCkbToShannons('1,000')).toBe(100_000_000_000n);
    expect(parseCkbToShannons('0.00000001')).toBe(1n);
  });
  it('rejects invalid input', () => {
    expect(parseCkbToShannons('abc')).toBeNull();
    expect(parseCkbToShannons('1.123456789')).toBeNull();
    expect(parseCkbToShannons('-1')).toBeNull();
  });
});

describe('helpers', () => {
  it('clamps ratios', () => {
    expect(shannonRatio('50', '100')).toBe(0.5);
    expect(shannonRatio('500', '100')).toBe(1);
    expect(shannonRatio('5', '0')).toBe(0);
  });
  it('shortens hashes', () => {
    expect(shortHash('0x' + 'a'.repeat(64), 6, 4)).toBe('0xaaaa…aaaa');
    expect(shortHash('0x12')).toBe('0x12');
  });
  it('generates valid compressed pubkeys', () => {
    for (let i = 0; i < 5; i++) expect(isCompressedPubkey(randomCompressedPubkey())).toBe(true);
    expect(isCompressedPubkey('0x04' + 'a'.repeat(64))).toBe(false);
  });
});

describe('computeTier mirrors the server rule', () => {
  it('starts standard', () => expect(computeTier(0, 0)).toEqual({ reliabilityScore: 100, tier: 'standard', stakeMultiplier: 1 }));
  it('promotes to VIP at 5 attended and 90+', () => expect(computeTier(5, 0).tier).toBe('vip'));
  it('stays standard below 5 attended', () => expect(computeTier(4, 0).tier).toBe('standard'));
  it('marks flakers at 2x', () => expect(computeTier(0, 2)).toMatchObject({ tier: 'flaker', stakeMultiplier: 2 }));
});
