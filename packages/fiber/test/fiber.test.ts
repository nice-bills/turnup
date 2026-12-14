import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SHANNONS_PER_CKB,
  generateHoldSecret,
  sha256Hex,
  toHexUint,
  verifyPreimage,
  type Hex,
} from '@turnup/shared';
import {
  FiberRpcClient,
  FiberRpcError,
  LiveFiberEngine,
  SimulatedFiberEngine,
  createFiberEngine,
  DEFAULT_FINAL_EXPIRY_DELTA_MS,
  type FiberClusterConfig,
} from '../src/index.js';

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface RecordedRpc {
  nodeId: string;
  method: string;
  params: unknown[];
  body: Record<string, unknown>;
}

interface MockNode {
  url: string;
  recorded: RecordedRpc[];
  close: () => Promise<void>;
}

type MockHandler = (
  method: string,
  params: unknown[],
  body: Record<string, unknown>,
) => unknown;

async function startMockNode(
  nodeId: string,
  handler: MockHandler,
  recorded: RecordedRpc[],
): Promise<MockNode> {
  const nodeRecorded: RecordedRpc[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const raw = await readRequestBody(req);
        const body = JSON.parse(raw) as Record<string, unknown>;
        const method = String(body.method ?? '');
        const params = Array.isArray(body.params) ? (body.params as unknown[]) : [];
        const record: RecordedRpc = {
          nodeId,
          method,
          params,
          body,
        };
        recorded.push(record);
        nodeRecorded.push(record);

        let result: unknown;
        try {
          result = await handler(method, params, body);
        } catch (error) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? null,
              error: {
                code: -32000,
                message: error instanceof Error ? error.message : String(error),
              },
            }),
          );
          return;
        }

        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? null,
            result: result === undefined ? null : result,
          }),
        );
      } catch (error) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    recorded: nodeRecorded,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function findLastRecord(
  recorded: RecordedRpc[],
  nodeId: string,
  method: string,
): RecordedRpc {
  for (let i = recorded.length - 1; i >= 0; i--) {
    const record = recorded[i];
    if (record && record.nodeId === nodeId && record.method === method) {
      return record;
    }
  }
  throw new Error(`No recorded RPC ${nodeId}.${method}`);
}

// ============================================================================
// SimulatedFiberEngine tests
// ============================================================================

test('SimulatedFiberEngine: hold invoice create -> pay -> Received -> cancel restores exact balance with 0 fee', async () => {
  const engine = new SimulatedFiberEngine({ currency: 'Fibt' });
  assert.equal(engine.mode, 'simulated');
  assert.equal(engine.currency, 'Fibt');

  const participants = engine.getParticipants();
  assert.deepEqual(
    participants.map((p) => p.id),
    ['hub', 'host', 'alice', 'bob', 'charlie'],
  );
  assert.equal(participants[0]?.role, 'hub');
  assert.equal(participants[1]?.role, 'host');
  assert.equal(participants[2]?.role, 'attendee');

  const initial = await engine.getClusterSnapshot();
  const aliceBefore = initial.find((s) => s.nodeId === 'alice');
  const hubBefore = initial.find((s) => s.nodeId === 'hub');
  assert.ok(aliceBefore);
  assert.ok(hubBefore);
  assert.equal(aliceBefore.localBalanceShannons, (500n * SHANNONS_PER_CKB).toString());
  assert.equal(aliceBefore.connected, true);
  assert.equal(hubBefore.channelCount, 4);

  const amount = 100n * SHANNONS_PER_CKB;
  const hold = await engine.createHoldInvoice({
    amountShannons: amount.toString(),
    description: 'Turnup RSVP stake',
    expirySeconds: 3600,
  });
  assert.equal(hold.status, 'Open');
  assert.equal(hold.amountShannons, amount.toString());
  assert.equal(verifyPreimage(hold.paymentPreimage, hold.paymentHash), true);
  assert.equal(sha256Hex(hold.paymentPreimage), hold.paymentHash);
  assert.match(hold.paymentHash, /^0x[0-9a-f]{64}$/);
  assert.ok(hold.invoiceAddress.length > 10);
  assert.ok(hold.expiresAt > Date.now());

  const paid = await engine.payHoldInvoiceFromNode({
    payerNodeId: 'alice',
    invoiceAddress: hold.invoiceAddress,
    paymentHash: hold.paymentHash,
  });
  assert.deepEqual(paid, { status: 'Received', paymentStatus: 'Inflight' });
  assert.equal(await engine.getInvoiceStatus(hold.paymentHash), 'Received');

  const held = await engine.getClusterSnapshot();
  const aliceHeld = held.find((s) => s.nodeId === 'alice');
  const hubHeld = held.find((s) => s.nodeId === 'hub');
  assert.ok(aliceHeld);
  assert.ok(hubHeld);
  assert.equal(
    aliceHeld.localBalanceShannons,
    (BigInt(aliceBefore.localBalanceShannons) - amount).toString(),
  );
  assert.equal(
    aliceHeld.pendingHoldShannons,
    amount.toString(),
  );
  assert.equal(
    hubHeld.pendingHoldShannons,
    amount.toString(),
  );

  const cancelled = await engine.cancelHoldInvoice(hold.paymentHash);
  assert.equal(cancelled.status, 'Cancelled');
  assert.ok(cancelled.latencyMs >= 0);
  assert.equal(await engine.getInvoiceStatus(hold.paymentHash), 'Cancelled');

  const after = await engine.getClusterSnapshot();
  const aliceAfter = after.find((s) => s.nodeId === 'alice');
  const hubAfter = after.find((s) => s.nodeId === 'hub');
  assert.ok(aliceAfter);
  assert.ok(hubAfter);
  // Exact rollback, zero fee on both sides.
  assert.equal(aliceAfter.localBalanceShannons, aliceBefore.localBalanceShannons);
  assert.equal(hubAfter.localBalanceShannons, hubBefore.localBalanceShannons);
  assert.equal(aliceAfter.pendingHoldShannons, '0');
  assert.equal(hubAfter.pendingHoldShannons, '0');
});

test('SimulatedFiberEngine: wrong preimage fails, valid preimage settles to hub, keysend payout updates balances', async () => {
  const engine = new SimulatedFiberEngine();
  const amount = 100n * SHANNONS_PER_CKB;

  const before = await engine.getClusterSnapshot();
  const aliceBefore = BigInt(
    before.find((s) => s.nodeId === 'alice')?.localBalanceShannons ?? '0',
  );
  const hubBefore = BigInt(
    before.find((s) => s.nodeId === 'hub')?.localBalanceShannons ?? '0',
  );
  const bobBefore = BigInt(
    before.find((s) => s.nodeId === 'bob')?.localBalanceShannons ?? '0',
  );

  const hold = await engine.createHoldInvoice({
    amountShannons: amount.toString(),
    description: 'No-show test stake',
  });
  const paid = await engine.payHoldInvoiceFromNode({
    payerNodeId: 'alice',
    invoiceAddress: hold.invoiceAddress,
    paymentHash: hold.paymentHash,
  });
  assert.equal(paid.status, 'Received');

  const wrongPreimage = `0x${'ab'.repeat(32)}` as Hex;
  assert.notEqual(wrongPreimage, hold.paymentPreimage);
  await assert.rejects(
    () =>
      engine.settleHoldInvoice({
        paymentHash: hold.paymentHash,
        paymentPreimage: wrongPreimage,
      }),
    /Invalid payment preimage/,
  );
  assert.equal(await engine.getInvoiceStatus(hold.paymentHash), 'Received');

  const afterWrong = await engine.getClusterSnapshot();
  assert.equal(
    afterWrong.find((s) => s.nodeId === 'alice')?.pendingHoldShannons,
    amount.toString(),
  );

  const settled = await engine.settleHoldInvoice({
    paymentHash: hold.paymentHash,
    paymentPreimage: hold.paymentPreimage,
  });
  assert.equal(settled.status, 'Paid');
  assert.equal(await engine.getInvoiceStatus(hold.paymentHash), 'Paid');

  const afterSettle = await engine.getClusterSnapshot();
  const aliceAfterSettle = BigInt(
    afterSettle.find((s) => s.nodeId === 'alice')?.localBalanceShannons ?? '0',
  );
  const hubAfterSettle = BigInt(
    afterSettle.find((s) => s.nodeId === 'hub')?.localBalanceShannons ?? '0',
  );
  assert.equal(aliceAfterSettle, aliceBefore - amount);
  assert.equal(hubAfterSettle, hubBefore + amount);
  assert.equal(
    afterSettle.find((s) => s.nodeId === 'alice')?.pendingHoldShannons,
    '0',
  );
  assert.equal(
    afterSettle.find((s) => s.nodeId === 'hub')?.pendingHoldShannons,
    '0',
  );

  // Keysend payout from hub to Bob.
  const bob = engine.getParticipants().find((p) => p.id === 'bob');
  assert.ok(bob);
  const payoutAmount = 25n * SHANNONS_PER_CKB;
  const payout = await engine.sendPayout({
    targetPubkey: bob.pubkey,
    amountShannons: payoutAmount.toString(),
    customRecords: { '0x1': 'event-demo', '0x2': 'attendee_reward' },
  });
  assert.equal(payout.status, 'Success');
  assert.equal(payout.feeShannons, '0');
  assert.match(payout.paymentHash, /^0x[0-9a-f]{64}$/);

  const afterPayout = await engine.getClusterSnapshot();
  const hubAfterPayout = BigInt(
    afterPayout.find((s) => s.nodeId === 'hub')?.localBalanceShannons ?? '0',
  );
  const bobAfter = BigInt(
    afterPayout.find((s) => s.nodeId === 'bob')?.localBalanceShannons ?? '0',
  );
  assert.equal(hubAfterPayout, hubAfterSettle - payoutAmount);
  assert.equal(bobAfter, bobBefore + payoutAmount);
});

test('SimulatedFiberEngine: validates final expiry delta bounds and createFiberEngine defaults to simulated', async () => {
  const engine = createFiberEngine();
  assert.equal(engine.mode, 'simulated');

  const sim = new SimulatedFiberEngine();
  await assert.rejects(
    () =>
      sim.createHoldInvoice({
        amountShannons: SHANNONS_PER_CKB.toString(),
        description: 'too short delta',
        finalExpiryDeltaMs: 1000,
      }),
    /finalExpiryDeltaMs must be between/,
  );
  await assert.rejects(
    () =>
      sim.createHoldInvoice({
        amountShannons: SHANNONS_PER_CKB.toString(),
        description: 'too long delta',
        finalExpiryDeltaMs: 15 * 24 * 60 * 60 * 1000,
      }),
    /finalExpiryDeltaMs must be between/,
  );
});

// ============================================================================
// FiberRpcClient + LiveFiberEngine tests against embedded HTTP mock fnn
// ============================================================================

async function createMockCluster(): Promise<{
  config: FiberClusterConfig;
  recorded: RecordedRpc[];
  nodes: Record<string, MockNode>;
  ctx: {
    hubPubkeyRaw: string;
    alicePubkeyRaw: string;
    bobPubkeyRaw: string;
    hostPubkeyRaw: string;
    charliePubkeyRaw: string;
    currentHoldHash: Hex;
    hubInvoiceStatus: string;
    payoutHash: Hex;
    payoutPreimage: Hex;
  };
  close: () => Promise<void>;
}> {
  const recorded: RecordedRpc[] = [];
  const hubPubkeyRaw = `02${'11'.repeat(32)}`;
  const hostPubkeyRaw = `02${'22'.repeat(32)}`;
  const alicePubkeyRaw = `02${'33'.repeat(32)}`;
  const bobPubkeyRaw = `02${'44'.repeat(32)}`;
  const charliePubkeyRaw = `02${'55'.repeat(32)}`;

  const payoutSecret = generateHoldSecret();
  const ctx = {
    hubPubkeyRaw,
    alicePubkeyRaw,
    bobPubkeyRaw,
    hostPubkeyRaw,
    charliePubkeyRaw,
    currentHoldHash: `0x${'00'.repeat(32)}` as Hex,
    hubInvoiceStatus: 'Open',
    payoutHash: payoutSecret.paymentHash,
    payoutPreimage: payoutSecret.paymentPreimage,
  };

  const hubHandler: MockHandler = (method, params) => {
    const param = (params[0] ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'node_info':
        return {
          version: '0.10.1',
          pubkey: hubPubkeyRaw,
          node_name: 'Turnup Hub',
          channel_count: '0x2',
        };
      case 'list_channels':
        assert.deepEqual(param, { include_closed: false });
        return {
          channels: [
            {
              channel_id: `0x${'a1'.repeat(32)}`,
              pubkey: alicePubkeyRaw,
              state: { state_name: 'ChannelReady' },
              local_balance: toHexUint(100n * SHANNONS_PER_CKB),
              remote_balance: toHexUint(50n * SHANNONS_PER_CKB),
              offered_tlc_balance: toHexUint(1n * SHANNONS_PER_CKB),
              received_tlc_balance: toHexUint(2n * SHANNONS_PER_CKB),
            },
            {
              channel_id: `0x${'a2'.repeat(32)}`,
              pubkey: bobPubkeyRaw,
              state: { state_name: 'ChannelReady' },
              local_balance: toHexUint(30n * SHANNONS_PER_CKB),
              remote_balance: toHexUint(20n * SHANNONS_PER_CKB),
              offered_tlc_balance: '0x0',
              received_tlc_balance: toHexUint(50n * SHANNONS_PER_CKB),
            },
          ],
        };
      case 'new_invoice':
        ctx.currentHoldHash = param.payment_hash as Hex;
        ctx.hubInvoiceStatus = 'Open';
        return {
          invoice_address: `fibt1mock${String(param.payment_hash).slice(2, 14)}`,
          invoice: {
            currency: param.currency,
            amount: param.amount,
            data: { payment_hash: param.payment_hash },
          },
        };
      case 'get_invoice':
        return {
          invoice_address: `fibt1mock${String(param.payment_hash).slice(2, 14)}`,
          invoice: { data: { payment_hash: param.payment_hash } },
          status: ctx.hubInvoiceStatus,
        };
      case 'cancel_invoice':
        ctx.hubInvoiceStatus = 'Cancelled';
        return {
          invoice_address: `fibt1mock${String(param.payment_hash).slice(2, 14)}`,
          invoice: { data: { payment_hash: param.payment_hash } },
          status: 'Cancelled',
        };
      case 'settle_invoice':
        ctx.hubInvoiceStatus = 'Paid';
        return {};
      case 'send_payment':
        return {
          payment_hash: ctx.payoutHash,
          payment_preimage: null,
          status: 'Inflight',
          fee: '0x0',
          created_at: '0x0',
          last_updated_at: '0x0',
        };
      case 'get_payment':
        assert.equal(param.payment_hash, ctx.payoutHash);
        return {
          payment_hash: ctx.payoutHash,
          payment_preimage: ctx.payoutPreimage,
          status: 'Success',
          fee: toHexUint(1000n),
          created_at: '0x0',
          last_updated_at: '0x1',
          failed_error: null,
        };
      default:
        throw new Error(`Unexpected hub method ${method}`);
    }
  };

  const aliceHandler: MockHandler = (method, params) => {
    const param = (params[0] ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'node_info':
        return { version: '0.10.1', pubkey: alicePubkeyRaw };
      case 'list_channels':
        return {
          channels: [
            {
              channel_id: `0x${'b1'.repeat(32)}`,
              pubkey: hubPubkeyRaw,
              state: { state_name: 'ChannelReady' },
              local_balance: toHexUint(500n * SHANNONS_PER_CKB),
              remote_balance: toHexUint(500n * SHANNONS_PER_CKB),
              offered_tlc_balance: '0x0',
              received_tlc_balance: '0x0',
            },
          ],
        };
      case 'send_payment':
        assert.ok(typeof param.invoice === 'string');
        ctx.hubInvoiceStatus = 'Received';
        return {
          payment_hash: ctx.currentHoldHash,
          payment_preimage: null,
          status: 'Inflight',
          fee: '0x0',
          created_at: '0x0',
          last_updated_at: '0x0',
        };
      default:
        throw new Error(`Unexpected alice method ${method}`);
    }
  };

  const simpleHandler =
    (pubkeyRaw: string): MockHandler =>
    (method, params) => {
      const param = (params[0] ?? {}) as Record<string, unknown>;
      switch (method) {
        case 'node_info':
          return { version: '0.10.1', pubkey: pubkeyRaw };
        case 'list_channels':
          assert.deepEqual(param, { include_closed: false });
          return {
            channels: [
              {
                channel_id: `0x${'c1'.repeat(32)}`,
                pubkey: hubPubkeyRaw,
                state: { state_name: 'ChannelReady' },
                local_balance: toHexUint(500n * SHANNONS_PER_CKB),
                remote_balance: toHexUint(500n * SHANNONS_PER_CKB),
                offered_tlc_balance: '0x0',
                received_tlc_balance: '0x0',
              },
            ],
          };
        default:
          throw new Error(`Unexpected method ${method}`);
      }
    };

  const nodes: Record<string, MockNode> = {
    hub: await startMockNode('hub', hubHandler, recorded),
    host: await startMockNode('host', simpleHandler(hostPubkeyRaw), recorded),
    alice: await startMockNode('alice', aliceHandler, recorded),
    bob: await startMockNode('bob', simpleHandler(bobPubkeyRaw), recorded),
    charlie: await startMockNode(
      'charlie',
      simpleHandler(charliePubkeyRaw),
      recorded,
    ),
  };

  const config: FiberClusterConfig = {
    network: 'testnet',
    currency: 'Fibt',
    nodes: [
      {
        id: 'hub',
        name: 'Turnup Hub',
        role: 'hub',
        rpcUrl: nodes.hub!.url,
        pubkey: `0x${hubPubkeyRaw}`,
        ckbAddress: 'ckt1hub',
      },
      {
        id: 'host',
        name: 'Host Venue',
        role: 'host',
        rpcUrl: nodes.host!.url,
        pubkey: `0x${hostPubkeyRaw}`,
        ckbAddress: 'ckt1host',
      },
      {
        id: 'alice',
        name: 'Alice',
        role: 'attendee',
        rpcUrl: nodes.alice!.url,
        pubkey: `0x${alicePubkeyRaw}`,
        ckbAddress: 'ckt1alice',
      },
      {
        id: 'bob',
        name: 'Bob',
        role: 'attendee',
        rpcUrl: nodes.bob!.url,
        pubkey: `0x${bobPubkeyRaw}`,
        ckbAddress: 'ckt1bob',
      },
      {
        id: 'charlie',
        name: 'Charlie',
        role: 'attendee',
        rpcUrl: nodes.charlie!.url,
        pubkey: `0x${charliePubkeyRaw}`,
        ckbAddress: 'ckt1charlie',
      },
    ],
  };

  return {
    config,
    recorded,
    nodes,
    ctx,
    close: async () => {
      await Promise.all(Object.values(nodes).map((node) => node.close()));
    },
  };
}

test('FiberRpcClient: JSON-RPC 2.0 framing, positional params, typed methods and FiberRpcError', async () => {
  const recorded: RecordedRpc[] = [];
  const node = await startMockNode(
    'direct',
    (method, params) => {
      const param = (params[0] ?? {}) as Record<string, unknown>;
      if (method === 'node_info') {
        return { version: '0.10.1', pubkey: '02abcd' };
      }
      if (method === 'list_channels') {
        return { channels: [], include_closed_seen: param.include_closed };
      }
      if (method === 'get_invoice') {
        return {
          invoice_address: 'fibt1x',
          invoice: {},
          status: 'Open',
        };
      }
      throw new Error('unknown method');
    },
    recorded,
  );

  try {
    const client = new FiberRpcClient({ url: node.url, timeoutMs: 2000 });
    const info = await client.nodeInfo();
    assert.equal(info.version, '0.10.1');

    const list = await client.listChannels({ include_closed: false });
    assert.equal(list.channels.length, 0);

    const invoice = await client.getInvoice(`0x${'12'.repeat(32)}`);
    assert.equal(invoice.status, 'Open');

    const infoRecord = findLastRecord(recorded, 'direct', 'node_info');
    assert.equal(infoRecord.body.jsonrpc, '2.0');
    assert.equal(typeof infoRecord.body.id, 'number');
    assert.deepEqual(infoRecord.body.params, []);

    const getInvoiceRecord = findLastRecord(recorded, 'direct', 'get_invoice');
    assert.deepEqual(getInvoiceRecord.params, [
      { payment_hash: `0x${'12'.repeat(32)}` },
    ]);

    await assert.rejects(
      () => client.call('not_a_method', []),
      (error: unknown) => {
        assert.ok(error instanceof FiberRpcError);
        assert.equal(error.method, 'not_a_method');
        assert.equal(error.code, -32000);
        return true;
      },
    );
  } finally {
    await node.close();
  }
});

test('LiveFiberEngine: hold invoice create/pay/cancel/settle and keysend payout use exact fnn hex params', async () => {
  const cluster = await createMockCluster();
  try {
    const engine = new LiveFiberEngine(cluster.config, {
      pollIntervalMs: 5,
      holdPollTimeoutMs: 2000,
      paymentPollTimeoutMs: 2000,
    });
    assert.equal(engine.mode, 'live');
    assert.equal(engine.currency, 'Fibt');

    const participants = engine.getParticipants();
    assert.equal(participants.length, 5);
    assert.equal(participants.find((p) => p.id === 'hub')?.role, 'hub');

    // ---- Hold invoice creation ----
    const amount = 100n * SHANNONS_PER_CKB;
    const hold = await engine.createHoldInvoice({
      amountShannons: amount.toString(),
      description: 'Turnup RSVP stake',
      expirySeconds: 3600,
    });
    assert.equal(hold.status, 'Open');
    assert.equal(hold.amountShannons, amount.toString());
    assert.equal(sha256Hex(hold.paymentPreimage), hold.paymentHash);
    assert.equal(hold.invoiceAddress, `fibt1mock${hold.paymentHash.slice(2, 14)}`);

    const newInvoiceRecord = findLastRecord(cluster.recorded, 'hub', 'new_invoice');
    const newInvoiceParams = newInvoiceRecord.params[0] as Record<string, unknown>;
    assert.equal(newInvoiceRecord.params.length, 1);
    assert.equal(newInvoiceParams.payment_hash, hold.paymentHash);
    assert.equal(newInvoiceParams.hash_algorithm, 'sha256');
    assert.equal(newInvoiceParams.currency, 'Fibt');
    assert.equal(newInvoiceParams.amount, toHexUint(amount));
    assert.equal(newInvoiceParams.amount, '0x2540be400');
    assert.equal(newInvoiceParams.description, 'Turnup RSVP stake');
    assert.equal(newInvoiceParams.expiry, toHexUint(3600));
    assert.equal(newInvoiceParams.expiry, '0xe10');
    assert.equal(newInvoiceParams.final_expiry_delta, toHexUint(DEFAULT_FINAL_EXPIRY_DELTA_MS));
    assert.equal(newInvoiceParams.final_expiry_delta, '0x36ee800');
    // Hold invoice MUST NOT include payment_preimage.
    assert.equal(Object.hasOwn(newInvoiceParams, 'payment_preimage'), false);
    assert.equal('payment_preimage' in newInvoiceParams, false);

    // ---- Pay hold invoice from alice ----
    const paid = await engine.payHoldInvoiceFromNode({
      payerNodeId: 'alice',
      invoiceAddress: hold.invoiceAddress,
      paymentHash: hold.paymentHash,
    });
    assert.deepEqual(paid, { status: 'Received', paymentStatus: 'Inflight' });

    const aliceSendRecord = findLastRecord(cluster.recorded, 'alice', 'send_payment');
    assert.deepEqual(aliceSendRecord.params[0], {
      invoice: hold.invoiceAddress,
      timeout: '0x78',
    });
    const hubGetInvoiceRecord = findLastRecord(cluster.recorded, 'hub', 'get_invoice');
    assert.deepEqual(hubGetInvoiceRecord.params[0], {
      payment_hash: hold.paymentHash,
    });
    assert.equal(await engine.getInvoiceStatus(hold.paymentHash), 'Received');

    // ---- Cancel held invoice ----
    const cancelled = await engine.cancelHoldInvoice(hold.paymentHash);
    assert.equal(cancelled.status, 'Cancelled');
    assert.ok(cancelled.latencyMs >= 0);
    const cancelRecord = findLastRecord(cluster.recorded, 'hub', 'cancel_invoice');
    assert.deepEqual(cancelRecord.params[0], { payment_hash: hold.paymentHash });
    assert.equal(await engine.getInvoiceStatus(hold.paymentHash), 'Cancelled');

    // ---- Second hold: pay then settle ----
    const hold2 = await engine.createHoldInvoice({
      amountShannons: amount.toString(),
      description: 'No-show stake',
      expirySeconds: 1800,
      finalExpiryDeltaMs: 86_400_000,
    });
    const payRecord2Index = cluster.recorded.length;
    const paid2 = await engine.payHoldInvoiceFromNode({
      payerNodeId: 'alice',
      invoiceAddress: hold2.invoiceAddress,
      paymentHash: hold2.paymentHash,
    });
    assert.equal(paid2.status, 'Received');
    assert.ok(cluster.recorded.length > payRecord2Index);

    const settled = await engine.settleHoldInvoice({
      paymentHash: hold2.paymentHash,
      paymentPreimage: hold2.paymentPreimage,
    });
    assert.equal(settled.status, 'Paid');
    const settleRecord = findLastRecord(cluster.recorded, 'hub', 'settle_invoice');
    assert.deepEqual(settleRecord.params[0], {
      payment_hash: hold2.paymentHash,
      payment_preimage: hold2.paymentPreimage,
    });

    // ---- Instant keysend payout from hub ----
    const payoutAmount = 25n * SHANNONS_PER_CKB;
    const bobPubkey = `0x${cluster.ctx.bobPubkeyRaw}` as Hex;
    const payout = await engine.sendPayout({
      targetPubkey: bobPubkey,
      amountShannons: payoutAmount.toString(),
      customRecords: {
        '0x1': 'event-demo',
        '0x2': 'attendee_reward',
      },
    });
    assert.equal(payout.status, 'Success');
    assert.equal(payout.paymentHash, cluster.ctx.payoutHash);
    assert.equal(payout.paymentPreimage, cluster.ctx.payoutPreimage);
    assert.equal(payout.feeShannons, '1000');

    const payoutSendRecord = findLastRecord(cluster.recorded, 'hub', 'send_payment');
    const payoutParams = payoutSendRecord.params[0] as Record<string, unknown>;
    assert.equal(payoutParams.target_pubkey, bobPubkey);
    assert.equal(payoutParams.amount, toHexUint(payoutAmount));
    assert.equal(payoutParams.amount, '0x9502f900');
    assert.equal(payoutParams.keysend, true);
    assert.equal(payoutParams.timeout, '0x3c');
    assert.deepEqual(payoutParams.custom_records, {
      '0x1': `0x${Buffer.from('event-demo', 'utf8').toString('hex')}`,
      '0x2': `0x${Buffer.from('attendee_reward', 'utf8').toString('hex')}`,
    });
    const getPaymentRecord = findLastRecord(cluster.recorded, 'hub', 'get_payment');
    assert.deepEqual(getPaymentRecord.params[0], {
      payment_hash: cluster.ctx.payoutHash,
    });

    // ---- Cluster snapshot aggregates channel balances ----
    const snapshot = await engine.getClusterSnapshot();
    assert.equal(snapshot.length, 5);
    const hubSnapshot = snapshot.find((s) => s.nodeId === 'hub');
    assert.ok(hubSnapshot);
    assert.equal(hubSnapshot.connected, true);
    assert.equal(hubSnapshot.channelCount, 2);
    assert.equal(
      hubSnapshot.localBalanceShannons,
      (130n * SHANNONS_PER_CKB).toString(),
    );
    assert.equal(
      hubSnapshot.remoteBalanceShannons,
      (70n * SHANNONS_PER_CKB).toString(),
    );
    // pending = offered (1 CKB) + received (2 CKB + 50 CKB) = 53 CKB
    assert.equal(
      hubSnapshot.pendingHoldShannons,
      (53n * SHANNONS_PER_CKB).toString(),
    );
    // fnn returns pubkey without 0x; engine normalizes to 0x-prefixed Hex.
    assert.equal(hubSnapshot.pubkey, `0x${cluster.ctx.hubPubkeyRaw}`);

    const aliceSnapshot = snapshot.find((s) => s.nodeId === 'alice');
    assert.ok(aliceSnapshot);
    assert.equal(aliceSnapshot.connected, true);
    assert.equal(aliceSnapshot.channelCount, 1);
    assert.equal(
      aliceSnapshot.localBalanceShannons,
      (500n * SHANNONS_PER_CKB).toString(),
    );

    const listChannelsRecord = findLastRecord(
      cluster.recorded,
      'hub',
      'list_channels',
    );
    assert.deepEqual(listChannelsRecord.params[0], { include_closed: false });
  } finally {
    await cluster.close();
  }
});

test('LiveFiberEngine: unreachable node yields connected=false snapshot entry', async () => {
  const cluster = await createMockCluster();
  const closedUrl = cluster.nodes.charlie!.url;
  await cluster.nodes.charlie!.close();
  try {
    const config: FiberClusterConfig = {
      ...cluster.config,
      nodes: cluster.config.nodes.map((node) =>
        node.id === 'charlie' ? { ...node, rpcUrl: closedUrl } : node,
      ),
    };
    const engine = new LiveFiberEngine(config, { rpcTimeoutMs: 500 });
    const snapshot = await engine.getClusterSnapshot();
    assert.equal(snapshot.length, 5);
    const charlie = snapshot.find((s) => s.nodeId === 'charlie');
    assert.ok(charlie);
    assert.equal(charlie.connected, false);
    assert.equal(charlie.localBalanceShannons, '0');
    assert.equal(charlie.channelCount, 0);
    const hub = snapshot.find((s) => s.nodeId === 'hub');
    assert.equal(hub?.connected, true);
  } finally {
    await Promise.all(
      [cluster.nodes.hub, cluster.nodes.host, cluster.nodes.alice, cluster.nodes.bob]
        .filter((node): node is MockNode => Boolean(node))
        .map((node) => node.close()),
    );
  }
});
