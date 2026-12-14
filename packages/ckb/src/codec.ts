// ============================================================================
// Turnup CKB Registry Cell Binary Codec + Validation Rules
// ============================================================================
// Mirrors the on-chain Rust Type Script in contracts/turnup-registry exactly.
// All integers are little-endian.

import { sha256Hex } from '@turnup/shared';
import type { Hex, SplitMode } from '@turnup/shared';

export const TNUP_MAGIC = 'TNUP';
export const TNUP_MAGIC_BYTES = new Uint8Array([0x54, 0x4e, 0x55, 0x50]);
export const CELL_VERSION = 1 as const;
export const KIND_EVENT = 1 as const;
export const KIND_REPUTATION = 2 as const;
export const EVENT_CELL_SIZE = 128;
export const REPUTATION_CELL_SIZE = 80;
export const MAX_RELIABILITY_BPS = 10_000;

export const STATUS_OPEN = 0 as const;
export const STATUS_SETTLED = 1 as const;
export type EventStatusByte = typeof STATUS_OPEN | typeof STATUS_SETTLED;

export const SPLIT_MODE_BYTES: Record<SplitMode, 0 | 1 | 2> = {
  attendee_pool: 0,
  venue_recovery: 1,
  sponsor_boosted: 2,
};
export type SplitModeByte = 0 | 1 | 2;

export const ZERO_HASH: Hex = '0x0000000000000000000000000000000000000000000000000000000000000000';

export type CellKindByte = typeof KIND_EVENT | typeof KIND_REPUTATION;
export type NumericLike = bigint | number | string;

export class CkbCodecError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CkbCodecError';
    this.code = code;
  }
}

export interface EventCellData {
  version: typeof CELL_VERSION;
  kind: typeof KIND_EVENT;
  status: EventStatusByte;
  splitMode: SplitModeByte;
  capacity: number;
  stakeShannons: bigint;
  checkinCutoffMs: bigint;
  eventIdHash: Hex;
  hostPubkeyHash: Hex;
  attendanceMerkleRoot: Hex;
  checkedInCount: number;
  noShowCount: number;
}

export interface EventCellInput {
  version?: number;
  kind?: number;
  status: EventStatusByte | number;
  splitMode: SplitModeByte | SplitMode | number;
  capacity: number;
  stakeShannons: NumericLike;
  checkinCutoffMs: NumericLike;
  eventIdHash: Hex | Uint8Array;
  hostPubkeyHash: Hex | Uint8Array;
  attendanceMerkleRoot: Hex | Uint8Array;
  checkedInCount?: number;
  noShowCount?: number;
}

export interface ReputationCellData {
  version: typeof CELL_VERSION;
  kind: typeof KIND_REPUTATION;
  reliabilityScoreBps: number;
  attendeePubkeyHash: Hex;
  attendedCount: number;
  noShowCount: number;
  lastEventIdHash: Hex;
}

export interface ReputationCellInput {
  version?: number;
  kind?: number;
  reliabilityScoreBps: number;
  attendeePubkeyHash: Hex | Uint8Array;
  attendedCount: number;
  noShowCount: number;
  lastEventIdHash: Hex | Uint8Array;
}

export function splitModeToByte(mode: SplitMode | SplitModeByte | number): SplitModeByte {
  if (typeof mode === 'number') {
    if (mode === 0 || mode === 1 || mode === 2) return mode;
    throw new CkbCodecError('InvalidSplitMode', `Invalid split mode byte: ${mode}`);
  }
  const value = SPLIT_MODE_BYTES[mode];
  if (value === undefined) {
    throw new CkbCodecError('InvalidSplitMode', `Invalid split mode: ${String(mode)}`);
  }
  return value;
}

export function splitModeFromByte(byte: number): SplitMode {
  switch (byte) {
    case 0:
      return 'attendee_pool';
    case 1:
      return 'venue_recovery';
    case 2:
      return 'sponsor_boosted';
    default:
      throw new CkbCodecError('InvalidSplitMode', `Invalid split mode byte: ${byte}`);
  }
}

export function bytesToHex(bytes: Uint8Array): Hex {
  return `0x${Buffer.from(bytes).toString('hex')}` as Hex;
}

export function hexToBytes(hex: Hex | string): Uint8Array {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    throw new CkbCodecError('InvalidHex', `Invalid hex string: ${String(hex)}`);
  }
  return new Uint8Array(Buffer.from(hex.slice(2), 'hex'));
}

export function hexToFixedBytes(value: Hex | Uint8Array | string, length: number, field: string): Uint8Array {
  let bytes: Uint8Array;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (typeof value === 'string') {
    bytes = hexToBytes(value);
  } else {
    throw new CkbCodecError('InvalidHex', `${field} must be hex or Uint8Array`);
  }
  if (bytes.length !== length) {
    throw new CkbCodecError(
      'InvalidLength',
      `${field} must be exactly ${length} bytes, got ${bytes.length}`,
    );
  }
  return bytes;
}

function fixedBytesToHex(bytes: Uint8Array, offset: number, length: number): Hex {
  return bytesToHex(bytes.slice(offset, offset + length));
}

function normalizeUint(value: NumericLike, max: bigint, field: string): bigint {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new CkbCodecError('InvalidInteger', `${field} must be an integer`);
    }
    n = BigInt(value);
  } else if (typeof value === 'string') {
    if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(value)) {
      throw new CkbCodecError('InvalidInteger', `${field} must be an integer string`);
    }
    n = BigInt(value);
  } else {
    throw new CkbCodecError('InvalidInteger', `${field} must be an integer`);
  }
  if (n < 0n || n > max) {
    throw new CkbCodecError('OutOfRange', `${field} out of range 0..=${max}: ${n}`);
  }
  return n;
}

function validateU32Number(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new CkbCodecError('OutOfRange', `${field} must be u32 (0..4294967295), got ${value}`);
  }
  return value;
}

function validateU16Number(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new CkbCodecError('OutOfRange', `${field} must be u16 (0..65535), got ${value}`);
  }
  return value;
}

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export function isZeroHash(hex: Hex | Uint8Array): boolean {
  const bytes = hex instanceof Uint8Array ? hex : hexToFixedBytes(hex, 32, 'hash');
  return isAllZero(bytes);
}

// ============================================================================
// Event Commitment Cell (128 bytes)
// ============================================================================

export function encodeEventCellData(input: EventCellInput): Uint8Array {
  if (input.version !== undefined && input.version !== CELL_VERSION) {
    throw new CkbCodecError('InvalidVersion', `Unsupported cell version: ${input.version}`);
  }
  if (input.kind !== undefined && input.kind !== KIND_EVENT) {
    throw new CkbCodecError('InvalidKind', `Expected event kind ${KIND_EVENT}, got ${input.kind}`);
  }
  if (input.status !== STATUS_OPEN && input.status !== STATUS_SETTLED) {
    throw new CkbCodecError('InvalidStatus', `Invalid event status: ${input.status}`);
  }
  const splitMode = splitModeToByte(input.splitMode);
  const capacity = validateU32Number(input.capacity, 'capacity');
  const stakeShannons = normalizeUint(input.stakeShannons, 0xffff_ffff_ffff_ffffn, 'stakeShannons');
  const checkinCutoffMs = normalizeUint(
    input.checkinCutoffMs,
    0xffff_ffff_ffff_ffffn,
    'checkinCutoffMs',
  );
  const eventIdHash = hexToFixedBytes(input.eventIdHash, 32, 'eventIdHash');
  const hostPubkeyHash = hexToFixedBytes(input.hostPubkeyHash, 32, 'hostPubkeyHash');
  const attendanceMerkleRoot = hexToFixedBytes(
    input.attendanceMerkleRoot,
    32,
    'attendanceMerkleRoot',
  );
  const checkedInCount = validateU16Number(input.checkedInCount ?? 0, 'checkedInCount');
  const noShowCount = validateU16Number(input.noShowCount ?? 0, 'noShowCount');

  const out = new Uint8Array(EVENT_CELL_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out.set(TNUP_MAGIC_BYTES, 0);
  out[4] = CELL_VERSION;
  out[5] = KIND_EVENT;
  out[6] = input.status;
  out[7] = splitMode;
  view.setUint32(8, capacity, true);
  view.setBigUint64(12, stakeShannons, true);
  view.setBigUint64(20, checkinCutoffMs, true);
  out.set(eventIdHash, 28);
  out.set(hostPubkeyHash, 60);
  out.set(attendanceMerkleRoot, 92);
  view.setUint16(124, checkedInCount, true);
  view.setUint16(126, noShowCount, true);
  return out;
}

export function encodeEventCellDataHex(input: EventCellInput): Hex {
  return bytesToHex(encodeEventCellData(input));
}

export function decodeEventCellData(
  input: Uint8Array | Hex | string,
  offset = 0,
): EventCellData {
  const bytes = typeof input === 'string' ? hexToBytes(input) : input;
  const slice =
    offset === 0 && bytes.length === EVENT_CELL_SIZE
      ? bytes
      : bytes.slice(offset, offset + EVENT_CELL_SIZE);
  if (bytes.length - offset !== EVENT_CELL_SIZE) {
    throw new CkbCodecError(
      'InvalidLength',
      `Event cell must be exactly ${EVENT_CELL_SIZE} bytes, got ${bytes.length - offset}`,
    );
  }
  for (let i = 0; i < 4; i++) {
    if (slice[i] !== TNUP_MAGIC_BYTES[i]) {
      throw new CkbCodecError('InvalidMagic', 'Event cell magic must be TNUP');
    }
  }
  if (slice[4] !== CELL_VERSION) {
    throw new CkbCodecError('InvalidVersion', `Unsupported event cell version: ${slice[4]}`);
  }
  if (slice[5] !== KIND_EVENT) {
    throw new CkbCodecError('InvalidKind', `Expected event kind ${KIND_EVENT}, got ${slice[5]}`);
  }
  const status = slice[6]!;
  if (status !== STATUS_OPEN && status !== STATUS_SETTLED) {
    throw new CkbCodecError('InvalidStatus', `Invalid event status: ${status}`);
  }
  const splitMode = slice[7]!;
  if (splitMode !== 0 && splitMode !== 1 && splitMode !== 2) {
    throw new CkbCodecError('InvalidSplitMode', `Invalid split mode: ${splitMode}`);
  }
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  return {
    version: CELL_VERSION,
    kind: KIND_EVENT,
    status: status as EventStatusByte,
    splitMode: splitMode as SplitModeByte,
    capacity: view.getUint32(8, true),
    stakeShannons: view.getBigUint64(12, true),
    checkinCutoffMs: view.getBigUint64(20, true),
    eventIdHash: fixedBytesToHex(slice, 28, 32),
    hostPubkeyHash: fixedBytesToHex(slice, 60, 32),
    attendanceMerkleRoot: fixedBytesToHex(slice, 92, 32),
    checkedInCount: view.getUint16(124, true),
    noShowCount: view.getUint16(126, true),
  };
}

export function decodeEventCellDataHex(hex: Hex | string): EventCellData {
  return decodeEventCellData(hexToBytes(hex));
}

// ============================================================================
// Portable Show-Up Score Reputation Cell (80 bytes)
// ============================================================================

export function encodeReputationCellData(input: ReputationCellInput): Uint8Array {
  if (input.version !== undefined && input.version !== CELL_VERSION) {
    throw new CkbCodecError('InvalidVersion', `Unsupported cell version: ${input.version}`);
  }
  if (input.kind !== undefined && input.kind !== KIND_REPUTATION) {
    throw new CkbCodecError('InvalidKind', `Expected reputation kind ${KIND_REPUTATION}, got ${input.kind}`);
  }
  const scoreBps = validateU16Number(input.reliabilityScoreBps, 'reliabilityScoreBps');
  if (scoreBps > MAX_RELIABILITY_BPS) {
    throw new CkbCodecError(
      'InvalidScore',
      `Reliability score must be <= ${MAX_RELIABILITY_BPS} bps, got ${scoreBps}`,
    );
  }
  const attendeePubkeyHash = hexToFixedBytes(
    input.attendeePubkeyHash,
    32,
    'attendeePubkeyHash',
  );
  const attendedCount = validateU32Number(input.attendedCount, 'attendedCount');
  const noShowCount = validateU32Number(input.noShowCount, 'noShowCount');
  const lastEventIdHash = hexToFixedBytes(input.lastEventIdHash, 32, 'lastEventIdHash');

  const out = new Uint8Array(REPUTATION_CELL_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(TNUP_MAGIC_BYTES, 0);
  out[4] = CELL_VERSION;
  out[5] = KIND_REPUTATION;
  view.setUint16(6, scoreBps, true);
  out.set(attendeePubkeyHash, 8);
  view.setUint32(40, attendedCount, true);
  view.setUint32(44, noShowCount, true);
  out.set(lastEventIdHash, 48);
  return out;
}

export function encodeReputationCellDataHex(input: ReputationCellInput): Hex {
  return bytesToHex(encodeReputationCellData(input));
}

export function decodeReputationCellData(
  input: Uint8Array | Hex | string,
  offset = 0,
): ReputationCellData {
  const bytes = typeof input === 'string' ? hexToBytes(input) : input;
  const slice =
    offset === 0 && bytes.length === REPUTATION_CELL_SIZE
      ? bytes
      : bytes.slice(offset, offset + REPUTATION_CELL_SIZE);
  if (bytes.length - offset !== REPUTATION_CELL_SIZE) {
    throw new CkbCodecError(
      'InvalidLength',
      `Reputation cell must be exactly ${REPUTATION_CELL_SIZE} bytes, got ${bytes.length - offset}`,
    );
  }
  for (let i = 0; i < 4; i++) {
    if (slice[i] !== TNUP_MAGIC_BYTES[i]) {
      throw new CkbCodecError('InvalidMagic', 'Reputation cell magic must be TNUP');
    }
  }
  if (slice[4] !== CELL_VERSION) {
    throw new CkbCodecError('InvalidVersion', `Unsupported reputation cell version: ${slice[4]}`);
  }
  if (slice[5] !== KIND_REPUTATION) {
    throw new CkbCodecError(
      'InvalidKind',
      `Expected reputation kind ${KIND_REPUTATION}, got ${slice[5]}`,
    );
  }
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const reliabilityScoreBps = view.getUint16(6, true);
  if (reliabilityScoreBps > MAX_RELIABILITY_BPS) {
    throw new CkbCodecError(
      'InvalidScore',
      `Reliability score must be <= ${MAX_RELIABILITY_BPS} bps, got ${reliabilityScoreBps}`,
    );
  }
  return {
    version: CELL_VERSION,
    kind: KIND_REPUTATION,
    reliabilityScoreBps,
    attendeePubkeyHash: fixedBytesToHex(slice, 8, 32),
    attendedCount: view.getUint32(40, true),
    noShowCount: view.getUint32(44, true),
    lastEventIdHash: fixedBytesToHex(slice, 48, 32),
  };
}

export function decodeReputationCellDataHex(hex: Hex | string): ReputationCellData {
  return decodeReputationCellData(hexToBytes(hex));
}

// ============================================================================
// Structural + State-Transition Validation (mirrors Rust contract)
// ============================================================================

export function validateCellData(
  input: Uint8Array | Hex | string,
): CellKindByte {
  const bytes = typeof input === 'string' ? hexToBytes(input) : input;
  if (bytes.length < 6) {
    throw new CkbCodecError('InvalidLength', `Cell data too short: ${bytes.length} bytes`);
  }
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== TNUP_MAGIC_BYTES[i]) {
      throw new CkbCodecError('InvalidMagic', 'Cell magic must be TNUP');
    }
  }
  if (bytes[4] !== CELL_VERSION) {
    throw new CkbCodecError('InvalidVersion', `Unsupported cell version: ${bytes[4]}`);
  }
  const kind = bytes[5];
  if (kind === KIND_EVENT) {
    decodeEventCellData(bytes);
    return KIND_EVENT;
  }
  if (kind === KIND_REPUTATION) {
    decodeReputationCellData(bytes);
    return KIND_REPUTATION;
  }
  throw new CkbCodecError('InvalidKind', `Invalid cell kind: ${String(kind)}`);
}

function asEventData(data: EventCellData | EventCellInput | Uint8Array | Hex): EventCellData {
  if (data instanceof Uint8Array) return decodeEventCellData(data);
  if (typeof data === 'string') return decodeEventCellDataHex(data);
  const normalized = decodeEventCellData(encodeEventCellData(data as EventCellInput));
  return normalized;
}

function asReputationData(
  data: ReputationCellData | ReputationCellInput | Uint8Array | Hex,
): ReputationCellData {
  if (data instanceof Uint8Array) return decodeReputationCellData(data);
  if (typeof data === 'string') return decodeReputationCellDataHex(data);
  return decodeReputationCellData(encodeReputationCellData(data as ReputationCellInput));
}

export function validateEventCreation(data: EventCellData | EventCellInput | Uint8Array | Hex): void {
  const ev = asEventData(data);
  if (ev.status !== STATUS_OPEN) {
    throw new CkbCodecError(
      'InvalidStatusTransition',
      'Event creation must have status Open (0)',
    );
  }
  if (!isZeroHash(ev.attendanceMerkleRoot)) {
    throw new CkbCodecError(
      'NonZeroMerkleRootOnCreate',
      'Event creation must have an all-zero attendance merkle root',
    );
  }
  if (ev.capacity === 0) {
    throw new CkbCodecError('ZeroCapacity', 'Event creation capacity must be > 0');
  }
}

export function validateEventFinalization(
  previous: EventCellData | EventCellInput | Uint8Array | Hex,
  next: EventCellData | EventCellInput | Uint8Array | Hex,
): void {
  const oldEv = asEventData(previous);
  const newEv = asEventData(next);
  if (oldEv.status !== STATUS_OPEN || newEv.status !== STATUS_SETTLED) {
    throw new CkbCodecError(
      'InvalidStatusTransition',
      'Event finalization must transition status Open (0) -> Settled (1)',
    );
  }
  if (
    oldEv.splitMode !== newEv.splitMode ||
    oldEv.capacity !== newEv.capacity ||
    oldEv.stakeShannons !== newEv.stakeShannons ||
    oldEv.checkinCutoffMs !== newEv.checkinCutoffMs ||
    oldEv.eventIdHash.toLowerCase() !== newEv.eventIdHash.toLowerCase() ||
    oldEv.hostPubkeyHash.toLowerCase() !== newEv.hostPubkeyHash.toLowerCase()
  ) {
    throw new CkbCodecError(
      'ImmutableFieldChanged',
      'Immutable event fields (splitMode, capacity, stake, cutoff, eventIdHash, hostPubkeyHash) must stay identical',
    );
  }
  if (isZeroHash(newEv.attendanceMerkleRoot)) {
    throw new CkbCodecError(
      'ZeroMerkleRootOnSettle',
      'Settled event must commit a non-zero attendance merkle root',
    );
  }
  if (newEv.checkedInCount + newEv.noShowCount > newEv.capacity) {
    throw new CkbCodecError(
      'AttendanceExceedsCapacity',
      `checkedInCount (${newEv.checkedInCount}) + noShowCount (${newEv.noShowCount}) exceeds capacity (${newEv.capacity})`,
    );
  }
}

export function validateReputationCreation(
  data: ReputationCellData | ReputationCellInput | Uint8Array | Hex,
): void {
  const rep = asReputationData(data);
  if (rep.reliabilityScoreBps > MAX_RELIABILITY_BPS) {
    throw new CkbCodecError(
      'InvalidScore',
      `Reliability score must be <= ${MAX_RELIABILITY_BPS} bps`,
    );
  }
}

export function validateReputationUpdate(
  previous: ReputationCellData | ReputationCellInput | Uint8Array | Hex,
  next: ReputationCellData | ReputationCellInput | Uint8Array | Hex,
): void {
  const oldRep = asReputationData(previous);
  const newRep = asReputationData(next);
  if (oldRep.attendeePubkeyHash.toLowerCase() !== newRep.attendeePubkeyHash.toLowerCase()) {
    throw new CkbCodecError(
      'AttendeeHashChanged',
      'attendeePubkeyHash must be immutable across reputation updates',
    );
  }
  if (
    newRep.attendedCount < oldRep.attendedCount ||
    newRep.noShowCount < oldRep.noShowCount
  ) {
    throw new CkbCodecError(
      'MonotonicityViolation',
      'attendedCount and noShowCount must be monotonically non-decreasing',
    );
  }
  if (newRep.reliabilityScoreBps > MAX_RELIABILITY_BPS) {
    throw new CkbCodecError(
      'InvalidScore',
      `Reliability score must be <= ${MAX_RELIABILITY_BPS} bps`,
    );
  }
}

export function validateEventTransition(
  previous: EventCellData | EventCellInput | Uint8Array | Hex | null,
  next: EventCellData | EventCellInput | Uint8Array | Hex,
): void {
  if (previous === null) {
    validateEventCreation(next);
  } else {
    validateEventFinalization(previous, next);
  }
}

export function validateReputationTransition(
  previous: ReputationCellData | ReputationCellInput | Uint8Array | Hex | null,
  next: ReputationCellData | ReputationCellInput | Uint8Array | Hex,
): void {
  if (previous === null) {
    validateReputationCreation(next);
  } else {
    validateReputationUpdate(previous, next);
  }
}

export const assertValidEventTransition = validateEventTransition;
export const assertValidReputationTransition = validateReputationTransition;
export const assertValidCellData = validateCellData;

// ============================================================================
// Builders from Turnup domain params
// ============================================================================

export function percentToBps(reliabilityScore: number): number {
  if (!Number.isFinite(reliabilityScore) || reliabilityScore < 0 || reliabilityScore > 100) {
    throw new CkbCodecError(
      'InvalidScore',
      `Reliability score percent must be within 0..100, got ${reliabilityScore}`,
    );
  }
  return Math.round(reliabilityScore * 100);
}

export function buildEventCreationCellData(params: {
  eventId: string;
  hostPubkey: Hex;
  stakeShannons: NumericLike;
  splitMode: SplitMode | SplitModeByte;
  checkinCutoffAt: NumericLike;
  capacity: number;
}): EventCellData {
  const data: EventCellInput = {
    status: STATUS_OPEN,
    splitMode: splitModeToByte(params.splitMode),
    capacity: params.capacity,
    stakeShannons: params.stakeShannons,
    checkinCutoffMs: params.checkinCutoffAt,
    eventIdHash: sha256Hex(params.eventId),
    hostPubkeyHash: sha256Hex(params.hostPubkey),
    attendanceMerkleRoot: ZERO_HASH,
    checkedInCount: 0,
    noShowCount: 0,
  };
  const encoded = encodeEventCellData(data);
  return decodeEventCellData(encoded);
}

export function buildFinalizedEventCellData(
  previous: EventCellData | EventCellInput | Uint8Array | Hex,
  params: {
    attendanceMerkleRoot: Hex;
    checkedInCount: number;
    noShowCount: number;
  },
): EventCellData {
  const oldEv = asEventData(previous);
  const nextInput: EventCellInput = {
    status: STATUS_SETTLED,
    splitMode: oldEv.splitMode,
    capacity: oldEv.capacity,
    stakeShannons: oldEv.stakeShannons,
    checkinCutoffMs: oldEv.checkinCutoffMs,
    eventIdHash: oldEv.eventIdHash,
    hostPubkeyHash: oldEv.hostPubkeyHash,
    attendanceMerkleRoot: hexToFixedBytes(params.attendanceMerkleRoot, 32, 'attendanceMerkleRoot'),
    checkedInCount: params.checkedInCount,
    noShowCount: params.noShowCount,
  };
  validateEventFinalization(oldEv, nextInput as unknown as EventCellData);
  return decodeEventCellData(encodeEventCellData(nextInput));
}

export function buildReputationCellData(params: {
  attendeePubkey: Hex;
  attendedCount: number;
  noShowCount: number;
  reliabilityScore: number;
  lastEventId: string;
}): ReputationCellData {
  const input: ReputationCellInput = {
    reliabilityScoreBps: percentToBps(params.reliabilityScore),
    attendeePubkeyHash: sha256Hex(params.attendeePubkey),
    attendedCount: params.attendedCount,
    noShowCount: params.noShowCount,
    lastEventIdHash: sha256Hex(params.lastEventId),
  };
  return decodeReputationCellData(encodeReputationCellData(input));
}

// ============================================================================
// Type Script Args Builders (kind || id_hash || issuer_lock_hash)
// ============================================================================

export const TYPE_ARGS_LEN_OPEN = 33;
export const TYPE_ARGS_LEN_ISSUER = 65;

export function buildRegistryTypeArgs(
  kind: CellKindByte,
  idHash: Hex | Uint8Array,
  issuerLockHash?: Hex | Uint8Array | null,
): Hex {
  if (kind !== KIND_EVENT && kind !== KIND_REPUTATION) {
    throw new CkbCodecError('InvalidKind', `Invalid registry cell kind: ${String(kind)}`);
  }
  const idBytes = hexToFixedBytes(idHash, 32, 'idHash');
  const kindByte = new Uint8Array([kind]);
  if (!issuerLockHash) {
    const out = new Uint8Array(TYPE_ARGS_LEN_OPEN);
    out.set(kindByte, 0);
    out.set(idBytes, 1);
    return bytesToHex(out);
  }
  const issuerBytes = hexToFixedBytes(issuerLockHash, 32, 'issuerLockHash');
  const out = new Uint8Array(TYPE_ARGS_LEN_ISSUER);
  out.set(kindByte, 0);
  out.set(idBytes, 1);
  out.set(issuerBytes, 33);
  return bytesToHex(out);
}

export function buildEventTypeArgs(
  eventIdHash: Hex | Uint8Array,
  issuerLockHash?: Hex | Uint8Array | null,
): Hex {
  return buildRegistryTypeArgs(KIND_EVENT, eventIdHash, issuerLockHash);
}

export function buildReputationTypeArgs(
  attendeePubkeyHash: Hex | Uint8Array,
  issuerLockHash?: Hex | Uint8Array | null,
): Hex {
  return buildRegistryTypeArgs(KIND_REPUTATION, attendeePubkeyHash, issuerLockHash);
}
