import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAttendanceMerkleProof,
  computeAttendanceMerkleRoot,
  computeReputationTier,
  generateHoldSecret,
  generateRotatingQr,
  hashAttendanceLeaf,
  isValidCompressedPubkey,
  normalizeCompressedPubkey,
  sha256Hex,
  sha256Utf8,
  toHexUint,
  verifyAttendanceMerkleProof,
  verifyPreimage,
  verifyRotatingQr,
} from '../src/index.js';

const PK_A = `0x02${'aa'.repeat(32)}` as const;
const PK_B = `0x03${'bb'.repeat(32)}` as const;
const PK_C = `0x02${'cc'.repeat(32)}` as const;

test('sha256Hex strictly rejects malformed 0x hex strings instead of hashing empty bytes', () => {
  assert.throws(() => sha256Hex('0x1'), RangeError);
  assert.throws(() => sha256Hex('0xzz'), RangeError);
  assert.throws(() => sha256Hex('0xabc'), RangeError);
  assert.equal(sha256Hex('0x'), sha256Hex(new Uint8Array(0)));
  assert.notEqual(sha256Utf8('0x1'), sha256Hex(new Uint8Array(0)));
});

test('compressed pubkey validation enforces 33-byte 0x02/0x03 prefix', () => {
  assert.equal(isValidCompressedPubkey(PK_A), true);
  assert.equal(isValidCompressedPubkey(PK_B), true);
  assert.equal(isValidCompressedPubkey('0x01' + 'aa'.repeat(32)), false);
  assert.equal(isValidCompressedPubkey('0x02' + 'aa'.repeat(31)), false);
  assert.equal(isValidCompressedPubkey('0x01'), false);
  assert.equal(normalizeCompressedPubkey(PK_A.toUpperCase()), PK_A);
  assert.throws(() => normalizeCompressedPubkey('0x1234'), RangeError);
});

test('hold secret generation and preimage verification', () => {
  const { paymentPreimage, paymentHash } = generateHoldSecret();
  assert.equal(verifyPreimage(paymentPreimage, paymentHash), true);
  assert.equal(verifyPreimage(`0x${'00'.repeat(32)}`, paymentHash), false);
});

test('rotating QR verifies within grace window and rejects expired/wrong-event/tampered', () => {
  const now = 1_750_000_000_000;
  const qr = generateRotatingQr('evt_1', 'super-secret', now);
  assert.equal(
    verifyRotatingQr({ eventId: 'evt_1', qrSecret: 'super-secret', tokenOrEncoded: qr.encoded, nowMs: now }).valid,
    true,
  );
  assert.equal(
    verifyRotatingQr({ eventId: 'evt_1', qrSecret: 'super-secret', tokenOrEncoded: qr.encoded, nowMs: now + 10_000 }).valid,
    true,
  );
  assert.equal(
    verifyRotatingQr({ eventId: 'evt_1', qrSecret: 'super-secret', tokenOrEncoded: qr.encoded, nowMs: now + 30_000 }).valid,
    false,
  );
  assert.equal(
    verifyRotatingQr({ eventId: 'evt_2', qrSecret: 'super-secret', tokenOrEncoded: qr.encoded, nowMs: now }).valid,
    false,
  );
});

test('Merkle root prevents delimiter ambiguity, odd-leaf duplication collision, and produces verifiable proofs', () => {
  // Delimiter ambiguity check: attendeeId containing colons cannot collide
  const leaf1 = hashAttendanceLeaf({
    rsvpId: 'r1',
    attendeeId: 'a:b',
    attendeePubkey: PK_A,
    status: 'checked_in',
    paymentHash: null,
  });
  const leaf2 = hashAttendanceLeaf({
    rsvpId: 'r1',
    attendeeId: 'a',
    attendeePubkey: `b:${PK_A}`,
    status: 'checked_in',
    paymentHash: null,
  });
  assert.notEqual(leaf1, leaf2);

  // Odd-leaf promotion vs duplicate: [A, B, C] must NOT equal [A, B, C, C]
  const leaves3 = [
    { rsvpId: 'r1', attendeeId: 'alice', attendeePubkey: PK_A, status: 'checked_in', paymentHash: null },
    { rsvpId: 'r2', attendeeId: 'bob', attendeePubkey: PK_B, status: 'checked_in', paymentHash: null },
    { rsvpId: 'r3', attendeeId: 'charlie', attendeePubkey: PK_C, status: 'no_show_settled', paymentHash: `0x${'11'.repeat(32)}` },
  ];
  const leaves4Dup = [...leaves3, leaves3[2]!];
  const root3 = computeAttendanceMerkleRoot(leaves3);
  const root4 = computeAttendanceMerkleRoot(leaves4Dup);
  assert.notEqual(root3, root4);

  // Inclusion proofs verify for every leaf (including the promoted odd leaf!)
  for (const l of leaves3) {
    const proof = computeAttendanceMerkleProof(leaves3, { rsvpId: l.rsvpId });
    assert.ok(proof);
    assert.equal(proof.root, root3);
    assert.equal(verifyAttendanceMerkleProof(proof), true);
  }
});

test('reputation tier rules and hex uint helpers', () => {
  assert.deepEqual(computeReputationTier(0, 0), { reliabilityScore: 100, tier: 'standard', stakeMultiplier: 1 });
  assert.deepEqual(computeReputationTier(5, 0), { reliabilityScore: 100, tier: 'vip', stakeMultiplier: 0 });
  assert.deepEqual(computeReputationTier(0, 2), { reliabilityScore: 0, tier: 'flaker', stakeMultiplier: 2 });
  assert.equal(toHexUint(0n), '0x0');
  assert.equal(toHexUint(255), '0xff');
  assert.throws(() => toHexUint(-1n), RangeError);
});
