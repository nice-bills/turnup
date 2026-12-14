#!/usr/bin/env node
// Connect host/alice/bob/charlie to hub, verify CKB Testnet balances,
// open dual-funded Fiber channels, wait for ChannelReady, and write
// nodes.testnet.json compatible with LiveFiberEngine.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_DIR = path.resolve(__dirname, '..');
const ROOT_DIR = path.resolve(PKG_DIR, '../..');

const CKB_RPC_URL = process.env.CKB_RPC_URL ?? 'https://testnet.ckbapp.dev/';
const OUT_FILE =
  process.env.TURNUP_FIBER_CONFIG_OUT ??
  path.resolve(ROOT_DIR, 'nodes.testnet.json');
const FNN_DATA_DIR =
  process.env.TURNUP_FNN_DATA_DIR ?? path.resolve(ROOT_DIR, 'data/fnn');
const CHANNEL_CKB = Number(process.env.TURNUP_CHANNEL_CKB ?? '500');
const AUTO_ACCEPT_CKB = Number(process.env.TURNUP_AUTO_ACCEPT_CKB ?? '500');
const FEE_BUFFER_CKB = Number(process.env.TURNUP_FEE_BUFFER_CKB ?? '5');
const READY_TIMEOUT_SECONDS = Number(
  process.env.CHANNEL_READY_TIMEOUT_SECONDS ?? '300',
);
const SKIP_BALANCE_CHECK = process.env.SKIP_BALANCE_CHECK === '1';

const SHANNONS_PER_CKB = 100_000_000n;
const CHANNEL_SHANNONS = BigInt(Math.round(CHANNEL_CKB)) * SHANNONS_PER_CKB;
const AUTO_ACCEPT_SHANNONS =
  BigInt(Math.round(AUTO_ACCEPT_CKB)) * SHANNONS_PER_CKB;
const FEE_BUFFER_SHANNONS =
  BigInt(Math.round(FEE_BUFFER_CKB)) * SHANNONS_PER_CKB;

const NODE_DEFS = [
  { id: 'hub', name: 'Turnup Hub', role: 'hub', rpcPort: 18227, p2pPort: 18232 },
  { id: 'host', name: 'Host Venue', role: 'host', rpcPort: 18228, p2pPort: 18233 },
  { id: 'alice', name: 'Alice', role: 'attendee', rpcPort: 18229, p2pPort: 18234 },
  { id: 'bob', name: 'Bob', role: 'attendee', rpcPort: 18230, p2pPort: 18235 },
  { id: 'charlie', name: 'Charlie', role: 'attendee', rpcPort: 18231, p2pPort: 18236 },
];

let nextRpcId = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHex(value) {
  const trimmed = String(value ?? '').trim();
  const body =
    trimmed.startsWith('0x') || trimmed.startsWith('0X')
      ? trimmed.slice(2)
      : trimmed;
  return `0x${body.toLowerCase()}`;
}

function stripHexPrefix(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed.startsWith('0x') || trimmed.startsWith('0X')
    ? trimmed.slice(2)
    : trimmed;
}

function toHexUint(value) {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n) throw new RangeError(`Hex uint cannot be negative: ${n}`);
  return `0x${n.toString(16)}`;
}

function samePubkey(a, b) {
  return stripHexPrefix(a).toLowerCase() === stripHexPrefix(b).toLowerCase();
}

async function jsonRpcCall(url, method, params = [], timeoutMs = 15_000) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: nextRpcId++,
      method,
      params,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`${method} HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  const body = await response.json();
  if (body.error) {
    throw new Error(
      `${method} RPC error (${body.error.code}): ${body.error.message}`,
    );
  }
  return body.result;
}

function nodeRpc(node, method, params = [], timeoutMs) {
  return jsonRpcCall(
    `http://127.0.0.1:${node.rpcPort}`,
    method,
    params,
    timeoutMs,
  );
}

function ckbRpc(method, params = [], timeoutMs = 15_000) {
  return jsonRpcCall(CKB_RPC_URL, method, params, timeoutMs);
}

// ---------------------------------------------------------------------------
// Base58 + Bech32m helpers (peer id + CKB address derivation)
// ---------------------------------------------------------------------------

const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Encode(buffer) {
  let n = buffer.length === 0 ? 0n : BigInt(`0x${buffer.toString('hex')}`);
  let out = '';
  while (n > 0n) {
    const remainder = Number(n % 58n);
    out = BASE58_ALPHABET[remainder] + out;
    n /= 58n;
  }
  for (let i = 0; i < buffer.length && buffer[i] === 0; i++) {
    out = '1' + out;
  }
  return out;
}

/**
 * Fiber/tentacle Peer ID = base58btc(0x1220 || sha256(compressed_pubkey)).
 */
function peerIdFromPubkey(pubkeyHex) {
  const pubkeyBytes = Buffer.from(stripHexPrefix(pubkeyHex), 'hex');
  if (pubkeyBytes.length !== 33) {
    throw new Error(`Invalid compressed pubkey length: ${pubkeyBytes.length}`);
  }
  const digest = createHash('sha256').update(pubkeyBytes).digest();
  const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
  return base58Encode(multihash);
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATOR = [
  0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3,
];

function bech32Polymod(values) {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ value) >>> 0;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) {
        chk = (chk ^ BECH32_GENERATOR[i]) >>> 0;
      }
    }
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp) {
  const result = [];
  for (const char of hrp) result.push(char.charCodeAt(0) >> 5);
  result.push(0);
  for (const char of hrp) result.push(char.charCodeAt(0) & 31);
  return result;
}

function convertBits(data, fromBits, toBits, pad) {
  let acc = 0;
  let bits = 0;
  const result = [];
  const maxValue = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      result.push((acc >> bits) & maxValue);
    }
  }
  if (pad && bits > 0) {
    result.push((acc << (toBits - bits)) & maxValue);
  }
  return result;
}

function bech32mEncode(hrp, bytes) {
  const words = convertBits([...bytes], 8, 5, true);
  const values = [...bech32HrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0];
  const mod = (bech32Polymod(values) ^ 0x2bc830a3) >>> 0;
  const checksum = [];
  for (let i = 0; i < 6; i++) {
    checksum.push((mod >>> (5 * (5 - i))) & 31);
  }
  return (
    `${hrp}1` +
    [...words, ...checksum].map((w) => BECH32_CHARSET[w]).join('')
  );
}

function ckbAddressFromLockScript(script, hrp = 'ckt') {
  if (!script || typeof script !== 'object') return '';
  const codeHash = Buffer.from(stripHexPrefix(script.code_hash), 'hex');
  const args = Buffer.from(stripHexPrefix(script.args ?? '0x'), 'hex');
  const hashTypeIndex =
    {
      data: 0,
      type: 1,
      data1: 2,
      data2: 4,
    }[script.hash_type] ?? 0;
  const payload = Buffer.concat([
    Buffer.from([0x00]),
    codeHash,
    Buffer.from([hashTypeIndex]),
    args,
  ]);
  return bech32mEncode(hrp, payload);
}

// ---------------------------------------------------------------------------
// Cluster setup steps
// ---------------------------------------------------------------------------

function formatCkb(shannons) {
  const whole = shannons / SHANNONS_PER_CKB;
  const frac = shannons % SHANNONS_PER_CKB;
  if (frac === 0n) return `${whole} CKB`;
  return `${whole}.${frac.toString().padStart(8, '0').replace(/0+$/, '')} CKB`;
}

function channelStateName(channel) {
  if (typeof channel?.state === 'string') return channel.state;
  if (channel?.state && typeof channel.state === 'object') {
    return String(channel.state.state_name ?? '');
  }
  return '';
}

function isFailedChannel(channel) {
  const state = channelStateName(channel);
  if (state === 'Closed' || state === 'NegotiatingFunding') {
    const flags =
      channel?.state && typeof channel.state === 'object'
        ? String(channel.state.state_flags ?? '')
        : '';
    return state === 'Closed' || flags.includes('AWAITING_EXTERNAL_FUNDING')
      ? state === 'Closed'
      : false;
  }
  return false;
}

async function fetchNodeInfo(node) {
  const info = await nodeRpc(node, 'node_info', []);
  if (!info || typeof info.pubkey !== 'string') {
    throw new Error(`Node ${node.id} returned no pubkey from node_info`);
  }
  return {
    ...node,
    pubkeyRaw: stripHexPrefix(info.pubkey),
    pubkey: normalizeHex(info.pubkey),
    info,
    lockScript: info.default_funding_lock_script ?? null,
    ckbAddress: info.default_funding_lock_script
      ? ckbAddressFromLockScript(info.default_funding_lock_script, 'ckt')
      : '',
  };
}

async function checkBalances(nodes) {
  const hub = nodes.find((node) => node.id === 'hub');
  const peers = nodes.filter((node) => node.id !== 'hub');
  const peersNeedingChannels = [];
  for (const peer of peers) {
    const existing = (await listChannels(peer, false)).some(
      (channel) =>
        samePubkey(channel.pubkey, hub.pubkeyRaw) &&
        channelStateName(channel) === 'ChannelReady',
    );
    if (!existing) {
      peersNeedingChannels.push(peer);
    }
  }
  if (peersNeedingChannels.length === 0) {
    console.log('\nAll 4 peer channels are already ChannelReady; skipping on-chain balance check.');
    return;
  }

  const requirements = new Map();
  for (const peer of peersNeedingChannels) {
    requirements.set(
      peer.id,
      CHANNEL_SHANNONS + FEE_BUFFER_SHANNONS,
    );
  }
  requirements.set(
    hub.id,
    AUTO_ACCEPT_SHANNONS * BigInt(peersNeedingChannels.length) + FEE_BUFFER_SHANNONS,
  );

  console.log(
    `\nChecking CKB Testnet balances via ${CKB_RPC_URL} (channel=${CHANNEL_CKB} CKB, hub auto-accept=${AUTO_ACCEPT_CKB} CKB x ${peersNeedingChannels.length})`,
  );

  const insufficient = [];
  for (const node of [hub, ...peersNeedingChannels]) {
    const required = requirements.get(node.id) ?? 0n;
    if (!node.lockScript) {
      console.warn(`  ${node.id}: no default_funding_lock_script in node_info`);
      continue;
    }

    let capacity = null;
    let queryError = null;
    try {
      const result = await ckbRpc('get_cells_capacity', [
        { script: node.lockScript, script_type: 'lock' },
      ]);
      capacity = BigInt(result?.capacity ?? '0x0');
    } catch (error) {
      queryError = error instanceof Error ? error.message : String(error);
    }

    if (queryError) {
      console.warn(
        `  ${node.id}: could not query on-chain balance (${queryError}); address ${node.ckbAddress || 'n/a'}`,
      );
      continue;
    }

    const ok = capacity >= required;
    console.log(
      `  ${node.id}: ${formatCkb(capacity)} at ${node.ckbAddress} (needs ${formatCkb(required)}) ${ok ? 'OK' : 'INSUFFICIENT'}`,
    );
    if (!ok) {
      insufficient.push({ node, capacity, required });
    }
  }

  if (insufficient.length > 0 && !SKIP_BALANCE_CHECK) {
    const details = insufficient
      .map(
        ({ node, capacity, required }) =>
          `  - ${node.id}: has ${formatCkb(capacity)}, needs ${formatCkb(required)}; fund ${node.ckbAddress || JSON.stringify(node.lockScript)}`,
      )
      .join('\n');
    throw new Error(
      `Insufficient CKB Testnet balances:\n${details}\nFund these addresses from a CKB Testnet faucet (e.g. https://faucet.nervos.org/) or set SKIP_BALANCE_CHECK=1 to continue anyway.`,
    );
  }
}

async function connectPeerToHub(peer, hub) {
  const hubPeerId = peerIdFromPubkey(hub.pubkeyRaw);
  const hubAddress = `/ip4/127.0.0.1/tcp/${hub.p2pPort}/p2p/${hubPeerId}`;

  try {
    await nodeRpc(peer, 'connect_peer', [{ address: hubAddress, save: true }]);
  } catch (error) {
    // Reconnects may report already connected; verify via list_peers below.
    const peersRes = await nodeRpc(peer, 'list_peers', []).catch(() => null);
    const already = (peersRes?.peers ?? []).some((p) =>
      samePubkey(p.pubkey, hub.pubkeyRaw),
    );
    if (!already) throw error;
  }

  const deadline = Date.now() + 20_000;
  for (;;) {
    const hubPeers = await nodeRpc(hub, 'list_peers', []);
    const connected = (hubPeers?.peers ?? []).some((p) =>
      samePubkey(p.pubkey, peer.pubkeyRaw),
    );
    if (connected) {
      console.log(`  ${peer.id} <-> hub connected (${hubAddress})`);
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${peer.id} did not appear in hub list_peers in time`);
    }
    await sleep(250);
  }
}

async function listChannels(node, includeClosed = false) {
  const result = await nodeRpc(node, 'list_channels', [
    { include_closed: includeClosed },
  ]);
  return result?.channels ?? [];
}

function describeChannel(channel) {
  const state = channelStateName(channel) || 'unknown';
  const failure = channel?.failure_detail ? ` failure=${channel.failure_detail}` : '';
  return `${channel?.channel_id ?? 'n/a'} (${state}${failure})`;
}

async function openChannelToHub(peer, hub) {
  const existing = (await listChannels(peer, true)).filter((channel) =>
    samePubkey(channel.pubkey, hub.pubkeyRaw),
  );
  const ready = existing.find(
    (channel) => channelStateName(channel) === 'ChannelReady',
  );
  if (ready) {
    console.log(
      `  ${peer.id}: channel ${ready.channel_id} to hub already ChannelReady`,
    );
    return;
  }

  const nonReady = existing.filter(
    (channel) => channelStateName(channel) !== 'ChannelReady',
  );
  const failedOrClosed = nonReady.filter((channel) => {
    const state = channelStateName(channel);
    const failureDetail = channel?.failure_detail;
    return Boolean(failureDetail) || state === 'Closed' || isFailedChannel(channel);
  });

  if (failedOrClosed.length > 0) {
    console.log(
      `  ${peer.id}: existing channel(s) to hub in failed/closed/stuck state: ${failedOrClosed
        .map(describeChannel)
        .join(', ')} — opening a fresh channel`,
    );
  } else if (nonReady.length > 0) {
    console.log(
      `  ${peer.id}: existing pending channel(s) to hub: ${nonReady
        .map(describeChannel)
        .join(', ')}`,
    );
    return;
  }

  const result = await nodeRpc(peer, 'open_channel', [
    {
      pubkey: hub.pubkey,
      funding_amount: toHexUint(CHANNEL_SHANNONS),
    },
  ]);
  console.log(
    `  ${peer.id} -> hub: open_channel ${CHANNEL_CKB} CKB (temporary_channel_id=${result?.temporary_channel_id ?? 'n/a'})`,
  );
}

/**
 * Wait for a single peer's channel to Hub to reach ChannelReady on both sides.
 * This is called before opening the next peer's channel so Hub's funding
 * change UTXO is settled (critical on 8-10s testnet blocks).
 */
async function waitForPeerChannelReady(peer, hub) {
  const timeoutMs = READY_TIMEOUT_SECONDS * 1000;
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;

  for (;;) {
    const hubChannels = await listChannels(hub, true);
    const peerChannels = await listChannels(peer, true);
    const peerSide = peerChannels.find(
      (channel) =>
        samePubkey(channel.pubkey, hub.pubkeyRaw) &&
        channelStateName(channel) === 'ChannelReady',
    );
    const hubSide = hubChannels.find(
      (channel) =>
        samePubkey(channel.pubkey, peer.pubkeyRaw) &&
        channelStateName(channel) === 'ChannelReady',
    );

    if (peerSide && hubSide) {
      console.log(
        `  ${peer.id}: channel ${peerSide.channel_id} is ChannelReady on both sides`,
      );
      return;
    }

    const peerCandidates = peerChannels.filter((channel) =>
      samePubkey(channel.pubkey, hub.pubkeyRaw),
    );
    const hubCandidates = hubChannels.filter((channel) =>
      samePubkey(channel.pubkey, peer.pubkeyRaw),
    );
    const failedSide = [...hubCandidates, ...peerCandidates].find(
      (channel) =>
        channelStateName(channel) !== 'ChannelReady' &&
        (Boolean(channel?.failure_detail) ||
          channelStateName(channel) === 'Closed' ||
          isFailedChannel(channel)),
    );
    if (failedSide) {
      const failure =
        failedSide.failure_detail ??
        `channel in state ${channelStateName(failedSide)}`;
      throw new Error(`Channel ${peer.id}<->hub failed: ${failure}`);
    }

    const peerState = peerCandidates.length
      ? peerCandidates.map((c) => channelStateName(c) || 'unknown').join('|')
      : 'missing';
    const hubState = hubCandidates.length
      ? hubCandidates.map((c) => channelStateName(c) || 'unknown').join('|')
      : 'missing';

    if (Date.now() - lastLog >= 10_000) {
      console.log(`  waiting for ${peer.id}<->hub: ${peerState}/${hubState}`);
      lastLog = Date.now();
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${READY_TIMEOUT_SECONDS}s waiting for ${peer.id}<->hub ChannelReady: ${peerState}/${hubState}`,
      );
    }
    await sleep(2000);
  }
}

async function waitForChannelsReady(nodes) {
  const hub = nodes.find((node) => node.id === 'hub');
  const peers = nodes.filter((node) => node.id !== 'hub');
  const timeoutMs = READY_TIMEOUT_SECONDS * 1000;
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;

  console.log('\nWaiting for channels to reach ChannelReady ...');

  for (;;) {
    const hubChannels = await listChannels(hub);
    let allReady = true;
    const states = [];

    for (const peer of peers) {
      const peerChannels = await listChannels(peer);
      const peerSide = peerChannels.find((channel) =>
        samePubkey(channel.pubkey, hub.pubkeyRaw),
      );
      const hubSide = hubChannels.find((channel) =>
        samePubkey(channel.pubkey, peer.pubkeyRaw),
      );

      const peerState = peerSide ? channelStateName(peerSide) : 'missing';
      const hubState = hubSide ? channelStateName(hubSide) : 'missing';
      states.push(`${peer.id}:${peerState}/${hubState}`);

      if (isFailedChannel(peerSide) || isFailedChannel(hubSide)) {
        const failure =
          hubSide?.failure_detail ?? peerSide?.failure_detail ?? 'unknown failure';
        throw new Error(`Channel ${peer.id}<->hub failed: ${failure}`);
      }
      if (peerState !== 'ChannelReady' || hubState !== 'ChannelReady') {
        allReady = false;
      }
    }

    if (allReady) {
      console.log(`  All channels ChannelReady: ${states.join(', ')}`);
      return;
    }

    if (Date.now() - lastLog >= 10_000) {
      console.log(`  waiting: ${states.join(', ')}`);
      lastLog = Date.now();
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${READY_TIMEOUT_SECONDS}s waiting for ChannelReady: ${states.join(', ')}`,
      );
    }
    await sleep(2000);
  }
}

async function main() {
  if (!Number.isFinite(CHANNEL_CKB) || CHANNEL_CKB <= 0) {
    throw new Error(`Invalid TURNUP_CHANNEL_CKB=${process.env.TURNUP_CHANNEL_CKB}`);
  }
  if (!Number.isFinite(AUTO_ACCEPT_CKB) || AUTO_ACCEPT_CKB <= 0) {
    throw new Error(
      `Invalid TURNUP_AUTO_ACCEPT_CKB=${process.env.TURNUP_AUTO_ACCEPT_CKB}`,
    );
  }

  console.log('Querying the 5 local fnn nodes for node_info ...');
  const nodes = [];
  for (const def of NODE_DEFS) {
    try {
      nodes.push(await fetchNodeInfo(def));
    } catch (error) {
      throw new Error(
        `Could not reach ${def.id} at http://127.0.0.1:${def.rpcPort}: ${
          error instanceof Error ? error.message : String(error)
        }\nStart the cluster first: bash packages/fiber/scripts/cluster.sh start`,
      );
    }
  }
  const hub = nodes.find((node) => node.id === 'hub');
  const peers = nodes.filter((node) => node.id !== 'hub');

  for (const node of nodes) {
    console.log(
      `  ${node.id}: pubkey=${node.pubkey} p2p=${node.p2pPort} ckb=${node.ckbAddress}`,
    );
  }

  await checkBalances(nodes);

  console.log('\nConnecting peers to hub ...');
  for (const peer of peers) {
    await connectPeerToHub(peer, hub);
  }

  console.log('\nOpening Fiber channels sequentially to avoid Hub UTXO contention ...');
  for (const peer of peers) {
    await openChannelToHub(peer, hub);
    // Wait for THIS peer's channel to reach ChannelReady before opening the
    // next peer's channel, so Hub's funding change UTXO is settled cleanly.
    await waitForPeerChannelReady(peer, hub);
  }

  await waitForChannelsReady(nodes);

  // Ensure every ready channel's announced tlc_expiry_delta <= fnn's
  // DEFAULT_TLC_EXPIRY_DELTA (4h = 14400000ms = 0xdbba00), otherwise fnn
  // pathfinding rejects the edge.
  const MAX_CHANNEL_TLC_DELTA = 14_400_000n;
  for (const node of nodes) {
    const channels = await listChannels(node, false);
    for (const channel of channels) {
      if (channelStateName(channel) !== 'ChannelReady') continue;
      const curDelta = BigInt(channel.tlc_expiry_delta ?? '0x0');
      if (curDelta > MAX_CHANNEL_TLC_DELTA) {
        await nodeRpc(node, 'update_channel', [
          {
            channel_id: channel.channel_id,
            enabled: true,
            tlc_expiry_delta: toHexUint(MAX_CHANNEL_TLC_DELTA),
          },
        ]);
        console.log(
          `  ${node.id}: updated channel ${channel.channel_id} tlc_expiry_delta -> ${MAX_CHANNEL_TLC_DELTA}ms`,
        );
      }
    }
  }

  const output = {
    network: 'testnet',
    currency: 'Fibt',
    ckbRpcUrl: CKB_RPC_URL,
    generatedAt: new Date().toISOString(),
    nodes: nodes.map((node) => ({
      id: node.id,
      name: node.name,
      role: node.role,
      rpcUrl: `http://127.0.0.1:${node.rpcPort}`,
      rpcPort: node.rpcPort,
      p2pPort: node.p2pPort,
      pubkey: node.pubkey,
      ckbAddress: node.ckbAddress,
      ckbLockScript: node.lockScript,
      baseDir: path.join(FNN_DATA_DIR, node.id),
    })),
  };

  writeFileSync(OUT_FILE, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log(`\nWrote Fiber cluster config: ${OUT_FILE}`);
  console.log(
    `Use it with: createFiberEngine('${OUT_FILE}') or TURNUP_FIBER_CONFIG=${OUT_FILE}`,
  );
}

main().catch((error) => {
  console.error(`\nsetup-channels failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
