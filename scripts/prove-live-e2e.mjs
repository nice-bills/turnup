#!/usr/bin/env node
// Full End-to-End LIVE Proof:
// Boots the real @turnup/server HTTP+SSE server connected simultaneously to:
//   - Live 5-node funded fnn v0.10.1 Fiber cluster (nodes.testnet.json)
//   - Live public CKB Testnet (turnup-registry RISC-V Type Script + data/deployer.key)
//   - Real SQLite WAL database
//
// Proves over real HTTP endpoints:
//   Flow A (attendee_pool): create + CKB anchor -> Alice & Bob live Fiber holds + Charlie waitlist ->
//     rotating QR check-in for Alice ($0 Fiber cancel) -> settle Bob no-show ->
//     real Fiber keysend payout to Alice -> real CKB Reputation updates (Alice & Bob) ->
//     real CKB Event finalize (Open -> Settled + Merkle root) -> Merkle proof verification.
//   Flow B (sponsor_boosted): create + CKB anchor -> live Fiber standard invoice sponsor funding ->
//     Charlie RSVP (cap 1) + Alice waitlist -> Charlie early cancel ($0 Fiber cancel + Alice auto-promoted).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SHANNONS_PER_CKB, verifyAttendanceMerkleProof } from '../packages/shared/dist/src/index.js';
import { createTurnupRuntime } from '../packages/server/dist/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEY_PATH = path.join(ROOT, 'data/deployer.key');
const NODES_CONFIG_PATH = path.join(ROOT, 'nodes.testnet.json');
const DEPLOYMENT_PATH = path.join(ROOT, 'packages/ckb/deployment.testnet.json');

const ADMIN_TOKEN = 'live-e2e-admin-token-001';

async function api(baseUrl, method, route, { body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${route} HTTP ${res.status}: non-JSON response: ${text.slice(0, 300)}`);
  }
  if (!res.ok) {
    throw new Error(
      `${method} ${route} failed (${res.status}): ${JSON.stringify(json)}`,
    );
  }
  return json;
}

async function main() {
  const privateKey = fs.readFileSync(KEY_PATH, 'utf8').trim();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnup-live-e2e-'));
  const dbPath = path.join(tmpDir, 'turnup-live-e2e.db');

  console.log('[1/6] Booting 5-node funded fnn v0.10.1 Testnet cluster...');
  execFileSync('bash', [path.join(ROOT, 'packages/fiber/scripts/cluster.sh'), 'start'], {
    stdio: 'inherit',
  });
  execFileSync('node', [path.join(ROOT, 'packages/fiber/scripts/setup-channels.mjs')], {
    stdio: 'inherit',
    env: { ...process.env, TURNUP_CHANNEL_CKB: '500', TURNUP_AUTO_ACCEPT_CKB: '500' },
  });
  // Allow gossip announcements to settle across peers.
  await new Promise((r) => setTimeout(r, 3000));

  process.env.TURNUP_DEMO_MODE = '1';
  process.env.TURNUP_ADMIN_TOKEN = ADMIN_TOKEN;

  const runtime = createTurnupRuntime({
    dbPath,
    fiberConfigPath: NODES_CONFIG_PATH,
    ckbOptions: {
      mode: 'testnet',
      privateKey,
      deploymentConfigPath: DEPLOYMENT_PATH,
      waitForConfirmationMs: 60_000,
    },
    httpOptions: {
      demoMode: true,
      adminToken: ADMIN_TOKEN,
    },
  });

  await new Promise((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
  const addr = runtime.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  console.log(`\n[2/6] Live @turnup/server listening at ${baseUrl}`);

  try {
    const health = await api(baseUrl, 'GET', '/api/health');
    console.log('Health:', JSON.stringify(health));
    assert.equal(health.fiberMode, 'live');
    assert.equal(health.ckbMode, 'testnet');

    const inspector = await api(baseUrl, 'GET', '/api/inspector');
    assert.equal(inspector.ckb.contractDeployed, true, 'turnup-registry must be deployed on Testnet');
    const participants = inspector.participants;
    const hostNode = participants.find((p) => p.id === 'host');
    const aliceNode = participants.find((p) => p.id === 'alice');
    const bobNode = participants.find((p) => p.id === 'bob');
    const charlieNode = participants.find((p) => p.id === 'charlie');
    assert.ok(hostNode && aliceNode && bobNode && charlieNode, 'All 4 peer nodes must appear');

    const snapBefore = inspector.cluster;
    const aliceBal0 = BigInt(snapBefore.find((n) => n.nodeId === 'alice').localBalanceShannons);
    const bobBal0 = BigInt(snapBefore.find((n) => n.nodeId === 'bob').localBalanceShannons);
    console.log(`Initial live Fiber balances -> Alice=${Number(aliceBal0) / 1e8} CKB, Bob=${Number(bobBal0) / 1e8} CKB`);

    // =========================================================================
    // FLOW A: Full attendee_pool lifecycle (real Fiber + real CKB Testnet)
    // =========================================================================
    console.log('\n[3/6] Flow A: Create event (anchors real CKB Event Cell on Testnet)...');
    const now = Date.now();
    const stakeShannons = (5n * SHANNONS_PER_CKB).toString(); // 5 CKB
    const createdA = await api(baseUrl, 'POST', '/api/events', {
      body: {
        title: `Turnup Live E2E Meetup ${now}`,
        description: 'End-to-end live Fiber + CKB Testnet proof event',
        venue: 'Fiber Testnet Hall',
        hostId: hostNode.id,
        hostName: hostNode.name,
        hostPubkey: hostNode.pubkey,
        capacity: 2,
        stakeShannons,
        splitMode: 'attendee_pool',
        startsAt: now + 10_000,
        checkinCutoffAt: now + 600_000,
        earlyCancelDeadlineAt: now + 300_000,
      },
    });
    const eventA = createdA.event;
    const hostTokenA = createdA.hostToken;
    const kioskTokenA = createdA.kioskToken;
    assert.ok(eventA.ckbCreateTxHash, 'Event must be anchored on real CKB Testnet');
    console.log(`Event A created (${eventA.id}), CKB Anchor TX: https://pudge.explorer.nervos.org/transaction/${eventA.ckbCreateTxHash}`);

    console.log('\n[4/6] Flow A: Alice & Bob lock real Fiber Hold Invoices, Charlie waitlists, Alice checks in ($0 cancel)...');
    const rsvpAlice = await api(baseUrl, 'POST', `/api/events/${eventA.id}/rsvp`, {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      body: {
        attendeeId: aliceNode.id,
        attendeeName: aliceNode.name,
        attendeePubkey: aliceNode.pubkey,
        attendeeCkbAddress: aliceNode.ckbAddress,
        autoPayFromNodeId: 'alice',
      },
    });
    assert.equal(rsvpAlice.rsvp.status, 'held', 'Alice hold must lock live on Fiber');
    assert.equal(rsvpAlice.rsvp.invoiceStatus, 'Received');
    console.log(`Alice RSVP held (paymentHash=${rsvpAlice.rsvp.paymentHash})`);

    const rsvpBob = await api(baseUrl, 'POST', `/api/events/${eventA.id}/rsvp`, {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      body: {
        attendeeId: bobNode.id,
        attendeeName: bobNode.name,
        attendeePubkey: bobNode.pubkey,
        attendeeCkbAddress: bobNode.ckbAddress,
        autoPayFromNodeId: 'bob',
      },
    });
    assert.equal(rsvpBob.rsvp.status, 'held', 'Bob hold must lock live on Fiber');
    assert.equal(rsvpBob.rsvp.invoiceStatus, 'Received');
    console.log(`Bob RSVP held (paymentHash=${rsvpBob.rsvp.paymentHash})`);

    const rsvpCharlie = await api(baseUrl, 'POST', `/api/events/${eventA.id}/rsvp`, {
      body: {
        attendeeId: charlieNode.id,
        attendeeName: charlieNode.name,
        attendeePubkey: charlieNode.pubkey,
        attendeeCkbAddress: charlieNode.ckbAddress,
      },
    });
    assert.equal(rsvpCharlie.rsvp.status, 'waitlisted', 'Charlie must be waitlisted at capacity 2');
    console.log(`Charlie waitlisted (pos=${rsvpCharlie.rsvp.waitlistPosition})`);

    // Alice scans live rotating QR -> $0 Fiber hold cancel!
    const qrA = await api(baseUrl, 'GET', `/api/events/${eventA.id}/qr`, {
      headers: { 'x-kiosk-token': kioskTokenA },
    });
    const checkinAlice = await api(baseUrl, 'POST', `/api/events/${eventA.id}/checkin`, {
      headers: { 'x-rsvp-secret': rsvpAlice.rsvpSecret },
      body: {
        rsvpId: rsvpAlice.rsvp.id,
        qrToken: qrA.qr.token,
      },
    });
    assert.equal(checkinAlice.rsvp.status, 'checked_in');
    assert.equal(checkinAlice.rsvp.invoiceStatus, 'Cancelled');
    console.log(`Alice checked in via rotating QR -> Hold cancelled at $0 fee!`);

    // Advance demo clock past cutoff and settle Flow A!
    console.log('\n[5/6] Flow A: Advance past cutoff -> Settle Bob no-show -> Keysend Alice -> CKB Reputation + Event Finalize...');
    await api(baseUrl, 'POST', '/api/admin/clock', {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      body: { offsetMs: 700_000 },
    });

    const settledA = await api(baseUrl, 'POST', `/api/events/${eventA.id}/settle`, {
      headers: { 'x-host-token': hostTokenA },
      body: {},
    });
    assert.equal(settledA.event.status, 'settled', 'Event A must reach settled');
    assert.ok(settledA.event.ckbSettleTxHash, 'Event A must have live CKB finalize proof tx');
    assert.ok(settledA.event.attendanceMerkleRoot, 'Event A must have Merkle root');
    assert.equal(settledA.payouts.length, 1, 'Alice should receive 1 attendee_reward payout');
    assert.equal(settledA.payouts[0].status, 'success', `Payout must succeed, got ${JSON.stringify(settledA.payouts[0])}`);
    assert.equal(settledA.payouts[0].amountShannons, stakeShannons);
    console.log(`Event A settled! Payout=${settledA.payouts[0].paymentHash} (${settledA.payouts[0].latencyMs}ms)`);
    console.log(`Event A CKB Finalize TX: https://pudge.explorer.nervos.org/transaction/${settledA.event.ckbSettleTxHash}`);

    // Verify Merkle inclusion proof matches root
    const proofAlice = await api(baseUrl, 'GET', `/api/events/${eventA.id}/proof/${rsvpAlice.rsvp.id}`);
    assert.equal(verifyAttendanceMerkleProof(proofAlice.proof), true);
    assert.equal(proofAlice.proof.root, settledA.event.attendanceMerkleRoot);
    console.log(`Alice Merkle inclusion proof verified! leaf=${proofAlice.proof.leafHash}`);

    // Verify both Alice & Bob received real on-chain CKB Reputation TXs
    const repAlice = (await api(baseUrl, 'GET', `/api/reputation/${aliceNode.pubkey}`)).reputation;
    const repBob = (await api(baseUrl, 'GET', `/api/reputation/${bobNode.pubkey}`)).reputation;
    assert.ok(repAlice.ckbReputationTxHash, 'Alice must have live CKB Reputation tx');
    assert.ok(repBob.ckbReputationTxHash, 'Bob must have live CKB Reputation tx');
    console.log(`Alice CKB Reputation TX: https://pudge.explorer.nervos.org/transaction/${repAlice.ckbReputationTxHash}`);
    console.log(`Bob   CKB Reputation TX: https://pudge.explorer.nervos.org/transaction/${repBob.ckbReputationTxHash}`);

    // Wait briefly for Fiber channel balance propagation and verify exact deltas
    await new Promise((r) => setTimeout(r, 1500));
    const inspAfterA = await api(baseUrl, 'GET', '/api/inspector');
    const aliceBal1 = BigInt(inspAfterA.cluster.find((n) => n.nodeId === 'alice').localBalanceShannons);
    const bobBal1 = BigInt(inspAfterA.cluster.find((n) => n.nodeId === 'bob').localBalanceShannons);
    console.log(`Balances after Flow A -> Alice=${Number(aliceBal1) / 1e8} CKB (+${Number(aliceBal1 - aliceBal0) / 1e8}), Bob=${Number(bobBal1) / 1e8} CKB (${Number(bobBal1 - bobBal0) / 1e8})`);
    assert.equal(aliceBal1 - aliceBal0, BigInt(stakeShannons), 'Alice must gain exact 5 CKB net');
    assert.equal(bobBal0 - bobBal1, BigInt(stakeShannons), 'Bob must forfeit exact 5 CKB net');

    // =========================================================================
    // FLOW B: sponsor_boosted standard invoice + early cancel waitlist promote
    // =========================================================================
    console.log('\n[6/6] Flow B: Sponsor-boosted live standard invoice + early cancel auto-promote...');
    await api(baseUrl, 'POST', '/api/admin/clock', {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      body: { offsetMs: 0 },
    });
    const nowB = Date.now();
    const sponsorPool = (5n * SHANNONS_PER_CKB).toString();
    const createdB = await api(baseUrl, 'POST', '/api/events', {
      body: {
        title: `Turnup Sponsor Live E2E ${nowB}`,
        description: 'Live sponsor standard invoice + waitlist promote proof',
        venue: 'Sponsor Lounge',
        hostId: hostNode.id,
        hostName: hostNode.name,
        hostPubkey: hostNode.pubkey,
        capacity: 1,
        stakeShannons,
        splitMode: 'sponsor_boosted',
        sponsorPoolShannons: sponsorPool,
        startsAt: nowB + 600_000,
        checkinCutoffAt: nowB + 1_200_000,
        earlyCancelDeadlineAt: nowB + 300_000,
      },
    });
    const eventB = createdB.event;
    const hostTokenB = createdB.hostToken;
    assert.ok(eventB.sponsorInvoiceAddress, 'sponsor_boosted must create live standard Fiber invoice');
    console.log(`Event B created (${eventB.id}), sponsor invoice created, CKB Anchor TX: https://pudge.explorer.nervos.org/transaction/${eventB.ckbCreateTxHash}`);

    const fundedB = await api(baseUrl, 'POST', `/api/events/${eventB.id}/sponsor/fund`, {
      headers: {
        'x-host-token': hostTokenB,
        'x-admin-token': ADMIN_TOKEN,
      },
      body: { payerNodeId: 'host' },
    });
    assert.equal(fundedB.event.sponsorFundedShannons, sponsorPool, 'Sponsor pool must be verified paid live on Fiber');
    console.log(`Sponsor pool funded live on Fiber (${Number(sponsorPool) / 1e8} CKB)!`);

    // Charlie takes seat #1 (live Hold), Alice joins waitlist #1
    const rsvpCharlieB = await api(baseUrl, 'POST', `/api/events/${eventB.id}/rsvp`, {
      headers: { 'x-admin-token': ADMIN_TOKEN },
      body: {
        attendeeId: charlieNode.id,
        attendeeName: charlieNode.name,
        attendeePubkey: charlieNode.pubkey,
        attendeeCkbAddress: charlieNode.ckbAddress,
        autoPayFromNodeId: 'charlie',
      },
    });
    assert.equal(rsvpCharlieB.rsvp.status, 'held');

    const rsvpAliceB = await api(baseUrl, 'POST', `/api/events/${eventB.id}/rsvp`, {
      headers: { 'x-identity-token': rsvpAlice.identityToken },
      body: {
        attendeeId: aliceNode.id,
        attendeeName: aliceNode.name,
        attendeePubkey: aliceNode.pubkey,
        attendeeCkbAddress: aliceNode.ckbAddress,
      },
    });
    assert.equal(rsvpAliceB.rsvp.status, 'waitlisted');

    // Charlie cancels early -> $0 Fiber hold cancel + Alice auto-promoted with live Hold Invoice!
    const cancelledB = await api(baseUrl, 'POST', `/api/rsvps/${rsvpCharlieB.rsvp.id}/cancel`, {
      headers: { 'x-rsvp-secret': rsvpCharlieB.rsvpSecret },
      body: {},
    });
    assert.equal(cancelledB.rsvp.status, 'cancelled_early');
    assert.equal(cancelledB.rsvp.invoiceStatus, 'Cancelled');
    assert.ok(cancelledB.promoted, 'Alice must be auto-promoted from waitlist');
    assert.equal(cancelledB.promoted.status, 'pending_hold');
    assert.ok(cancelledB.promoted.invoiceAddress, 'Promoted Alice must receive live Fiber Hold Invoice');
    console.log(`Charlie early cancel -> $0 Fiber rollback + Alice auto-promoted to pending_hold!`);

    console.log('\n===============================================================');
    console.log('100% LIVE SERVER + TESTNET FIBER + TESTNET CKB E2E PASSED!');
    console.log('===============================================================');
  } finally {
    await runtime.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    execFileSync('bash', [path.join(ROOT, 'packages/fiber/scripts/cluster.sh'), 'stop'], {
      stdio: 'inherit',
    });
  }
}

main().catch((err) => {
  console.error('\nLIVE E2E FAILED:', err);
  try {
    execFileSync('bash', [path.join(ROOT, 'packages/fiber/scripts/cluster.sh'), 'stop'], {
      stdio: 'inherit',
    });
  } catch {
    // ignore cleanup error
  }
  process.exit(1);
});
