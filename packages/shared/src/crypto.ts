import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hex } from './types.js';
import { DEFAULT_QR_WINDOW_MS } from './types.js';

export function randomHex32(): Hex {
  return `0x${randomBytes(32).toString('hex')}`;
}

export function sha256Hex(input: Hex | Uint8Array | string): Hex {
  const hash = createHash('sha256');
  if (typeof input === 'string' && input.startsWith('0x')) {
    hash.update(Buffer.from(input.slice(2), 'hex'));
  } else {
    hash.update(input);
  }
  return `0x${hash.digest('hex')}`;
}

export function generateHoldSecret(): { paymentPreimage: Hex; paymentHash: Hex } {
  const paymentPreimage = randomHex32();
  const paymentHash = sha256Hex(paymentPreimage);
  return { paymentPreimage, paymentHash };
}

export function verifyPreimage(paymentPreimage: Hex, paymentHash: Hex): boolean {
  return sha256Hex(paymentPreimage).toLowerCase() === paymentHash.toLowerCase();
}

export interface RotatingQrPayload {
  eventId: string;
  windowIndex: number;
  token: string;
  validFrom: number;
  validUntil: number;
  encoded: string;
}

export function generateRotatingQr(
  eventId: string,
  qrSecret: string,
  nowMs: number = Date.now(),
  windowMs: number = DEFAULT_QR_WINDOW_MS,
): RotatingQrPayload {
  const windowIndex = Math.floor(nowMs / windowMs);
  const token = computeQrHmac(eventId, qrSecret, windowIndex);
  const validFrom = windowIndex * windowMs;
  const validUntil = validFrom + windowMs;
  const encoded = `turnup:checkin:${eventId}:${windowIndex}:${token}`;
  return { eventId, windowIndex, token, validFrom, validUntil, encoded };
}

export function computeQrHmac(eventId: string, qrSecret: string, windowIndex: number): string {
  return createHmac('sha256', qrSecret)
    .update(`${eventId}:${windowIndex}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyRotatingQr(params: {
  eventId: string;
  qrSecret: string;
  tokenOrEncoded: string;
  nowMs?: number;
  windowMs?: number;
  graceWindows?: number;
}): { valid: boolean; matchedWindow?: number; reason?: string } {
  const nowMs = params.nowMs ?? Date.now();
  const windowMs = params.windowMs ?? DEFAULT_QR_WINDOW_MS;
  const graceWindows = params.graceWindows ?? 1;

  let candidateToken = params.tokenOrEncoded.trim();
  let explicitWindow: number | null = null;

  if (candidateToken.startsWith('turnup:checkin:')) {
    const parts = candidateToken.split(':');
    if (parts.length !== 5 || parts[2] !== params.eventId) {
      return { valid: false, reason: 'Malformed or mismatched event QR payload' };
    }
    explicitWindow = Number(parts[3]);
    candidateToken = parts[4] ?? '';
  }

  const currentWindow = Math.floor(nowMs / windowMs);
  const candidateBuf = Buffer.from(candidateToken, 'utf8');

  for (let delta = -graceWindows; delta <= graceWindows; delta++) {
    const win = currentWindow + delta;
    if (win < 0) continue;
    if (explicitWindow !== null && win !== explicitWindow) continue;
    const expected = computeQrHmac(params.eventId, params.qrSecret, win);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {
      return { valid: true, matchedWindow: win };
    }
  }

  return { valid: false, reason: 'QR code expired or invalid (anti-screenshot rotating window)' };
}

export function signCheckinReceipt(params: {
  eventId: string;
  attendeeId: string;
  checkedInAt: number;
  qrSecret: string;
}): Hex {
  const sig = createHmac('sha256', params.qrSecret)
    .update(`receipt:${params.eventId}:${params.attendeeId}:${params.checkedInAt}`)
    .digest('hex');
  return `0x${sig}`;
}

export interface AttendanceLeaf {
  attendeeId: string;
  attendeePubkey: string;
  status: string;
  paymentHash: string | null;
}

/**
 * Deterministic SHA-256 Merkle root over sorted attendance outcomes.
 * Anchored in the CKB L1 Event Commitment Cell at event close.
 */
export function computeAttendanceMerkleRoot(leaves: AttendanceLeaf[]): Hex {
  if (leaves.length === 0) {
    return sha256Hex('turnup:empty-attendance');
  }
  const sorted = [...leaves].sort((a, b) => a.attendeeId.localeCompare(b.attendeeId));
  let layer: Hex[] = sorted.map((leaf) =>
    sha256Hex(
      `leaf:${leaf.attendeeId}:${leaf.attendeePubkey.toLowerCase()}:${leaf.status}:${leaf.paymentHash ?? 'none'}`,
    ),
  );

  while (layer.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i]!;
      const right = layer[i + 1] ?? left;
      next.push(sha256Hex(`node:${left}:${right}`));
    }
    layer = next;
  }

  return layer[0]!;
}

export function toHexUint(value: bigint | number): Hex {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n) throw new RangeError(`Hex uint cannot be negative: ${n}`);
  return `0x${n.toString(16)}`;
}

export function fromHexUint(hex: string): bigint {
  return BigInt(hex);
}
