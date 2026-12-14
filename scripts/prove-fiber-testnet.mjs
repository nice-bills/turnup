#!/usr/bin/env node
// Proof 2: Fund 5 local fnn v0.10.1 nodes on CKB Testnet (4 separate cells for Hub + 1 cell each for Host/Alice/Bob/Charlie),
// open 4 live Testnet Fiber channels, and execute:
//   (a) Real funded Hold Invoice: Alice pays -> Received -> cancel_invoice ($0 fee!) -> balance restored!
//   (b) Real funded Hold Invoice: Bob pays -> Received -> settle_invoice(preimage) -> Hub sends keysend payout with custom_records to Alice!

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ccc } from '../packages/ckb/dist/src/index.js';
import { SHANNONS_PER_CKB } from '../packages/shared/dist/src/index.js';
import { FiberRpcClient, LiveFiberEngine } from '../packages/fiber/dist/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEY_PATH = path.join(ROOT, 'data/deployer.key');
const NODES_CONFIG_PATH = path.join(ROOT, 'nodes.testnet.json');

const privateKey = fs.readFileSync(KEY_PATH, 'utf8').trim();
const NODE_DEFS = [
  { id: 'hub', port: 18227 },
  { id: 'host', port: 18228 },
  { id: 'alice', port: 18229 },
  { id: 'bob', port: 18230 },
  { id: 'charlie', port: 18231 },
];

async function fundNodesFromDeployer(nodeLocks) {
  const owner = ccc.ClientPublicTestnet.open({ urls: ['https://testnet.ckbapp.dev/'] });
  try {
    const client = owner.value;
    const signer = new ccc.SignerCkbPrivateKey(client, privateKey);

    const outputs = [];
    const outputsData = [];
    // Hub gets 4 separate 600 CKB cells (zero UTXO contention for 4 channels!)
    // Each peer gets 1 cell of 600 CKB (500 CKB channel + fees)
    const hubLock = nodeLocks.get('hub');
    const hubCells = await client.getBalanceSingle(hubLock);
    console.log(`Current Hub on-chain balance: ${Number(hubCells) / 1e8} CKB`);
    if (hubCells < 2200n * SHANNONS_PER_CKB) {
      for (let i = 0; i < 4; i++) {
        outputs.push({ lock: hubLock, capacity: 600n * SHANNONS_PER_CKB });
        outputsData.push('0x');
      }
    }
    for (const id of ['host', 'alice', 'bob', 'charlie']) {
      const lock = nodeLocks.get(id);
      const bal = await client.getBalanceSingle(lock);
      console.log(`Current ${id} on-chain balance: ${Number(bal) / 1e8} CKB`);
      if (bal < 520n * SHANNONS_PER_CKB) {
        outputs.push({ lock, capacity: 600n * SHANNONS_PER_CKB });
        outputsData.push('0x');
      }
    }

    if (outputs.length === 0) {
      console.log('All 5 Fiber nodes already have sufficient Testnet CKB!');
      return;
    }

    console.log(`Funding ${outputs.length} UTXO cells across Fiber nodes in 1 Testnet tx...`);
    const tx = ccc.Transaction.from({ outputs, outputsData });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);
    const txHash = ccc.hexFrom(await signer.sendTransaction(tx));
    console.log(`Cluster Funding TX: https://pudge.explorer.nervos.org/transaction/${txHash}`);
    console.log('Waiting for funding tx confirmation...');
    await client.waitTransaction(txHash, 0, 90_000, 3000);
    console.log('Funding TX confirmed on CKB Testnet!');
  } finally {
    await owner.dispose();
  }
}

async function main() {
  console.log('[1/4] Starting 5-node fnn v0.10.1 cluster on CKB Testnet...');
  execFileSync('bash', [path.join(ROOT, 'packages/fiber/scripts/cluster.sh'), 'start'], {
    stdio: 'inherit',
  });

  const nodeLocks = new Map();
  let hubReadyCount = 0;
  for (const def of NODE_DEFS) {
    const rpc = new FiberRpcClient(`http://127.0.0.1:${def.port}`);
    const info = await rpc.nodeInfo();
    const s = info.default_funding_lock_script;
    if (!s) throw new Error(`${def.id} returned no default_funding_lock_script`);
    nodeLocks.set(def.id, new ccc.Script(s.code_hash, s.hash_type, s.args));
    if (def.id === 'hub') {
      const ch = await rpc.listChannels({ include_closed: false });
      hubReadyCount = (ch.channels ?? []).filter(
        (c) => (typeof c.state === 'string' ? c.state : c.state?.state_name) === 'ChannelReady',
      ).length;
    }
  }

  if (hubReadyCount >= 4) {
    console.log(`\n[2/4] Hub already has ${hubReadyCount} ChannelReady channels; skipping Testnet re-funding.`);
  } else {
    console.log('\n[2/4] Ensuring all 5 Fiber nodes are funded on CKB Testnet...');
    await fundNodesFromDeployer(nodeLocks);
  }

  console.log('\n[3/4] Connecting peers & opening 4 live Testnet Fiber channels...');
  execFileSync('node', [path.join(ROOT, 'packages/fiber/scripts/setup-channels.mjs')], {
    stdio: 'inherit',
    env: { ...process.env, TURNUP_CHANNEL_CKB: '500', TURNUP_AUTO_ACCEPT_CKB: '500' },
  });
  await new Promise((r) => setTimeout(r, 3000));

  console.log('\n[4/4] Running LIVE funded Hold Invoice cancel + settle + keysend split proof...');
  const engine = new LiveFiberEngine(NODES_CONFIG_PATH);
  const participants = engine.getParticipants();
  const alice = participants.find((p) => p.id === 'alice');
  const bob = participants.find((p) => p.id === 'bob');

  const snap0 = await engine.getClusterSnapshot();
  const aliceBal0 = BigInt(snap0.find((n) => n.nodeId === 'alice').localBalanceShannons);
  const bobBal0 = BigInt(snap0.find((n) => n.nodeId === 'bob').localBalanceShannons);
  console.log(`Initial channel balances -> Alice: ${Number(aliceBal0) / 1e8} CKB, Bob: ${Number(bobBal0) / 1e8} CKB`);

  const stake = (10n * SHANNONS_PER_CKB).toString();

  // (A) Alice RSVPs -> pays Hold Invoice -> Received -> Check-in cancels at $0 fee!
  const holdA = await engine.createHoldInvoice({
    amountShannons: stake,
    description: 'Live Testnet Check-In Cancel Proof',
  });
  const payA = await engine.payHoldInvoiceFromNode({
    payerNodeId: 'alice',
    invoiceAddress: holdA.invoiceAddress,
    paymentHash: holdA.paymentHash,
  });
  console.log(`Alice Hold Invoice paid -> status=${payA.status} (TLC LOCKED!)`);
  if (payA.status !== 'Received') throw new Error(`Expected Received, got ${payA.status}`);

  const cancelA = await engine.cancelHoldInvoice(holdA.paymentHash);
  console.log(`Alice Check-in Cancel -> status=${cancelA.status}, latency=${cancelA.latencyMs}ms ($0 fee!)`);

  // Wait briefly for channel TLC rollback propagation
  await new Promise((r) => setTimeout(r, 1500));
  const snapAfterCancel = await engine.getClusterSnapshot();
  const aliceBalAfterCancel = BigInt(snapAfterCancel.find((n) => n.nodeId === 'alice').localBalanceShannons);
  console.log(`Alice balance after $0 cancel: ${Number(aliceBalAfterCancel) / 1e8} CKB (delta=${Number(aliceBalAfterCancel - aliceBal0) / 1e8} CKB)`);
  if (aliceBalAfterCancel !== aliceBal0) {
    throw new Error(`Expected exact 0-fee rollback for Alice: ${aliceBal0} vs ${aliceBalAfterCancel}`);
  }

  // (B) Bob RSVPs -> pays Hold Invoice -> Received -> No-Show Settle -> Hub keysends payout to Alice!
  const holdB = await engine.createHoldInvoice({
    amountShannons: stake,
    description: 'Live Testnet No-Show Settle Proof',
  });
  const payB = await engine.payHoldInvoiceFromNode({
    payerNodeId: 'bob',
    invoiceAddress: holdB.invoiceAddress,
    paymentHash: holdB.paymentHash,
  });
  console.log(`Bob Hold Invoice paid -> status=${payB.status} (TLC LOCKED!)`);
  if (payB.status !== 'Received') throw new Error(`Expected Received, got ${payB.status}`);

  const settleB = await engine.settleHoldInvoice({
    paymentHash: holdB.paymentHash,
    paymentPreimage: holdB.paymentPreimage,
  });
  console.log(`Bob No-Show Settled -> status=${settleB.status}, latency=${settleB.latencyMs}ms`);

  const payout = await engine.sendPayout({
    targetPubkey: alice.pubkey,
    amountShannons: stake,
    customRecords: { '0x1': 'turnup', '0x2': 'live_testnet_proof', '0x3': 'attendee_reward' },
  });
  console.log(`Hub -> Alice Keysend Payout -> status=${payout.status}, fee=${payout.feeShannons}, latency=${payout.latencyMs}ms, hash=${payout.paymentHash}`);
  if (payout.status !== 'Success') throw new Error(`Keysend payout failed: ${payout.failedError}`);

  await new Promise((r) => setTimeout(r, 1500));
  const snapFinal = await engine.getClusterSnapshot();
  const aliceFinal = BigInt(snapFinal.find((n) => n.nodeId === 'alice').localBalanceShannons);
  const bobFinal = BigInt(snapFinal.find((n) => n.nodeId === 'bob').localBalanceShannons);
  console.log(`Final channel balances -> Alice: ${Number(aliceFinal) / 1e8} CKB (+${Number(aliceFinal - aliceBal0) / 1e8} CKB), Bob: ${Number(bobFinal) / 1e8} CKB (${Number(bobFinal - bobBal0) / 1e8} CKB)`);

  console.log('\nALL LIVE FUNDED FIBER TESTNET PROOFS PASSED!');
}

main().catch((err) => {
  console.error('Live Fiber Testnet proof failed:', err);
  process.exit(1);
});
