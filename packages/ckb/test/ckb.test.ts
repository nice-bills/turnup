import test from 'node:test';
import assert from 'node:assert/strict';
import { computeAttendanceMerkleRoot, sha256Hex } from '@turnup/shared';
import type { Hex } from '@turnup/shared';
import {
  EVENT_CELL_SIZE,
  REPUTATION_CELL_SIZE,
  KIND_EVENT,
  KIND_REPUTATION,
  STATUS_OPEN,
  STATUS_SETTLED,
  ZERO_HASH,
  OfflineCkbClient,
  LiveCkbClient,
  createCkbClient,
  encodeEventCellData,
  decodeEventCellData,
  encodeReputationCellData,
  decodeReputationCellData,
  validateCellData,
  validateEventCreation,
  validateEventFinalization,
  validateReputationCreation,
  validateReputationUpdate,
  bytesToHex,
  hexToBytes,
  splitModeFromByte,
  splitModeToByte,
} from '../src/index.js';

const EVENT_ID = 'evt_turnup_demo_001';
const HOST_PUBKEY = `0x${'ab'.repeat(32)}` as Hex;
const ATTENDEE_PUBKEY = `0x${'cd'.repeat(32)}` as Hex;
const MERKLE_ROOT = `0x${'ef'.repeat(32)}` as Hex;

function sampleEventInput() {
  return {
    status: STATUS_OPEN,
    splitMode: 'attendee_pool' as const,
    capacity: 50,
    stakeShannons: 10_000_000_000n,
    checkinCutoffMs: 1_800_000_000_000n,
    eventIdHash: sha256Hex(EVENT_ID),
    hostPubkeyHash: sha256Hex(HOST_PUBKEY),
    attendanceMerkleRoot: ZERO_HASH,
    checkedInCount: 0,
    noShowCount: 0,
  };
}

function sampleReputationInput() {
  return {
    reliabilityScoreBps: 9500,
    attendeePubkeyHash: sha256Hex(ATTENDEE_PUBKEY),
    attendedCount: 9,
    noShowCount: 1,
    lastEventIdHash: sha256Hex(EVENT_ID),
  };
}

test('Event Commitment Cell encodes to exact 128-byte little-endian layout', () => {
  const bytes = encodeEventCellData(sampleEventInput());
  assert.equal(bytes.length, EVENT_CELL_SIZE);
  assert.equal(bytes.length, 128);

  assert.deepEqual(Array.from(bytes.slice(0, 4)), [0x54, 0x4e, 0x55, 0x50]); // TNUP
  assert.equal(bytes[4], 1); // version
  assert.equal(bytes[5], 1); // kind event
  assert.equal(bytes[6], 0); // Open
  assert.equal(bytes[7], 0); // attendee_pool
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(8, true), 50);
  assert.equal(view.getBigUint64(12, true), 10_000_000_000n);
  assert.equal(view.getBigUint64(20, true), 1_800_000_000_000n);
  assert.equal(bytesToHex(bytes.slice(28, 60)), sha256Hex(EVENT_ID));
  assert.equal(bytesToHex(bytes.slice(60, 92)), sha256Hex(HOST_PUBKEY));
  assert.equal(bytesToHex(bytes.slice(92, 124)), ZERO_HASH);
  assert.equal(view.getUint16(124, true), 0);
  assert.equal(view.getUint16(126, true), 0);

  // Manual spot checks of LE encoding.
  assert.equal(bytes[8], 50);
  assert.equal(bytes[9], 0);
  assert.equal(bytes[12], 0x00);
  assert.equal(bytes[13], 0xe4);
  assert.equal(bytes[14], 0x0b);
  assert.equal(bytes[15], 0x54);
});

test('Event Commitment Cell round-trips with byte-for-byte fidelity', () => {
  for (const splitMode of ['attendee_pool', 'venue_recovery', 'sponsor_boosted'] as const) {
    const input = {
      ...sampleEventInput(),
      status: splitMode === 'venue_recovery' ? STATUS_SETTLED : STATUS_OPEN,
      splitMode,
      attendanceMerkleRoot:
        splitMode === 'venue_recovery' ? MERKLE_ROOT : ZERO_HASH,
      checkedInCount: 42,
      noShowCount: 7,
    };
    const encoded = encodeEventCellData(input);
    const decoded = decodeEventCellData(encoded);
    assert.equal(decoded.version, 1);
    assert.equal(decoded.kind, KIND_EVENT);
    assert.equal(decoded.status, input.status);
    assert.equal(decoded.splitMode, splitModeToByte(splitMode));
    assert.equal(splitModeFromByte(decoded.splitMode), splitMode);
    assert.equal(decoded.capacity, 50);
    assert.equal(decoded.stakeShannons, 10_000_000_000n);
    assert.equal(decoded.checkinCutoffMs, 1_800_000_000_000n);
    assert.equal(decoded.eventIdHash, sha256Hex(EVENT_ID));
    assert.equal(decoded.hostPubkeyHash, sha256Hex(HOST_PUBKEY));
    assert.equal(decoded.attendanceMerkleRoot, input.attendanceMerkleRoot);
    assert.equal(decoded.checkedInCount, 42);
    assert.equal(decoded.noShowCount, 7);
    assert.deepEqual(Array.from(encodeEventCellData(decoded)), Array.from(encoded));
  }
});

test('Reputation Cell encodes to exact 80-byte little-endian layout and round-trips', () => {
  const input = sampleReputationInput();
  const bytes = encodeReputationCellData(input);
  assert.equal(bytes.length, REPUTATION_CELL_SIZE);
  assert.equal(bytes.length, 80);

  assert.deepEqual(Array.from(bytes.slice(0, 4)), [0x54, 0x4e, 0x55, 0x50]);
  assert.equal(bytes[4], 1);
  assert.equal(bytes[5], 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint16(6, true), 9500);
  assert.equal(bytesToHex(bytes.slice(8, 40)), sha256Hex(ATTENDEE_PUBKEY));
  assert.equal(view.getUint32(40, true), 9);
  assert.equal(view.getUint32(44, true), 1);
  assert.equal(bytesToHex(bytes.slice(48, 80)), sha256Hex(EVENT_ID));

  const decoded = decodeReputationCellData(bytes);
  assert.deepEqual(decoded, {
    version: 1,
    kind: KIND_REPUTATION,
    reliabilityScoreBps: 9500,
    attendeePubkeyHash: sha256Hex(ATTENDEE_PUBKEY),
    attendedCount: 9,
    noShowCount: 1,
    lastEventIdHash: sha256Hex(EVENT_ID),
  });
  assert.deepEqual(Array.from(encodeReputationCellData(decoded)), Array.from(bytes));
});

test('Structural validation rejects bad magic, version, kind, length, score and split mode', () => {
  const eventBytes = encodeEventCellData(sampleEventInput());
  let bad = new Uint8Array(eventBytes);
  bad[0] = 0x58;
  assert.throws(() => decodeEventCellData(bad), /magic/i);

  bad = new Uint8Array(eventBytes);
  bad[4] = 2;
  assert.throws(() => decodeEventCellData(bad), /version/i);

  bad = new Uint8Array(eventBytes);
  bad[5] = 9;
  assert.throws(() => validateCellData(bad), /kind/i);

  bad = new Uint8Array(eventBytes);
  bad[6] = 7;
  assert.throws(() => decodeEventCellData(bad), /status/i);

  bad = new Uint8Array(eventBytes);
  bad[7] = 3;
  assert.throws(() => decodeEventCellData(bad), /split/i);

  assert.throws(() => decodeEventCellData(eventBytes.slice(0, 127)), /128 bytes/i);
  assert.throws(() => decodeEventCellData(new Uint8Array(130)), /128 bytes/i);

  const repBytes = encodeReputationCellData(sampleReputationInput());
  assert.throws(() => decodeReputationCellData(repBytes.slice(0, 79)), /80 bytes/i);

  bad = new Uint8Array(repBytes);
  const view = new DataView(bad.buffer, bad.byteOffset, bad.byteLength);
  view.setUint16(6, 10001, true);
  assert.throws(() => decodeReputationCellData(bad), /10000/);
  assert.throws(
    () => encodeReputationCellData({ ...sampleReputationInput(), reliabilityScoreBps: 10001 }),
    /10000/,
  );

  assert.equal(validateCellData(eventBytes), KIND_EVENT);
  assert.equal(validateCellData(repBytes), KIND_REPUTATION);
});

test('Event validation rejects zero merkle on settle, nonzero merkle on create and immutable changes', () => {
  const open = decodeEventCellData(encodeEventCellData(sampleEventInput()));
  const settled = decodeEventCellData(
    encodeEventCellData({
      ...sampleEventInput(),
      status: STATUS_SETTLED,
      attendanceMerkleRoot: MERKLE_ROOT,
      checkedInCount: 3,
      noShowCount: 2,
    }),
  );

  // Valid create + settle
  assert.doesNotThrow(() => validateEventCreation(open));
  assert.doesNotThrow(() => validateEventFinalization(open, settled));

  // Zero merkle root on settle fails
  assert.throws(
    () =>
      validateEventFinalization(open, {
        ...settled,
        attendanceMerkleRoot: ZERO_HASH,
      }),
    /merkle root/i,
  );

  // Non-zero merkle root on create fails
  assert.throws(
    () => validateEventCreation({ ...open, attendanceMerkleRoot: MERKLE_ROOT }),
    /merkle root/i,
  );

  // Wrong status on creation fails
  assert.throws(
    () => validateEventCreation({ ...settled }),
    /Open/i,
  );

  // Missing status transition fails
  assert.throws(
    () => validateEventFinalization(open, { ...settled, status: STATUS_OPEN }),
    /Open.*Settled/i,
  );

  // Immutability violations fail for each immutable field
  assert.throws(
    () => validateEventFinalization(open, { ...settled, splitMode: 'venue_recovery' }),
    /Immutable/i,
  );
  assert.throws(
    () => validateEventFinalization(open, { ...settled, capacity: 51 }),
    /Immutable/i,
  );
  assert.throws(
    () => validateEventFinalization(open, { ...settled, stakeShannons: 1n }),
    /Immutable/i,
  );
  assert.throws(
    () => validateEventFinalization(open, { ...settled, checkinCutoffMs: 1n }),
    /Immutable/i,
  );
  assert.throws(
    () => validateEventFinalization(open, { ...settled, eventIdHash: MERKLE_ROOT }),
    /Immutable/i,
  );
  assert.throws(
    () => validateEventFinalization(open, { ...settled, hostPubkeyHash: MERKLE_ROOT }),
    /Immutable/i,
  );

  // checkedInCount + noShowCount > capacity must fail
  assert.throws(
    () =>
      validateEventFinalization(open, {
        ...settled,
        checkedInCount: 40,
        noShowCount: 11,
      }),
    /AttendanceExceedsCapacity|exceeds capacity/i,
  );
  // ...even when each individual count is within capacity
  assert.throws(
    () =>
      validateEventFinalization(open, {
        ...settled,
        checkedInCount: 45,
        noShowCount: 11,
      }),
    /exceeds capacity/i,
  );
  // Sum exactly equal to capacity is accepted
  assert.doesNotThrow(() =>
    validateEventFinalization(open, {
      ...settled,
      checkedInCount: 40,
      noShowCount: 10,
    }),
  );
});

test('Reputation validation rejects monotonicity violations and attendee hash changes', () => {
  const previous = decodeReputationCellData(encodeReputationCellData(sampleReputationInput()));
  const updated = {
    ...previous,
    attendedCount: previous.attendedCount + 1,
    noShowCount: previous.noShowCount + 1,
    reliabilityScoreBps: 9000,
  };

  assert.doesNotThrow(() => validateReputationCreation(previous));
  assert.doesNotThrow(() => validateReputationUpdate(previous, updated));

  // Flaker cannot erase no-shows
  assert.throws(
    () => validateReputationUpdate(previous, { ...updated, noShowCount: 0 }),
    /monotonically/i,
  );
  // Cannot erase attended count either
  assert.throws(
    () => validateReputationUpdate(previous, { ...updated, attendedCount: 0 }),
    /monotonically/i,
  );
  // Attendee identity hash is immutable
  assert.throws(
    () => validateReputationUpdate(previous, { ...updated, attendeePubkeyHash: ZERO_HASH }),
    /immutable/i,
  );
});

test('OfflineCkbClient full lifecycle: anchor, finalize, update reputation', async () => {
  const client = new OfflineCkbClient();
  assert.equal(client.mode, 'offline');
  assert.match(client.contractCodeHash, /^0x[0-9a-f]{64}$/);

  const anchor = await client.anchorEvent({
    eventId: EVENT_ID,
    hostPubkey: HOST_PUBKEY,
    stakeShannons: '10000000000',
    splitMode: 'sponsor_boosted',
    checkinCutoffAt: 1_800_000_000_000,
    capacity: 25,
  });
  assert.equal(anchor.mode, 'offline');
  assert.match(anchor.txHash, /^0x[0-9a-f]{64}$/);
  assert.equal(
    anchor.explorerUrl,
    `https://pudge.explorer.nervos.org/transaction/${anchor.txHash}`,
  );
  assert.equal(client.getExplorerTxUrl(anchor.txHash), anchor.explorerUrl);
  assert.equal(anchor.cellDataHex.length, 2 + 128 * 2);
  const anchoredCell = decodeEventCellDataHexForTest(anchor.cellDataHex);
  assert.equal(anchoredCell.status, 0);
  assert.equal(anchoredCell.splitMode, 2);
  assert.equal(anchoredCell.capacity, 25);
  assert.equal(anchoredCell.stakeShannons, 10_000_000_000n);
  assert.equal(anchoredCell.checkinCutoffMs, 1_800_000_000_000n);
  assert.equal(anchoredCell.eventIdHash, sha256Hex(EVENT_ID));
  assert.equal(anchoredCell.hostPubkeyHash, sha256Hex(HOST_PUBKEY));
  assert.equal(anchoredCell.attendanceMerkleRoot, ZERO_HASH);
  assert.equal(anchoredCell.checkedInCount, 0);
  assert.equal(anchoredCell.noShowCount, 0);

  const merkleRoot = computeAttendanceMerkleRoot([
    { attendeeId: 'a1', attendeePubkey: ATTENDEE_PUBKEY, status: 'checked_in', paymentHash: null },
    { attendeeId: 'a2', attendeePubkey: `0x${'11'.repeat(32)}`, status: 'no_show_settled', paymentHash: null },
  ]);
  assert.notEqual(merkleRoot, ZERO_HASH);

  // zero merkle root finalization must fail
  await assert.rejects(
    client.finalizeEventProof({
      eventId: EVENT_ID,
      previousTxHash: anchor.txHash,
      attendanceMerkleRoot: ZERO_HASH,
      checkedInCount: 1,
      noShowCount: 1,
      totalDistributedShannons: '10000000000',
    }),
    /merkle root/i,
  );

  const finalize = await client.finalizeEventProof({
    eventId: EVENT_ID,
    previousTxHash: anchor.txHash,
    attendanceMerkleRoot: merkleRoot,
    checkedInCount: 1,
    noShowCount: 1,
    totalDistributedShannons: '10000000000',
  });
  assert.match(finalize.txHash, /^0x[0-9a-f]{64}$/);
  assert.notEqual(finalize.txHash, anchor.txHash);
  assert.equal(
    finalize.explorerUrl,
    `https://pudge.explorer.nervos.org/transaction/${finalize.txHash}`,
  );
  const settledCell = decodeEventCellDataHexForTest(finalize.cellDataHex);
  assert.equal(settledCell.status, 1);
  assert.equal(settledCell.attendanceMerkleRoot, merkleRoot);
  assert.equal(settledCell.checkedInCount, 1);
  assert.equal(settledCell.noShowCount, 1);
  // Immutable fields preserved
  assert.equal(settledCell.splitMode, anchoredCell.splitMode);
  assert.equal(settledCell.capacity, anchoredCell.capacity);
  assert.equal(settledCell.stakeShannons, anchoredCell.stakeShannons);
  assert.equal(settledCell.checkinCutoffMs, anchoredCell.checkinCutoffMs);
  assert.equal(settledCell.eventIdHash, anchoredCell.eventIdHash);
  assert.equal(settledCell.hostPubkeyHash, anchoredCell.hostPubkeyHash);

  // Reputation create then update
  const repCreate = await client.updateReputation({
    attendeePubkey: ATTENDEE_PUBKEY,
    attendedCount: 1,
    noShowCount: 0,
    reliabilityScore: 100,
    lastEventId: EVENT_ID,
  });
  assert.equal(repCreate.cellDataHex.length, 2 + 80 * 2);
  const repCell1 = decodeReputationCellData(repCreate.cellDataHex);
  assert.equal(repCell1.reliabilityScoreBps, 10000);
  assert.equal(repCell1.attendedCount, 1);
  assert.equal(repCell1.noShowCount, 0);
  assert.equal(repCell1.attendeePubkeyHash, sha256Hex(ATTENDEE_PUBKEY));
  assert.equal(repCell1.lastEventIdHash, sha256Hex(EVENT_ID));
  assert.equal(
    repCreate.explorerUrl,
    `https://pudge.explorer.nervos.org/transaction/${repCreate.txHash}`,
  );

  const repUpdate = await client.updateReputation({
    attendeePubkey: ATTENDEE_PUBKEY,
    attendedCount: 1,
    noShowCount: 1,
    reliabilityScore: 50,
    lastEventId: 'evt_turnup_demo_002',
  });
  assert.notEqual(repUpdate.txHash, repCreate.txHash);
  const repCell2 = decodeReputationCellData(repUpdate.cellDataHex);
  assert.equal(repCell2.reliabilityScoreBps, 5000);
  assert.equal(repCell2.attendedCount, 1);
  assert.equal(repCell2.noShowCount, 1);
  assert.equal(repCell2.lastEventIdHash, sha256Hex('evt_turnup_demo_002'));

  // Regression attempt (erasing no-show) must fail
  await assert.rejects(
    client.updateReputation({
      attendeePubkey: ATTENDEE_PUBKEY,
      attendedCount: 1,
      noShowCount: 0,
      reliabilityScore: 100,
      lastEventId: 'evt_turnup_demo_003',
    }),
    /monotonically/i,
  );

  const status = await client.getStatus();
  assert.equal(status.mode, 'offline');
  assert.equal(status.tipBlockNumber, null);
  assert.equal(status.contractDeployed, false);
  assert.equal(status.contractCodeHash, client.contractCodeHash);
  assert.equal(status.deployerAddress, null);
});

test('OfflineCkbClient rejects finalization when attendance exceeds capacity', async () => {
  const client = new OfflineCkbClient();
  const anchor = await client.anchorEvent({
    eventId: EVENT_ID,
    hostPubkey: HOST_PUBKEY,
    stakeShannons: '10000000000',
    splitMode: 'attendee_pool',
    checkinCutoffAt: 1_800_000_000_000,
    capacity: 2,
  });
  await assert.rejects(
    client.finalizeEventProof({
      eventId: EVENT_ID,
      previousTxHash: anchor.txHash,
      attendanceMerkleRoot: MERKLE_ROOT,
      checkedInCount: 2,
      noShowCount: 1,
      totalDistributedShannons: '10000000000',
    }),
    /capacity/i,
  );
});

test('OfflineCkbClient exportState/importState preserves events and reputation monotonicity across restart', async () => {
  const original = new OfflineCkbClient();
  const anchor = await original.anchorEvent({
    eventId: EVENT_ID,
    hostPubkey: HOST_PUBKEY,
    stakeShannons: '10000000000',
    splitMode: 'venue_recovery',
    checkinCutoffAt: 1_800_000_000_000,
    capacity: 25,
  });
  const repCreate = await original.updateReputation({
    attendeePubkey: ATTENDEE_PUBKEY,
    attendedCount: 2,
    noShowCount: 1,
    reliabilityScore: 67,
    lastEventId: 'evt_restart_001',
  });
  const exported = original.exportState();
  assert.equal(typeof exported, 'string');
  const parsed = JSON.parse(exported) as Record<string, unknown>;
  assert.ok(parsed.eventsByEventId && parsed.eventsByTxHash && parsed.reputationsByAttendee);

  const restored = new OfflineCkbClient();
  restored.importState(exported);

  // Previously anchored event cell can still be finalized after restart.
  const finalize = await restored.finalizeEventProof({
    eventId: EVENT_ID,
    previousTxHash: anchor.txHash,
    attendanceMerkleRoot: MERKLE_ROOT,
    checkedInCount: 1,
    noShowCount: 1,
    totalDistributedShannons: '10000000000',
  });
  const settled = decodeEventCellData(finalize.cellDataHex);
  assert.equal(settled.status, STATUS_SETTLED);
  assert.equal(settled.attendanceMerkleRoot, MERKLE_ROOT);

  // Reputation monotonicity is preserved: cannot erase the prior no-show.
  await assert.rejects(
    restored.updateReputation({
      attendeePubkey: ATTENDEE_PUBKEY,
      attendedCount: 2,
      noShowCount: 0,
      reliabilityScore: 100,
      lastEventId: 'evt_restart_002',
    }),
    /monotonically/i,
  );

  // Valid update continues from the restored reputation baseline.
  const repUpdate = await restored.updateReputation({
    attendeePubkey: ATTENDEE_PUBKEY,
    attendedCount: 3,
    noShowCount: 2,
    reliabilityScore: 60,
    lastEventId: 'evt_restart_003',
  });
  const rep = decodeReputationCellData(repUpdate.cellDataHex);
  assert.equal(rep.attendedCount, 3);
  assert.equal(rep.noShowCount, 2);
  assert.notEqual(repUpdate.txHash, repCreate.txHash);

  // Direct codec decoding verifies both anchored cell payloads.
  const decodedEvent = decodeEventCellData(anchor.cellDataHex);
  assert.equal(decodedEvent.kind, KIND_EVENT);
  assert.equal(decodedEvent.eventIdHash, sha256Hex(EVENT_ID));
  const decodedRep = decodeReputationCellData(repUpdate.cellDataHex);
  assert.equal(decodedRep.kind, KIND_REPUTATION);
  assert.equal(decodedRep.attendeePubkeyHash, sha256Hex(ATTENDEE_PUBKEY));
});

function decodeEventCellDataHexForTest(hex: string) {
  return decodeEventCellData(hexToBytes(hex));
}

test('createCkbClient picks offline mode when no key/config is present', () => {
  const saved = {
    mode: process.env.TURNUP_CKB_MODE,
    ckbMode: process.env.CKB_MODE,
    pk1: process.env.TURNUP_CKB_PRIVATE_KEY,
    pk2: process.env.CKB_TESTNET_PRIVATE_KEY,
    pk3: process.env.CKB_PRIVATE_KEY,
    pk4: process.env.TURNUP_DEPLOYER_PRIVATE_KEY,
  };
  try {
    delete process.env.TURNUP_CKB_MODE;
    delete process.env.CKB_MODE;
    delete process.env.TURNUP_CKB_PRIVATE_KEY;
    delete process.env.CKB_TESTNET_PRIVATE_KEY;
    delete process.env.CKB_PRIVATE_KEY;
    delete process.env.TURNUP_DEPLOYER_PRIVATE_KEY;
    const client = createCkbClient();
    assert.equal(client.mode, 'offline');
    assert.ok(client instanceof OfflineCkbClient);
  } finally {
    if (saved.mode !== undefined) process.env.TURNUP_CKB_MODE = saved.mode;
    if (saved.ckbMode !== undefined) process.env.CKB_MODE = saved.ckbMode;
    if (saved.pk1 !== undefined) process.env.TURNUP_CKB_PRIVATE_KEY = saved.pk1;
    if (saved.pk2 !== undefined) process.env.CKB_TESTNET_PRIVATE_KEY = saved.pk2;
    if (saved.pk3 !== undefined) process.env.CKB_PRIVATE_KEY = saved.pk3;
    if (saved.pk4 !== undefined) process.env.TURNUP_DEPLOYER_PRIVATE_KEY = saved.pk4;
  }
});

test('createCkbClient stays offline when only generic CKB_PRIVATE_KEY is set without explicit mode', async () => {
  const saved = {
    mode: process.env.TURNUP_CKB_MODE,
    ckbMode: process.env.CKB_MODE,
    pk1: process.env.TURNUP_CKB_PRIVATE_KEY,
    pk2: process.env.CKB_TESTNET_PRIVATE_KEY,
    pk3: process.env.CKB_PRIVATE_KEY,
    pk4: process.env.TURNUP_DEPLOYER_PRIVATE_KEY,
  };
  const dummyKey = `0x${'11'.repeat(32)}` as Hex;
  try {
    delete process.env.TURNUP_CKB_MODE;
    delete process.env.CKB_MODE;
    delete process.env.TURNUP_CKB_PRIVATE_KEY;
    delete process.env.TURNUP_DEPLOYER_PRIVATE_KEY;
    process.env.CKB_PRIVATE_KEY = dummyKey;
    process.env.CKB_TESTNET_PRIVATE_KEY = dummyKey;

    const offlineClient = createCkbClient();
    assert.equal(offlineClient.mode, 'offline');
    assert.ok(offlineClient instanceof OfflineCkbClient);

    // Explicit TURNUP_CKB_MODE=testnet allows falling back to generic CKB_PRIVATE_KEY.
    process.env.TURNUP_CKB_MODE = 'testnet';
    const liveClient = createCkbClient({ deploymentConfig: null, waitForConfirmationMs: 0 });
    assert.equal(liveClient.mode, 'testnet');
    assert.ok(liveClient instanceof LiveCkbClient);
    await liveClient.dispose();
  } finally {
    delete process.env.TURNUP_CKB_MODE;
    delete process.env.CKB_MODE;
    delete process.env.TURNUP_CKB_PRIVATE_KEY;
    delete process.env.CKB_TESTNET_PRIVATE_KEY;
    delete process.env.CKB_PRIVATE_KEY;
    delete process.env.TURNUP_DEPLOYER_PRIVATE_KEY;
    if (saved.mode !== undefined) process.env.TURNUP_CKB_MODE = saved.mode;
    if (saved.ckbMode !== undefined) process.env.CKB_MODE = saved.ckbMode;
    if (saved.pk1 !== undefined) process.env.TURNUP_CKB_PRIVATE_KEY = saved.pk1;
    if (saved.pk2 !== undefined) process.env.CKB_TESTNET_PRIVATE_KEY = saved.pk2;
    if (saved.pk3 !== undefined) process.env.CKB_PRIVATE_KEY = saved.pk3;
    if (saved.pk4 !== undefined) process.env.TURNUP_DEPLOYER_PRIVATE_KEY = saved.pk4;
  }
});

test('LiveCkbClient.getStatus sanitizes rpcUrl credentials, path tokens, and query params', async () => {
  const client = new LiveCkbClient({
    rpcUrl: 'https://user:supersecret@rpc.example.com:8443/v2/api-token-123?key=leakme',
    deploymentConfig: null,
    waitForConfirmationMs: 0,
  });
  try {
    (client as unknown as { client: { getTip: () => Promise<bigint> } }).client.getTip = async () => 123n;
    const status = await client.getStatus();
    assert.equal(status.rpcUrl, 'https://rpc.example.com:8443');
    assert.equal(status.tipBlockNumber, '0x7b');
  } finally {
    await client.dispose();
  }
});

test('LiveCkbClient recovers via getCellLive + findCellsByType and serializes concurrent reputation updates', async () => {
  const dummyKey = `0x${'22'.repeat(32)}` as Hex;
  const deploymentConfig = {
    network: 'testnet',
    codeHash: `0x${'33'.repeat(32)}` as Hex,
    hashType: 'data2' as const,
    depOutPoint: { txHash: `0x${'44'.repeat(32)}` as Hex, index: 0 },
  };
  const client = new LiveCkbClient({
    privateKey: dummyKey,
    deploymentConfig,
    waitForConfirmationMs: 0,
  });

  try {
    // 1. finalizeEventProof crash recovery: previousTxHash spent (getCellLive -> undefined),
    //    findCellsByType returns live STATUS_SETTLED cell with matching attendanceMerkleRoot.
    const settledTxHash = `0x${'55'.repeat(32)}` as Hex;
    const settledBytes = encodeEventCellData({
      ...sampleEventInput(),
      status: STATUS_SETTLED,
      attendanceMerkleRoot: MERKLE_ROOT,
      checkedInCount: 1,
      noShowCount: 0,
    });
    const settledHex = bytesToHex(settledBytes);

    const internal = client as unknown as {
      client: {
        getCellLive: (outPoint: unknown, withData?: boolean, includeTxPool?: boolean) => Promise<unknown>;
        findCellsByType: (script: unknown) => AsyncGenerator<{ outPoint: { txHash: Hex; index: number }; outputData: Hex }>;
      };
      submitCellTransactionSerial: (params: {
        cellDataHex: Hex;
        typeArgsHex?: Hex;
        previousOutPoint?: { txHash: Hex; index: number } | null;
      }) => Promise<{ txHash: Hex; blockNumber?: string }>;
    };

    let getCellLiveCalled = false;
    internal.client.getCellLive = async (_outPoint, withData, includeTxPool) => {
      getCellLiveCalled = true;
      assert.equal(withData, true);
      assert.equal(includeTxPool, true);
      return undefined;
    };
    internal.client.findCellsByType = async function* () {
      yield { outPoint: { txHash: settledTxHash, index: 0 }, outputData: settledHex };
    };

    const recovered = await client.finalizeEventProof({
      eventId: EVENT_ID,
      previousTxHash: `0x${'66'.repeat(32)}` as Hex,
      attendanceMerkleRoot: MERKLE_ROOT,
      checkedInCount: 1,
      noShowCount: 0,
      totalDistributedShannons: '10000000000',
    });
    assert.equal(getCellLiveCalled, true);
    assert.equal(recovered.txHash, settledTxHash);
    assert.equal(recovered.cellDataHex, settledHex);

    // 2. updateReputation crash recovery + concurrency serialization:
    //    spent previousTxHash -> getCellLive undefined -> findCellsByType finds live txA,
    //    then two concurrent updates serialize so update2 consumes update1's txHash!
    const liveRepTxHash = `0x${'77'.repeat(32)}` as Hex;
    const liveRepHex = bytesToHex(
      encodeReputationCellData({
        reliabilityScoreBps: 10000,
        attendeePubkeyHash: sha256Hex(ATTENDEE_PUBKEY),
        attendedCount: 1,
        noShowCount: 0,
        lastEventIdHash: sha256Hex('evt_prev'),
      }),
    );
    internal.client.findCellsByType = async function* () {
      yield { outPoint: { txHash: liveRepTxHash, index: 0 }, outputData: liveRepHex };
    };

    const seenPreviousOutPoints: Array<Hex | null> = [];
    let submitCount = 0;
    internal.submitCellTransactionSerial = async (params) => {
      seenPreviousOutPoints.push(params.previousOutPoint?.txHash ?? null);
      submitCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      const txHash = `0x${(submitCount === 1 ? '88' : '99').repeat(32)}` as Hex;
      return { txHash };
    };

    const [rep1, rep2] = await Promise.all([
      client.updateReputation({
        attendeePubkey: ATTENDEE_PUBKEY,
        attendedCount: 2,
        noShowCount: 0,
        reliabilityScore: 100,
        lastEventId: 'evt_concurrent_1',
        previousTxHash: `0x${'aa'.repeat(32)}` as Hex,
      }),
      client.updateReputation({
        attendeePubkey: ATTENDEE_PUBKEY,
        attendedCount: 3,
        noShowCount: 0,
        reliabilityScore: 100,
        lastEventId: 'evt_concurrent_2',
        previousTxHash: `0x${'aa'.repeat(32)}` as Hex,
      }),
    ]);

    assert.equal(rep1.txHash, `0x${'88'.repeat(32)}`);
    assert.equal(rep2.txHash, `0x${'99'.repeat(32)}`);
    assert.deepEqual(seenPreviousOutPoints, [liveRepTxHash, rep1.txHash]);
  } finally {
    await client.dispose();
  }
});

test('LiveCkbClient getStatus queries real CKB Testnet RPC tip block number (read-only)', async (t) => {
  const client = new LiveCkbClient({
    deploymentConfig: null,
    waitForConfirmationMs: 0,
  });
  try {
    const status = await client.getStatus();
    assert.equal(status.mode, 'testnet');
    assert.match(status.rpcUrl, /^https?:\/\//);
    assert.equal(status.contractDeployed, false);
    assert.match(status.contractCodeHash, /^0x[0-9a-f]{64}$/);
    assert.equal(status.deployerAddress, null);
    assert.ok(
      status.tipBlockNumber !== null && /^0x[0-9a-f]+$/.test(status.tipBlockNumber),
      `Expected real hex tip block number, got ${String(status.tipBlockNumber)}`,
    );
    assert.ok(BigInt(status.tipBlockNumber) > 0n);
  } catch (error) {
    const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : String(error);
    const causeCode = (error as { cause?: { code?: string }; code?: string })?.cause?.code;
    const offlinePattern =
      /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|socket|abort/i;
    if (
      offlinePattern.test(message) ||
      (causeCode && /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN/.test(causeCode))
    ) {
      t.skip('Network unavailable; skipping live CKB Testnet RPC status check');
      return;
    }
    throw error;
  } finally {
    await client.dispose();
  }
});
