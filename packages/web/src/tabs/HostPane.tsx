import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { useTurnup } from '../app/store';
import { api, type RsvpBody, type SettlementPreview, type SplitMode } from '../lib/api';
import { ckbLabel, formatCkb, formatTime, parseCkbToShannons, relativeTime, toBigInt } from '../lib/format';
import { CopyText, CountUp, QrSvg, Stamp, usePunch } from '../components/bits';
import type { MembraneRenderer } from '../membrane/renderer';
import type { EventScene } from '../membrane/scene';
import { SPLIT_LABEL } from '../app/derive';

const SEG_NOTE: Record<SplitMode, (n: number) => string> = {
  attendee_pool: (n) => `No-show holds are split evenly among the ${n || 'guests'} who came.`,
  venue_recovery: () => 'The venue keeps no-show holds to cover empty seats, less a 5% service fee.',
  sponsor_boosted: (n) => `A sponsor adds a pool on top, split among the ${n || 'guests'} who came.`,
};

interface Props {
  scene: EventScene | null;
  renderer: MutableRefObject<MembraneRenderer | null>;
  selected: string | null;
  setSelected: (id: string | null) => void;
  createOpen: boolean;
  setCreateOpen: (v: boolean) => void;
  replay: () => void;
}

export function HostPane({ createOpen, setCreateOpen, replay, selected }: Props) {
  const t = useTurnup();
  const { details } = t;
  const keys = t.eventKeys(details?.event.id ?? null);
  const isHost = Boolean(keys.hostToken && details?.viewer === 'host');

  if (createOpen || !t.eventsLoaded || t.events.length === 0) {
    return <CreateEvent onDone={() => setCreateOpen(false)} canClose={t.events.length > 0} />;
  }
  if (!details) return <div className="pane" aria-busy="true" />;
  if (!isHost) return <NotHost onCreate={() => setCreateOpen(true)} />;
  return <HostControls hostToken={keys.hostToken!} kioskToken={keys.kioskToken ?? null} replay={replay} selected={selected} />;
}

function NotHost({ onCreate }: { onCreate: () => void }) {
  const t = useTurnup();
  const [key, setKey] = useState('');
  const ev = t.details!.event;
  return (
    <div className="pane">
      <div className="lead">
        <div className="title">Host</div>
        <div className="meta">{ev.title}</div>
        <h1 className="hl">You are a guest here</h1>
        <p className="sub">Only the host can settle {ev.title}. Paste the host key on this device, or start an event of your own.</p>
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) t.setEventKeys(ev.id, { hostToken: key.trim() });
          }}
        >
          <input className="field mono" placeholder="Host key" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} aria-label="Host key" />
          <button className="btn small ghost" type="submit">
            Use key
          </button>
        </form>
        <div className="actions">
          <button className="btn" onClick={onCreate}>
            New event
          </button>
        </div>
      </div>
      <DemoStrip />
    </div>
  );
}

/** Demo admin token entry, shown only when the server runs in demo mode. */
export function DemoStrip() {
  const t = useTurnup();
  const [val, setVal] = useState('');
  if (!t.health?.demoMode) return null;
  return (
    <div className="demo-strip">
      <div className="lh">
        <span>Demo controls</span>
        <span>{t.adminToken ? 'On' : 'Off'}</span>
      </div>
      {t.adminToken ? (
        <div className="row static">
          <span className="nm muted">Demo wallets pay holds instantly and the clock can jump ahead.</span>
          <span />
          <button className="tlink small" onClick={() => t.setAdminToken(null)}>
            Turn off
          </button>
        </div>
      ) : (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (val.trim()) t.setAdminToken(val.trim());
            setVal('');
          }}
        >
          <input
            className="field mono"
            type="password"
            placeholder="Demo admin token"
            value={val}
            onChange={(e) => setVal(e.target.value)}
            aria-label="Demo admin token"
            data-testid="admin-token"
          />
          <button className="btn small ghost" type="submit">
            Turn on
          </button>
        </form>
      )}
    </div>
  );
}

const START_OPTIONS = [
  { id: '10m', label: 'In 10 minutes', ms: 10 * 60_000 },
  { id: '1h', label: 'In 1 hour', ms: 60 * 60_000 },
  { id: '1d', label: 'Tomorrow', ms: 24 * 60 * 60_000 },
];
const WINDOW_OPTIONS = [
  { id: '45m', label: '45 minutes', ms: 45 * 60_000 },
  { id: '2h', label: '2 hours', ms: 2 * 60 * 60_000 },
];

function CreateEvent({ onDone, canClose }: { onDone: () => void; canClose: boolean }) {
  const t = useTurnup();
  const host = t.inspector?.participants.find((p) => p.role === 'host') ?? null;
  const [title, setTitle] = useState('');
  const [venue, setVenue] = useState('');
  const [capacity, setCapacity] = useState('8');
  const [stake, setStake] = useState('5');
  const [split, setSplit] = useState<SplitMode>('attendee_pool');
  const [sponsor, setSponsor] = useState('15');
  const [start, setStart] = useState('10m');
  const [win, setWin] = useState('45m');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const createAndSwitch = async (body: Parameters<typeof api.createEvent>[0]) => {
    const res = await api.createEvent(body);
    t.setEventKeys(res.event.id, { hostToken: res.hostToken, kioskToken: res.kioskToken });
    await t.refreshEvents();
    t.setActiveEvent(res.event.id);
    return res;
  };

  const submit = async () => {
    setErr(null);
    const cap = Number(capacity);
    const stakeS = parseCkbToShannons(stake);
    const sponsorS = split === 'sponsor_boosted' ? parseCkbToShannons(sponsor) : 0n;
    if (!title.trim()) return setErr('Give the event a name.');
    if (!venue.trim()) return setErr('Add where it happens.');
    if (!Number.isInteger(cap) || cap < 1 || cap > 65535) return setErr('Seats must be a whole number from 1 to 65,535.');
    if (stakeS === null || stakeS <= 0n) return setErr('Set a hold above 0 CKB.');
    if (sponsorS === null) return setErr('Sponsor pool must be a CKB amount.');
    if (!host) return setErr('The server has no host wallet to receive payouts.');
    const now = t.serverNow();
    const startsAt = now + (START_OPTIONS.find((o) => o.id === start)?.ms ?? 600_000);
    const cutoff = startsAt + (WINDOW_OPTIONS.find((o) => o.id === win)?.ms ?? 2_700_000);
    setBusy('create');
    try {
      await createAndSwitch({
        title: title.trim(),
        venue: venue.trim(),
        capacity: cap,
        stakeShannons: stakeS.toString(),
        sponsorPoolShannons: sponsorS.toString(),
        splitMode: split,
        hostId: host.id,
        hostName: host.name,
        hostPubkey: host.pubkey,
        startsAt,
        checkinCutoffAt: cutoff,
        earlyCancelDeadlineAt: startsAt,
      });
      t.toast('Event created and anchored.');
      onDone();
      t.setTab('event');
    } catch (e) {
      setErr(t.fail(e));
    } finally {
      setBusy(null);
    }
  };

  const loadSample = async () => {
    if (!host || !t.adminToken) return;
    setBusy('sample');
    setErr(null);
    try {
      const now = t.serverNow();
      const startsAt = now + 5 * 60_000;
      const res = await createAndSwitch({
        title: 'Systems & Espresso',
        description: 'A small evening of systems talk over good coffee.',
        venue: 'Hollis Room, upstairs',
        capacity: 6,
        stakeShannons: (5n * 100_000_000n).toString(),
        splitMode: 'attendee_pool',
        hostId: host.id,
        hostName: host.name,
        hostPubkey: host.pubkey,
        startsAt,
        checkinCutoffAt: startsAt + 45 * 60_000,
        earlyCancelDeadlineAt: startsAt,
      });
      const evId = res.event.id;
      const personaPk = t.persona?.pubkey.toLowerCase();
      const parts = t.inspector?.participants ?? [];
      const seeds = [
        ...parts.filter((p) => p.role === 'attendee' && p.pubkey.toLowerCase() !== personaPk),
        ...parts.filter((p) => p.role === 'host'),
      ].slice(0, 3);
      const guestNames: Record<string, string> = { host: 'Dana Reyes' };
      const seeded: Array<{ id: string; pubkey: string }> = [];
      for (const p of seeds) {
        const body: RsvpBody = {
          attendeeId: p.id,
          attendeeName: guestNames[p.id] ?? p.name,
          attendeePubkey: p.pubkey,
          attendeeCkbAddress: p.ckbAddress,
          identityToken: t.identityFor(p.pubkey) ?? undefined,
          autoPayFromNodeId: p.id,
        };
        const r = await api.rsvp(evId, body, t.adminToken);
        t.setRsvpKeys(evId, p.pubkey, { rsvpId: r.rsvp.id, rsvpSecret: r.rsvpSecret });
        if (r.identityToken) t.setIdentity(p.pubkey, r.identityToken);
        seeded.push({ id: r.rsvp.id, pubkey: p.pubkey });
      }
      // One guest is already through the door, so the room has a lit cell.
      const first = seeded[0];
      if (first) {
        const { qr } = await api.getQr(evId, { hostToken: res.hostToken });
        await api.hostCheckIn(evId, first.id, qr.token, { hostToken: res.hostToken });
      }
      await t.refresh();
      t.toast('Sample meetup ready. Your seat is waiting.');
      onDone();
      t.setTab('event');
    } catch (e) {
      setErr(t.fail(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="pane">
      <div className="lead">
        <div className="title">Host</div>
        <div className="meta">Free if they come, a small hold if they flake.</div>
        <h1 className="hl">New event</h1>
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          data-testid="create-form"
        >
          <label className="fld">
            <span>Name</span>
            <input className="field" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={140} placeholder="Systems & Espresso" name="title" />
          </label>
          <label className="fld">
            <span>Where</span>
            <input className="field" value={venue} onChange={(e) => setVenue(e.target.value)} maxLength={200} placeholder="Hollis Room, upstairs" name="venue" />
          </label>
          <div className="fld-row">
            <label className="fld">
              <span>Seats</span>
              <input className="field num" inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value)} name="capacity" />
            </label>
            <label className="fld">
              <span>Hold, CKB</span>
              <input className="field num" inputMode="decimal" value={stake} onChange={(e) => setStake(e.target.value)} name="stake" />
            </label>
          </div>
          <div className="fld">
            <span>No-show holds go to</span>
            <Seg
              value={split}
              options={(['attendee_pool', 'venue_recovery', 'sponsor_boosted'] as const).map((v) => ({ v, label: SPLIT_LABEL[v]! }))}
              onChange={(v) => setSplit(v as SplitMode)}
            />
            <p className="seg-note">{SEG_NOTE[split](0)}</p>
          </div>
          {split === 'sponsor_boosted' && (
            <label className="fld">
              <span>Sponsor pool, CKB</span>
              <input className="field num" inputMode="decimal" value={sponsor} onChange={(e) => setSponsor(e.target.value)} name="sponsor" />
            </label>
          )}
          <div className="fld-row">
            <label className="fld">
              <span>Starts</span>
              <select className="field" value={start} onChange={(e) => setStart(e.target.value)}>
                {START_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="fld">
              <span>Check-in stays open</span>
              <select className="field" value={win} onChange={(e) => setWin(e.target.value)}>
                {WINDOW_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {err && <p className="err">{err}</p>}
          <div className="actions">
            <button className="btn" type="submit" disabled={busy !== null} data-testid="create-submit">
              {busy === 'create' ? 'Creating' : 'Create event'}
            </button>
            {t.demoActive && (
              <button className="btn ghost" type="button" onClick={() => void loadSample()} disabled={busy !== null} data-testid="load-sample">
                {busy === 'sample' ? 'Setting the room' : 'Load sample meetup'}
              </button>
            )}
            {canClose && (
              <button className="tlink" type="button" onClick={onDone}>
                Back
              </button>
            )}
          </div>
        </form>
      </div>
      <DemoStrip />
    </div>
  );
}

function Seg<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: Array<{ v: T; label: string }>;
  onChange?: (v: T) => void;
  disabled?: boolean;
}) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [pill, setPill] = useState<{ w: number; x: number } | null>(null);
  useEffect(() => {
    if (!box) return;
    const place = () => {
      const b = box.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (b) setPill({ w: b.offsetWidth, x: b.offsetLeft });
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(box);
    void document.fonts?.ready.then(place);
    return () => ro.disconnect();
  }, [box, value]);
  return (
    <div className="seg" ref={setBox}>
      <span className="pill" aria-hidden="true" style={pill ? { width: pill.w, transform: `translateX(${pill.x}px)` } : { opacity: 0 }} />
      {options.map((o) => (
        <button key={o.v} type="button" aria-pressed={o.v === value} disabled={disabled} onClick={() => onChange?.(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function HostControls({
  hostToken,
  kioskToken,
  replay,
  selected,
}: {
  hostToken: string;
  kioskToken: string | null;
  replay: () => void;
  selected: string | null;
}) {
  const t = useTurnup();
  const details = t.details!;
  const ev = details.event;
  const [preview, setPreview] = useState<SettlementPreview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const punch = usePunch(true);
  const now = t.serverNow();
  const settledish = ev.status === 'settled' || ev.status === 'cancelled';
  // Payouts count up when this screen watched the event settle.
  const openSeen = useRef<string | null>(null);
  const settledHere = useRef<string | null>(null);
  if (ev.status !== 'settled') openSeen.current = ev.id;
  else if (openSeen.current === ev.id) settledHere.current = ev.id;

  const detailsSig = `${ev.id}:${ev.status}:${details.rsvps.map((r) => r.status).join(',')}:${ev.sponsorFundedShannons}`;
  useEffect(() => {
    if (settledish) {
      setPreview(null);
      return;
    }
    let alive = true;
    api
      .settlementPreview(ev.id, hostToken)
      .then((p) => alive && setPreview(p))
      .catch(() => alive && setPreview(null));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailsSig, hostToken]);

  const run = useCallback(
    async (key: string, fn: () => Promise<unknown>, ok?: string) => {
      setBusy(key);
      try {
        await fn();
        if (ok) t.toast(ok);
        await t.refresh();
      } catch (e) {
        t.fail(e);
      } finally {
        setBusy(null);
      }
    },
    [t],
  );

  const fastForward = () =>
    run(
      'clock',
      async () => {
        const h = await t.refreshHealth();
        if (!h || !t.adminToken) throw new Error('Demo controls are off');
        const offset = h.clockOffsetMs + (ev.checkinCutoffAt - h.timestamp) + 2_000;
        await api.setClock(Math.max(h.clockOffsetMs, offset), t.adminToken);
        await t.refreshHealth();
        await t.refreshEvents();
      },
      'Clock moved past check-in. Doors are closed.',
    );

  const settle = () => run('settle', () => api.settle(ev.id, hostToken), undefined);
  const resume = () => run('resume', () => api.resumeSettle(ev.id, hostToken), 'Settlement resumed.');
  const cancelEvent = () => {
    if (!confirmCancel) {
      setConfirmCancel(true);
      window.setTimeout(() => setConfirmCancel(false), 4000);
      return;
    }
    setConfirmCancel(false);
    void run('cancel', () => api.cancelEvent(ev.id, hostToken), 'Event cancelled. Every hold was released.');
  };
  const arrive = (rsvpId: string) =>
    run(
      `arrive:${rsvpId}`,
      async () => {
        const { qr } = await api.getQr(ev.id, { hostToken });
        await api.hostCheckIn(ev.id, rsvpId, qr.token, { hostToken });
      },
      'Checked in. Hold released at no charge.',
    );
  const releaseGuest = (rsvpId: string) => run(`release:${rsvpId}`, () => api.hostReleaseRsvp(rsvpId, hostToken), 'Seat released. Nothing charged.');
  const retry = (payoutId: string) => run(`retry:${payoutId}`, () => api.retryPayout(payoutId, hostToken), 'Payout sent again.');
  const fundDemo = () =>
    run(
      'fund',
      () => api.fundSponsor(ev.id, hostToken, t.adminToken ? { payerNodeId: 'host', adminToken: t.adminToken } : undefined),
      'Sponsor pool funded.',
    );
  const checkFunding = () =>
    run('fund', async () => {
      const r = await api.fundSponsor(ev.id, hostToken);
      t.toast(r.funded ? 'Sponsor pool funded.' : 'No payment yet.');
    });

  const doorsOpenAt = ev.startsAt - 15 * 60_000;
  const doorsOpen = now >= doorsOpenAt && now <= ev.checkinCutoffAt && !settledish && ev.status !== 'settling';
  const cutoffPassed = ev.phase === 'cutoff_passed';
  const stats = details.stats;
  const out = details.rsvps.filter((g) => g.status === 'held' || g.status === 'vip_confirmed' || g.status === 'pending_hold');
  const came = stats.checkedInCount;

  let hl = '';
  let sub = '';
  if (ev.status === 'cancelled') {
    hl = 'Cancelled';
    sub = 'Every hold went back. Nobody was charged.';
  } else if (ev.status === 'settled') {
    hl = 'Settled';
    sub = `${ckbLabel(ev.totalDistributedShannons)} paid out. Everyone who came got their hold back at the door.`;
  } else if (ev.status === 'settling') {
    hl = 'Settling';
    sub = `Step: ${ev.settlementPhase.replace(/_/g, ' ')}. If this stalls, resume it.`;
  } else if (cutoffPassed && preview) {
    const forfeit = toBigInt(preview.forfeitedPoolShannons);
    hl = forfeit > 0n ? `${formatCkb(forfeit)} CKB from ${preview.potentialNoShowCount} no-show${preview.potentialNoShowCount === 1 ? '' : 's'}` : 'Everyone came';
    sub = `${preview.checkedInCount} came. ${forfeit > 0n ? 'Their holds are released. Settle to pay out the rest.' : 'Every hold goes back. Nothing to split.'}`;
  } else {
    hl = `${stats.occupiedSeats} of ${ev.capacity} seats taken`;
    sub = `Doors ${formatTime(doorsOpenAt)} to ${formatTime(ev.checkinCutoffAt)}. Settlement opens when check-in closes, ${relativeTime(ev.checkinCutoffAt, now)}.`;
  }

  const planned = preview?.plannedPayouts ?? [];
  const animate = t.justSettled(ev.id) || settledHere.current === ev.id;
  const payoutRows: ReactNode[] = [];
  if (ev.status === 'settled' || ev.status === 'settling') {
    details.payouts.forEach((p, i) => {
      const fee = p.reason === 'protocol_fee';
      payoutRows.push(
        <div className="row static" key={p.id} data-testid="payout-row">
          <span className={`nm${fee ? ' muted' : ''}`}>{fee ? 'Service fee, 5%' : p.recipientName}</span>
          <span className="st">
            {p.status === 'failed' ? (
              <button className="tlink small" onClick={() => void retry(p.id)} disabled={busy === `retry:${p.id}`}>
                Retry
              </button>
            ) : p.status === 'success' ? (
              <Stamp text="Paid" punch={punch(p.id, p.status)} />
            ) : (
              p.status
            )}
          </span>
          <span className={`am num${fee ? ' muted' : ' plus'}`}>
            <CountUp shannons={p.amountShannons} prefix={fee ? '' : '+'} animate={animate} delay={1250 + i * 90} /> <span className="meta small">CKB</span>
          </span>
        </div>,
      );
    });
  } else {
    planned.forEach((p, i) => {
      const fee = p.reason === 'protocol_fee';
      payoutRows.push(
        <div className="row static" key={`${p.recipientId}:${i}`}>
          <span className={`nm${fee ? ' muted' : ''}`}>{fee ? 'Service fee, 5%' : p.recipientName}</span>
          <span className="st" />
          <span className={`am num${fee ? ' muted' : ''}`}>
            {formatCkb(p.amountShannons)} <span className="meta small">CKB</span>
          </span>
        </div>,
      );
    });
  }
  const payoutTotal =
    ev.status === 'settled' || ev.status === 'settling'
      ? details.payouts.reduce((s, p) => s + toBigInt(p.amountShannons), 0n)
      : planned.reduce((s, p) => s + toBigInt(p.amountShannons), 0n);

  const sponsorFunded = toBigInt(ev.sponsorFundedShannons) > 0n;

  return (
    <div className="pane">
      <div className="lead">
        <div className="title">Host {ev.title}</div>
        <div className="meta">
          {ev.capacity} seats · {ckbLabel(ev.stakeShannons)} hold · {ev.venue}
        </div>
        <h1 className="hl" data-testid="host-hl">
          {hl}
        </h1>
        <p className="sub">{sub}</p>
        <Seg value={ev.splitMode} options={(['attendee_pool', 'venue_recovery', 'sponsor_boosted'] as const).map((v) => ({ v, label: SPLIT_LABEL[v]! }))} disabled />
        <p className="seg-note">{SEG_NOTE[ev.splitMode](came)}</p>
        <div className="actions">
          {ev.status === 'settling' ? (
            <button className="btn" onClick={() => void resume()} disabled={busy !== null}>
              {busy === 'resume' ? 'Resuming' : 'Resume settlement'}
            </button>
          ) : !settledish ? (
            <button className="btn" onClick={() => void settle()} disabled={!cutoffPassed || busy !== null} data-testid="settle-btn">
              {busy === 'settle' ? 'Settling' : 'Settle event'}
            </button>
          ) : ev.status === 'settled' ? (
            <button className="btn ghost" onClick={replay}>
              Replay payouts
            </button>
          ) : null}
          {!settledish && !cutoffPassed && t.demoActive && ev.status !== 'settling' && (
            <button className="btn ghost" onClick={() => void fastForward()} disabled={busy !== null} data-testid="fast-forward">
              {busy === 'clock' ? 'Moving the clock' : 'Close doors now'}
            </button>
          )}
          {!settledish && ev.status !== 'settling' && (
            <button className="tlink" onClick={cancelEvent} disabled={busy !== null}>
              {confirmCancel ? 'Tap again to cancel the event' : 'Cancel event'}
            </button>
          )}
        </div>
        {!cutoffPassed && !settledish && !t.demoActive && t.health?.demoMode && (
          <p className="meta small">Turn on demo controls below to close the doors early.</p>
        )}
      </div>

      <div className="list">
        {ev.splitMode === 'sponsor_boosted' && !settledish && (
          <div className="sponsor">
            <div className="lh">
              <span>Sponsor pool</span>
              <span className="num">
                {sponsorFunded ? `${ckbLabel(ev.sponsorFundedShannons)} funded` : `${ckbLabel(ev.sponsorPoolShannons)} requested`}
              </span>
            </div>
            {!sponsorFunded && ev.sponsorInvoiceAddress && (
              <div className="invoice compact">
                <QrSvg value={ev.sponsorInvoiceAddress} label="Sponsor invoice" className="invoice-qr small" />
                <div className="invoice-body">
                  <div className="invoice-str" title={ev.sponsorInvoiceAddress}>
                    {ev.sponsorInvoiceAddress}
                  </div>
                  <div className="actions tight">
                    <CopyText value={ev.sponsorInvoiceAddress} label="Copy invoice" />
                    <button className="tlink" onClick={() => void checkFunding()} disabled={busy !== null}>
                      Check payment
                    </button>
                    {t.demoActive && (
                      <button className="btn small" onClick={() => void fundDemo()} disabled={busy !== null} data-testid="fund-sponsor">
                        {busy === 'fund' ? 'Funding' : 'Fund from demo wallet'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {!settledish && ev.status !== 'settling' && out.length > 0 && (
          <div className="pending">
            <div className="lh">
              <span>Not here yet</span>
              <span className="num">{out.length} holding</span>
            </div>
            {out.map((g) => (
              <div className={`row static${selected === g.id ? ' sel' : ''}`} key={g.id} data-guest-host={g.id}>
                <span className="nm">{g.attendeeName}</span>
                <span className="acts">
                  {g.status !== 'pending_hold' && doorsOpen && (
                    <button className="tlink small" onClick={() => void arrive(g.id)} disabled={busy !== null}>
                      Arrived
                    </button>
                  )}
                  {!cutoffPassed && (
                    <button className="tlink small" onClick={() => void releaseGuest(g.id)} disabled={busy !== null}>
                      Release
                    </button>
                  )}
                </span>
                <span className="am num">
                  {formatCkb(g.requiredStakeShannons)} <span className="meta small">CKB</span>
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="lh">
          <span>{ev.status === 'settled' ? 'Payouts' : 'Payouts if settled now'}</span>
          <span className="num">{ckbLabel(payoutTotal)}</span>
        </div>
        <div className="rows" data-testid="payout-list">
          {payoutRows.length ? payoutRows : <div className="row static muted">No payouts. Every hold goes back.</div>}
        </div>

        {kioskToken && !settledish && (
          <div className="kv keyrow">
            <span className="k">Door device key</span>
            <span className="v">
              <CopyText value={kioskToken} label="Copy key" />
            </span>
          </div>
        )}
        <DemoStrip />
      </div>
    </div>
  );
}
