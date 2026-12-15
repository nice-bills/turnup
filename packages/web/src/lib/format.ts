// Pure formatting helpers. Amounts stay in BigInt Shannons until the last
// moment so payouts never pick up floating-point drift.

export const SHANNONS_PER_CKB = 100_000_000n;

export function toBigInt(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  if (!value) return 0n;
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

/**
 * Format Shannons as a CKB amount string without the unit.
 * Trailing zeros are trimmed; at most `maxDecimals` fractional digits are shown
 * (truncated, never rounded up, so we never display more than was paid).
 */
export function formatCkb(shannons: string | number | bigint | null | undefined, maxDecimals = 2): string {
  const v = toBigInt(shannons);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / SHANNONS_PER_CKB;
  const frac = abs % SHANNONS_PER_CKB;
  let fracStr = frac.toString().padStart(8, '0').slice(0, Math.max(0, Math.min(8, maxDecimals)));
  fracStr = fracStr.replace(/0+$/, '');
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${wholeStr}${fracStr ? `.${fracStr}` : ''}`;
}

export function ckbLabel(shannons: string | number | bigint | null | undefined, maxDecimals = 2): string {
  return `${formatCkb(shannons, maxDecimals)} CKB`;
}

/** Parse a user-entered CKB amount ("5", "2.5", "0.00000001") into Shannons. Returns null when invalid. */
export function parseCkbToShannons(input: string): bigint | null {
  const s = input.trim().replace(/,/g, '');
  if (!/^\d+(\.\d{0,8})?$/.test(s)) return null;
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * SHANNONS_PER_CKB + BigInt(f.padEnd(8, '0') || '0');
}

/** Ratio of two Shannon amounts as a float in [0, 1] (for visual fill only). */
export function shannonRatio(part: string | bigint, whole: string | bigint): number {
  const p = toBigInt(part);
  const w = toBigInt(whole);
  if (w <= 0n) return 0;
  const scaled = Number((p * 10_000n) / w) / 10_000;
  return Math.max(0, Math.min(1, scaled));
}

export function shortHash(hash: string | null | undefined, head = 8, tail = 6): string {
  if (!hash) return '';
  if (hash.length <= head + tail + 1) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

export function firstName(name: string): string {
  const t = name.trim();
  return t.split(/\s+/)[0] ?? t;
}

const TIME_FMT = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const DATE_FMT = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

export function formatTime(ms: number): string {
  return TIME_FMT.format(new Date(ms));
}

export function formatDateTime(ms: number): string {
  return `${DATE_FMT.format(new Date(ms))}, ${TIME_FMT.format(new Date(ms))}`;
}

/** "in 4 min", "2 h ago" style relative phrase against a server-aligned now. */
export function relativeTime(targetMs: number, nowMs: number): string {
  const diff = targetMs - nowMs;
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60_000);
  let core: string;
  if (abs < 45_000) return diff >= 0 ? 'in under a minute' : 'just now';
  if (mins < 60) core = `${mins} min`;
  else if (mins < 60 * 36) core = `${Math.round(mins / 60)} h`;
  else core = `${Math.round(mins / 1440)} days`;
  return diff >= 0 ? `in ${core}` : `${core} ago`;
}

export type Tier = 'vip' | 'standard' | 'flaker';

/** Mirror of the server's reputation rule (packages/shared computeReputationTier). */
export function computeTier(attended: number, noShows: number): {
  reliabilityScore: number;
  tier: Tier;
  stakeMultiplier: number;
} {
  const total = attended + noShows;
  if (total === 0) return { reliabilityScore: 100, tier: 'standard', stakeMultiplier: 1 };
  const reliabilityScore = Math.round((attended / total) * 100);
  if (attended >= 5 && reliabilityScore >= 90) return { reliabilityScore, tier: 'vip', stakeMultiplier: 0 };
  if (total >= 2 && reliabilityScore < 60) return { reliabilityScore, tier: 'flaker', stakeMultiplier: 2 };
  return { reliabilityScore, tier: 'standard', stakeMultiplier: 1 };
}

export function requiredStake(stakeShannons: string, multiplier: number): bigint {
  return toBigInt(stakeShannons) * BigInt(Math.max(0, Math.trunc(multiplier)));
}

export function randomCompressedPubkey(rand: (n: number) => Uint8Array = defaultRandom): `0x${string}` {
  const bytes = rand(32);
  const prefix = (bytes[0] ?? 0) & 1 ? '03' : '02';
  return `0x${prefix}${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function defaultRandom(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function isCompressedPubkey(value: string): boolean {
  return /^0x0[23][0-9a-fA-F]{64}$/.test(value.trim());
}

/** Deterministic 32-bit hash for stable per-id visual variation. */
export function hash32(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
