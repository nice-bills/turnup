#!/usr/bin/env node
// Proof 1: Deploy turnup-registry RISC-V ELF on public CKB Testnet and execute
// real CKB-VM transactions: anchorEvent -> finalizeEventProof -> updateReputation (x2 + restart C11 recovery).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAttendanceMerkleRoot, randomHex32 } from '../packages/shared/dist/src/index.js';
import {
  ccc,
  LiveCkbClient,
  deployRegistryContract,
  loadDeploymentConfig,
} from '../packages/ckb/dist/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEY_PATH = path.join(ROOT, 'data/deployer.key');
const DEPLOY_PATH = path.join(ROOT, 'packages/ckb/deployment.testnet.json');

const privateKey = fs.readFileSync(KEY_PATH, 'utf8').trim();

async function waitForBalance(minCkb = 6500, timeoutMs = 90_000) {
  const owner = ccc.ClientPublicTestnet.open({ urls: ['https://testnet.ckbapp.dev/'] });
  try {
    const signer = new ccc.SignerCkbPrivateKey(owner.value, privateKey);
    const addr = await signer.getRecommendedAddress();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const bal = Number(await signer.getBalance()) / 1e8;
      if (bal >= minCkb) {
        console.log(`Deployer ${addr} balance: ${bal.toFixed(2)} CKB`);
        return bal;
      }
      console.log(`Waiting for Testnet faucet confirmation... balance=${bal.toFixed(2)} CKB`);
      await new Promise((r) => setTimeout(r, 4000));
    }
    throw new Error(`Timed out waiting for >= ${minCkb} CKB on ${addr}`);
  } finally {
    await owner.dispose();
  }
}

async function main() {
  await waitForBalance(6500);

  let deployment = loadDeploymentConfig(DEPLOY_PATH);
  if (!deployment) {
    console.log('\n[1/4] Deploying 5.4 KB RISC-V turnup-registry contract to CKB Testnet...');
    deployment = await deployRegistryContract({
      privateKey,
      outputPath: DEPLOY_PATH,
      waitForConfirmationMs: 90_000,
    });
    console.log('Deployed codeHash:', deployment.codeHash);
    console.log('Deploy TX:', deployment.explorerUrl);
  } else {
    console.log('\n[1/4] Using existing Testnet deployment:', deployment.codeHash, deployment.explorerUrl);
  }

  const client1 = new LiveCkbClient({
    privateKey,
    deploymentConfig: deployment,
    waitForConfirmationMs: 90_000,
  });

  try {
    const eventId = `evt_live_${Date.now()}`;
    const hostPubkey = '0x02' + '11'.repeat(32);
    const alicePubkey = '0x02' + randomHex32().slice(2);

    console.log('\n[2/4] Anchoring Event Commitment Cell in CKB-VM...');
    const anchor = await client1.anchorEvent({
      eventId,
      hostPubkey,
      stakeShannons: '10000000000',
      splitMode: 'attendee_pool',
      checkinCutoffAt: Date.now() + 3600_000,
      capacity: 10,
    });
    console.log('Event Anchor TX:', anchor.explorerUrl, 'block:', anchor.blockNumber ?? 'pending');

    console.log('\n[3/4] Finalizing Event Proof Cell (Open -> Settled) in CKB-VM...');
    const merkleRoot = computeAttendanceMerkleRoot([
      { rsvpId: 'rsvp_1', attendeeId: 'alice', attendeePubkey: alicePubkey, status: 'checked_in', paymentHash: null },
    ]);
    const finalized = await client1.finalizeEventProof({
      eventId,
      previousTxHash: anchor.txHash,
      attendanceMerkleRoot: merkleRoot,
      checkedInCount: 1,
      noShowCount: 0,
      totalDistributedShannons: '10000000000',
    });
    console.log('Event Finalize TX:', finalized.explorerUrl, 'block:', finalized.blockNumber ?? 'pending');

    console.log('\n[4/4] Creating Reputation Cell + Restarting LiveCkbClient for C11 on-chain update...');
    const rep1 = await client1.updateReputation({
      attendeePubkey: alicePubkey,
      attendedCount: 1,
      noShowCount: 0,
      reliabilityScore: 100,
      lastEventId: eventId,
    });
    console.log('Reputation Create TX:', rep1.explorerUrl, 'block:', rep1.blockNumber ?? 'pending');

    // Fresh client with empty memory proves C11 outpoint recovery + monotonic update in CKB-VM!
    const client2 = new LiveCkbClient({
      privateKey,
      deploymentConfig: deployment,
      waitForConfirmationMs: 90_000,
    });
    try {
      const rep2 = await client2.updateReputation({
        attendeePubkey: alicePubkey,
        attendedCount: 2,
        noShowCount: 0,
        reliabilityScore: 100,
        lastEventId: `${eventId}_2`,
        previousTxHash: rep1.txHash,
      });
      console.log('Reputation Update TX (post-restart C11):', rep2.explorerUrl, 'block:', rep2.blockNumber ?? 'pending');
    } finally {
      await client2.dispose();
    }

    console.log('\nALL LIVE CKB-VM TESTNET PROOFS PASSED!');
  } finally {
    await client1.dispose();
  }
}

main().catch((err) => {
  console.error('CKB Testnet proof failed:', err);
  process.exit(1);
});
