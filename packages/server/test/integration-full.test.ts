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
    httpOptions: { demoMode: true, adminToken: 'integration-admin-secret' },
    holdSweepIntervalMs: 60_000,
  });

  await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
  const address = runtime.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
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

    const now = Date.now();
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
        startsAt: now - 60_000,
        checkinCutoffAt: now + 2 * 60 * 60 * 1000,
        earlyCancelDeadlineAt: now + 60 * 60 * 1000,
      }),
    });
    assert.equal(createRes.status, 201);
    const { event, hostToken, kioskToken } = (await createRes.json()) as {
      event: { id: string; ckbCreateTxHash: `0x${string}` };
      hostToken: string;
      kioskToken: string;
    };
    assert.equal('qrSecret' in event, false);
    assert.equal('hostTokenHash' in event, false);
    assert.match(event.ckbCreateTxHash, /^0x[0-9a-f]{64}$/);
    assert.ok(hostToken && kioskToken);

    const secrets = new Map<string, string>();
    for (const person of [alice, bob, charlie]) {
      const rsvpRes = await fetch(`${baseUrl}/api/events/${event.id}/rsvp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Admin-Token': 'integration-admin-secret',
        },
        body: JSON.stringify({
          attendeeId: person.id,
          attendeeName: person.name,
          attendeePubkey: person.pubkey,
          attendeeCkbAddress: person.ckbAddress,
          autoPayFromNodeId: person.id,
        }),
      });
      assert.equal(rsvpRes.status, 201);
      const { rsvp, rsvpSecret } = (await rsvpRes.json()) as {
        rsvp: { status: string; invoiceStatus: string };
        rsvpSecret: string;
      };
      assert.equal(rsvp.status, 'held');
      assert.equal(rsvp.invoiceStatus, 'Received');
      secrets.set(person.id, rsvpSecret);
    }

    const duringHold = await runtime.fiber.getClusterSnapshot();
    const aliceHeld = duringHold.find((n) => n.nodeId === 'alice')!;
    assert.equal(BigInt(aliceHeld.localBalanceShannons), initialAliceBal - BigInt(stake));
    assert.equal(BigInt(aliceHeld.pendingHoldShannons), BigInt(stake));

    // QR requires kiosk/host token
    const publicQr = await fetch(`${baseUrl}/api/events/${event.id}/qr`);
    assert.equal(publicQr.status, 401);
    const qrRes = await fetch(`${baseUrl}/api/events/${event.id}/qr`, {
      headers: { 'X-Kiosk-Token': kioskToken },
    });
    const { qr } = (await qrRes.json()) as { qr: { encoded: string } };

    for (const person of [alice, bob]) {
      const checkInRes = await fetch(`${baseUrl}/api/events/${event.id}/checkin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          attendeeId: person.id,
          rsvpSecret: secrets.get(person.id),
          qrToken: qr.encoded,
        }),
      });
      assert.equal(checkInRes.status, 200);
      const { rsvp } = (await checkInRes.json()) as { rsvp: { status: string; invoiceStatus: string } };
      assert.equal(rsvp.status, 'checked_in');
      assert.equal(rsvp.invoiceStatus, 'Cancelled');
    }

    const afterCheckIn = await runtime.fiber.getClusterSnapshot();
    assert.equal(
      BigInt(afterCheckIn.find((n) => n.nodeId === 'alice')!.localBalanceShannons),
      initialAliceBal,
    );
    assert.equal(afterCheckIn.find((n) => n.nodeId === 'alice')!.pendingHoldShannons, '0');

    // Fast-forward service clock past cutoff to settle
    runtime.service.setClockOffset(now + 2 * 60 * 60 * 1000 + 1000 - Date.now());

    const unauthSettle = await fetch(`${baseUrl}/api/events/${event.id}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauthSettle.status, 401);

    const settleRes = await fetch(`${baseUrl}/api/events/${event.id}/settle`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${hostToken}`,
      },
      body: '{}',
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
        id: string;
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

    const proofRes = await fetch(
      `${baseUrl}/api/events/${event.id}/proof/${charlieRsvp.id}`,
    );
    assert.equal(proofRes.status, 200);
    const proof = (await proofRes.json()) as { verified: boolean };
    assert.equal(proof.verified, true);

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

    assert.equal(typeof decodeEventCellDataHex, 'function');
  } finally {
    await runtime.close();
  }
});
