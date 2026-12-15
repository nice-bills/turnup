import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hex } from './types.js';
import { DEFAULT_QR_WINDOW_MS } from './types.js';

const COMPRESSED_PUBKEY_RE = /^0x0[23][0-9a-f]{64}$/i;
const STRICT_HEX_RE = /^0x([0-9a-fA-F]{2})*$/;

export function isValidCompressedPubkey(value: unknown): value is Hex {
  return typeof value === 'string' && COMPRESSED_PUBKEY_RE.test(value);
}

export function normalizeCompressedPubkey(value: string): Hex {
  const trimmed = value.trim();
  const prefixed = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed : `0x${trimmed}`;
  if (!COMPRESSED_PUBKEY_RE.test(prefixed)) {
    throw new RangeError(
      `Invalid 33-byte compressed secp256k1 pubkey: expected 0x02/0x03 + 64 hex chars`,
    );
  }
  return `0x${prefixed.slice(2).toLowerCase()}` as Hex;
}

export function randomHex32(): Hex {
  return `0x${randomBytes(32).toString('hex')}`;
}

/**
 * Compute SHA-256 hex digest.
 * - `Uint8Array`: hashed directly.
 * - `0x`-prefixed string: validated strictly as even-length hex bytes (throws on malformed hex!).
 * - Any other string: hashed as UTF-8 bytes.
 */
export function sha256Hex(input: Hex | Uint8Array | string): Hex {
  const hash = createHash('sha256');
  if (typeof input === 'string' && (input.startsWith('0x') || input.startsWith('0X'))) {
    if (!STRICT_HEX_RE.test(input)) {
      throw new RangeError(`Malformed hex input to sha256Hex: "${input.slice(0, 32)}"`);
    }
    hash.update(Buffer.from(input.slice(2), 'hex'));
  } else {
    hash.update(input);
  }
  return `0x${hash.digest('hex')}`;
}

export function sha256Utf8(text: string): Hex {
  return `0x${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

export function generateHoldSecret(): { paymentPreimage: Hex; paymentHash: Hex } {
  const paymentPreimage = randomHex32();
  const paymentHash = sha256Hex(paymentPreimage);
  return { paymentPreimage, paymentHash };
}

export function verifyPreimage(paymentPreimage: Hex, paymentHash: Hex): boolean {
  if (!STRICT_HEX_RE.test(paymentPreimage) || !STRICT_HEX_RE.test(paymentHash)) {
    return false;
  }
  return sha256Hex(paymentPreimage).toLowerCase() === paymentHash.toLowerCase();
}

export function normalizeHex(value: string): Hex {
  const trimmed = value.trim();
  const body =
    trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed.slice(2) : trimmed;
  return `0x${body.toLowerCase()}`;
}

export function parseHexUint(value: string | number | bigint | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  const trimmed = value.trim();
  if (trimmed === '') return 0n;
  if (trimmed.startsWith('0x') || trimmed.startsWith('0X')) {
    return BigInt(`0x${trimmed.slice(2)}`);
  }
  return BigInt(trimmed);
}

export function timingSafeStringEqual(
  a: string | null | undefined,
  b: string | null | undefined,
  caseInsensitive = false,
): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(caseInsensitive ? a.toLowerCase() : a, 'utf8');
  const bufB = Buffer.from(caseInsensitive ? b.toLowerCase() : b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  return timingSafeStringEqual(a, b, true);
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

function computeQrHmac(eventId: string, qrSecret: string, windowIndex: number): string {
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
    if (!Number.isInteger(explicitWindow) || explicitWindow < 0) {
      return { valid: false, reason: 'Malformed QR window index' };
    }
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
  rsvpId?: string;
  attendeeId: string;
  attendeePubkey: string;
  status: string;
  paymentHash: string | null;
}

export interface MerkleProofStep {
  position: 'left' | 'right';
  hash: Hex;
}

export interface AttendanceMerkleProof {
  root: Hex;
  leafHash: Hex;
  index: number;
  totalLeaves: number;
  steps: MerkleProofStep[];
}

function compareBytewise(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function leafSortKey(leaf: AttendanceLeaf): string {
  return leaf.rsvpId ?? `${leaf.attendeePubkey.toLowerCase()}\u0000${leaf.attendeeId}`;
}

/**
 * Domain-separated, length-prefixed binary leaf hash (collision-resistant even
 * when attendeeId contains colons or arbitrary UTF-8).
 */
export function hashAttendanceLeaf(leaf: AttendanceLeaf): Hex {
  const fields = [
    leaf.rsvpId ?? '',
    leaf.attendeeId,
    leaf.attendeePubkey.toLowerCase(),
    leaf.status,
    (leaf.paymentHash ?? '').toLowerCase(),
  ];
  const hash = createHash('sha256');
  hash.update(Buffer.from([0x00])); // Leaf domain separator
  for (const field of fields) {
    const buf = Buffer.from(field, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(buf.length, 0);
    hash.update(len);
    hash.update(buf);
  }
  return `0x${hash.digest('hex')}`;
}

function hashInternalNode(left: Hex, right: Hex): Hex {
  const hash = createHash('sha256');
  hash.update(Buffer.from([0x01])); // Internal node domain separator
  hash.update(Buffer.from(left.slice(2), 'hex'));
  hash.update(Buffer.from(right.slice(2), 'hex'));
  return `0x${hash.digest('hex')}`;
}

/**
 * Deterministic SHA-256 Merkle root over bytewise-sorted attendance leaves.
 * Promotes odd nodes rather than duplicating them (prevents CVE-2012-2459 second-preimage collisions).
 */
export function computeAttendanceMerkleRoot(leaves: AttendanceLeaf[]): Hex {
  if (leaves.length === 0) {
    return sha256Utf8('turnup:empty-attendance:v2');
  }
  const sorted = [...leaves].sort((a, b) => compareBytewise(leafSortKey(a), leafSortKey(b)));
  let layer: Hex[] = sorted.map(hashAttendanceLeaf);

  while (layer.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i]!;
      const right = layer[i + 1];
      next.push(right ? hashInternalNode(left, right) : left);
    }
    layer = next;
  }

  return layer[0]!;
}

/** Generate a verifiable Merkle inclusion proof for a specific leaf. */
export function computeAttendanceMerkleProof(
  leaves: AttendanceLeaf[],
  targetKey: { rsvpId?: string; attendeeId?: string },
): AttendanceMerkleProof | null {
  if (leaves.length === 0) return null;
  const sorted = [...leaves].sort((a, b) => compareBytewise(leafSortKey(a), leafSortKey(b)));
  const index = sorted.findIndex((leaf) =>
    targetKey.rsvpId ? leaf.rsvpId === targetKey.rsvpId : leaf.attendeeId === targetKey.attendeeId,
  );
  if (index === -1) return null;

  let layer: Hex[] = sorted.map(hashAttendanceLeaf);
  const leafHash = layer[index]!;
  let idx = index;
  const steps: MerkleProofStep[] = [];

  while (layer.length > 1) {
    const next: Hex[] = [];
    for (let i = 0; i < layer.length; i += 2) {
      const left = layer[i]!;
      const right = layer[i + 1];
      if (right) {
        if (i === idx) {
          steps.push({ position: 'right', hash: right });
        } else if (i + 1 === idx) {
          steps.push({ position: 'left', hash: left });
        }
        next.push(hashInternalNode(left, right));
      } else {
        // Odd node promoted directly — no sibling hash step needed
        next.push(left);
      }
    }
    idx = Math.floor(idx / 2);
    layer = next;
  }

  return {
    root: layer[0]!,
    leafHash,
    index,
    totalLeaves: sorted.length,
    steps,
  };
}

export function verifyAttendanceMerkleProof(proof: AttendanceMerkleProof): boolean {
  let current = proof.leafHash;
  for (const step of proof.steps) {
    current =
      step.position === 'left'
        ? hashInternalNode(step.hash, current)
        : hashInternalNode(current, step.hash);
  }
  return current.toLowerCase() === proof.root.toLowerCase();
}

export function toHexUint(value: bigint | number): Hex {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n) throw new RangeError(`Hex uint cannot be negative: ${n}`);
  return `0x${n.toString(16)}`;
}
