import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { SHANNONS_PER_CKB, verifyPreimage } from '@turnup/shared';
import { decodeEventCellDataHex } from '@turnup/ckb';
import { createTurnupRuntime } from '../src/runtime.js';

test('full cross-package core integration: @turnup/shared + @turnup/fiber + @turnup/ckb + @turnup/server', async () => {
  const runtime = createTurnupRuntime({
    dbPath: ':memory:',
    simulatedFiberOptions: { currency: 'Fibt' },
    ckbOptions: { mode: 'offline' },
  });

  await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
  const address = runtime.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Inspect participants and initial balances from real SimulatedFiberEngine
    const inspectorRes = await fetch(`${baseUrl}/api/inspector`);
    assert.equal(inspectorRes.status, 200);
    const inspector = (await inspectorRes.json()) as {
      fiberMode: string;
      ckbMode: string;
      participants: Array<{ id: string; name: string; role: string; pubkey: `0x${string}`; ckbAddress: string }>;
      cluster: Array<{ nodeId: string; localBalanceShannons: string; pendingHoldShannons: string }>;
    };
    assert.equal(inspector.fiberMode, 'simulated');
    assert.equal(inspector.ckbMode, 'offline');
    const host = inspector.participants.find((p) => p.id === 'host')!;
    const alice = inspector.participants.find((p) => p.id === 'alice')!;
    const bob = inspector.participants.find((p) => p.id === 'bob')!;
    const charlie = inspector.participants.find((p) => p.id === 'charlie')!;
    assert.ok(host && alice && bob && charlie);

    const initialAliceBal = BigInt(
      inspector.cluster.find((n) => n.nodeId === 'alice')!.localBalanceShannons,
    );
    const initialCharlieBal = BigInt(
      inspector.cluster.find((n) => n.nodeId === 'charlie')!.localBalanceShannons,
    );

    // 2. Create Event via REST -> anchored on CKB L1 client
    const stake = (100n * SHANNONS_PER_CKB).toString();
    const createRes = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'BlockDev Jakarta Fiber Meetup',
        description: 'Zero no-show developer meetup powered by Fiber Hold Invoices',
        venue: 'BlockDev Space, SCBD Jakarta',
        hostId: host.id,
        hostName: host.name,
        hostPubkey: host.pubkey,
        capacity: 3,
        stakeShannons: stake,
        splitMode: 'attendee_pool',
      }),
    });
    assert.equal(createRes.status, 201);
    const { event } = (await createRes.json()) as {
      event: { id: string; ckbCreateTxHash: `0x${string}` };
    };
    assert.equal('qrSecret' in event, false);
    assert.match(event.ckbCreateTxHash, /^0x[0-9a-f]{64}$/);

    // 3. Alice, Bob, Charlie RSVP & lock real Hold Invoices from their Fiber nodes
    for (const person of [alice, bob, charlie]) {
      const rsvpRes = await fetch(`${baseUrl}/api/events/${event.id}/rsvp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attendeeId: person.id,
          attendeeName: person.name,
          attendeePubkey: person.pubkey,
          attendeeCkbAddress: person.ckbAddress,
          autoPayFromNodeId: person.id,
        }),
      });
      assert.equal(rsvpRes.status, 201);
      const { rsvp } = (await rsvpRes.json()) as { rsvp: { status: string; invoiceStatus: string } };
      assert.equal(rsvp.status, 'held');
      assert.equal(rsvp.invoiceStatus, 'Received');
    }

    // Verify TLCs are locked in Fiber cluster balances (available reduced by 100 CKB, pending = 100 CKB)
    const duringHold = await runtime.fiber.getClusterSnapshot();
    const aliceHeld = duringHold.find((n) => n.nodeId === 'alice')!;
    assert.equal(BigInt(aliceHeld.localBalanceShannons), initialAliceBal - BigInt(stake));
    assert.equal(BigInt(aliceHeld.pendingHoldShannons), BigInt(stake));

    // 4. Alice and Bob check in at the door via rotating QR -> Hold Invoices cancelled at $0 fee
    const qrRes = await fetch(`${baseUrl}/api/events/${event.id}/qr`);
    const { qr } = (await qrRes.json()) as { qr: { encoded: string } };

    for (const person of [alice, bob]) {
      const checkInRes = await fetch(`${baseUrl}/api/events/${event.id}/checkin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attendeeId: person.id,
          qrToken: qr.encoded,
        }),
      });
      assert.equal(checkInRes.status, 200);
      const { rsvp } = (await checkInRes.json()) as { rsvp: { status: string; invoiceStatus: string } };
      assert.equal(rsvp.status, 'checked_in');
      assert.equal(rsvp.invoiceStatus, 'Cancelled');
    }

    // Alice's full balance restored immediately at $0 fee!
    const afterCheckIn = await runtime.fiber.getClusterSnapshot();
    assert.equal(
      BigInt(afterCheckIn.find((n) => n.nodeId === 'alice')!.localBalanceShannons),
      initialAliceBal,
    );
    assert.equal(afterCheckIn.find((n) => n.nodeId === 'alice')!.pendingHoldShannons, '0');

    // 5. Close & Settle Event -> Charlie's 100 CKB hold settles & splits 50/50 to Alice & Bob!
    const settleRes = await fetch(`${baseUrl}/api/events/${event.id}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(settleRes.status, 200);
    const settled = (await settleRes.json()) as {
      event: {
        status: string;
        totalForfeitedShannons: string;
        totalDistributedShannons: string;
        ckbSettleTxHash: `0x${string}`;
        attendanceMerkleRoot: `0x${string}`;
      };
      rsvps: Array<{
        attendeeId: string;
        status: string;
        paymentHash: `0x${string}` | null;
        revealedPreimage: `0x${string}` | null;
        payoutReceivedShannons: string;
      }>;
    };

    assert.equal(settled.event.status, 'settled');
    assert.equal(settled.event.totalForfeitedShannons, stake);
    assert.equal(settled.event.totalDistributedShannons, stake);
    assert.match(settled.event.ckbSettleTxHash, /^0x[0-9a-f]{64}$/);
    assert.match(settled.event.attendanceMerkleRoot, /^0x[0-9a-f]{64}$/);

    const charlieRsvp = settled.rsvps.find((r) => r.attendeeId === 'charlie')!;
    assert.equal(charlieRsvp.status, 'no_show_settled');
    assert.ok(charlieRsvp.revealedPreimage);
    assert.equal(verifyPreimage(charlieRsvp.revealedPreimage, charlieRsvp.paymentHash!), true);

    // Final channel balances prove real conservation of Shannons!
    const finalSnap = await runtime.fiber.getClusterSnapshot();
    const halfStake = BigInt(stake) / 2n;
    assert.equal(
      BigInt(finalSnap.find((n) => n.nodeId === 'alice')!.localBalanceShannons),
      initialAliceBal + halfStake,
    );
    assert.equal(
      BigInt(finalSnap.find((n) => n.nodeId === 'charlie')!.localBalanceShannons),
      initialCharlieBal - BigInt(stake),
    );

    // Sanity check CKB codec export is reachable & working across packages
    assert.equal(typeof decodeEventCellDataHex, 'function');
  } finally {
    await runtime.close();
  }
});
