import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { useTurnup, type Tab } from '../app/store';
import { api, ApiError, type GuestRecord } from '../lib/api';
import { ckbLabel, formatCkb, formatDateTime, formatTime, relativeTime, toBigInt } from '../lib/format';
import { HoldButton } from '../components/HoldButton';
import { CopyText, CountUp, QrSvg, Stamp, usePunch } from '../components/bits';
import type { MembraneRenderer } from '../membrane/renderer';
import type { EventScene } from '../membrane/scene';
import { isSeat } from '../membrane/scene';
import { STAMP_LABEL, STATUS_LABEL, acceptsRsvps, myGuest } from '../app/derive';

interface Props {
  scene: EventScene | null;
  renderer: MutableRefObject<MembraneRenderer | null>;
  selected: string | null;
  setSelected: (id: string | null) => void;
  goTab: (t: Tab) => void;
  onCreate: () => void;
}

export function EventPane({ scene, renderer, selected, setSelected, goTab, onCreate }: Props) {
  const t = useTurnup();
  const { details, persona } = t;
  const punch = usePunch(Boolean(details));
  const lockingRef = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);

  const me = myGuest(details, persona?.pubkey);
  const keys = t.rsvpKeys(details?.event.id ?? null, persona?.pubkey);
  const rep = t.reputationFor(persona?.pubkey);
  const multiplier = rep?.stakeMultiplier ?? 1;

  const onProgress = useCallback(
    (p: number) => {
      const r = renderer.current;
      if (!r || !scene?.holdKey) return;
      if (lockingRef.current) return;
      if (p <= 0) r.setHold(null, 0);
      else r.setHold(scene.holdKey, p * scene.holdLevel);
    },
    [renderer, scene?.holdKey, scene?.holdLevel],
  );

  const lock = useCallback(async () => {
    if (!details || !persona) return;
    const holdKey = scene?.holdKey ?? null;
    lockingRef.current = true;
    if (holdKey) renderer.current?.snap(holdKey);
    try {
      const autoPay = t.demoActive && persona.nodeId ? persona.nodeId : undefined;
      const res = await api.rsvp(
        details.event.id,
        {
          attendeeId: persona.id,
          attendeeName: persona.name,
          attendeePubkey: persona.pubkey,
          attendeeCkbAddress: persona.ckbAddress,
          identityToken: t.identityFor(persona.pubkey) ?? undefined,
          autoPayFromNodeId: autoPay,
        },
        t.adminToken,
      );
      t.setRsvpKeys(details.event.id, persona.pubkey, { rsvpId: res.rsvp.id, rsvpSecret: res.rsvpSecret });
      if (res.identityToken) t.setIdentity(persona.pubkey, res.identityToken);
      const st = res.rsvp.status;
      t.toast(
        st === 'held'
          ? `Seat locked. ${ckbLabel(res.rsvp.requiredStakeShannons)} on hold, not spent.`
          : st === 'vip_confirmed'
            ? 'Seat confirmed. No hold needed.'
            : st === 'waitlisted'
              ? `You are number ${res.rsvp.waitlistPosition ?? ''} on the waitlist.`
              : 'Seat reserved. Pay the hold to lock it.',
      );
      await t.refresh();
    } catch (err) {
      t.fail(err);
      if (err instanceof ApiError && err.code === 'DUPLICATE_RSVP') await t.refresh();
    } finally {
      lockingRef.current = false;
      renderer.current?.setHold(null, 0);
    }
  }, [details, persona, scene?.holdKey, renderer, t]);

  const release = useCallback(async () => {
    if (!me || !keys) return;
    setBusy('release');
    try {
      const res = await api.cancelRsvp(me.id, keys.rsvpSecret);
      t.toast(
        res.promoted
          ? `Seat released, nothing charged. ${res.promoted.attendeeName} moved up from the waitlist.`
          : 'Seat released. Nothing was charged.',
      );
      await t.refresh();
    } catch (err) {
      t.fail(err);
    } finally {
      setBusy(null);
    }
  }, [me, keys, t]);

  // Watch an unpaid Hold Invoice until it is paid or expires.
  const pending = me?.status === 'pending_hold' && keys ? me.id : null;
  useEffect(() => {
    if (!pending) return;
    let stop = false;
    const tick = async () => {
      try {
        const { rsvp } = await api.syncRsvp(pending);
        if (!stop && rsvp.status !== 'pending_hold') {
          stop = true;
          t.toast(rsvp.status === 'held' ? 'Payment received. Your seat is locked.' : 'The hold window ended.');
          void t.refresh();
        }
      } catch {
        // transient: keep watching
      }
    };
    const iv = window.setInterval(() => void tick(), 3000);
    return () => {
      stop = true;
      window.clearInterval(iv);
    };
  }, [pending, t]);

  if (!t.eventsLoaded) return <div className="pane" aria-busy="true" />;
  if (!details) {
    return (
      <div className="pane">
        <div className="lead">
          <div className="title">Turnup</div>
          <div className="meta">RSVP for free, unless you flake.</div>
          <h1 className="hl">{t.events.length ? 'Loading the room' : 'No events yet'}</h1>
          <p className="sub">
            {t.events.length
              ? ''
              : 'Hosts set a small refundable hold. Guests who come pay nothing. No-shows fund the people who turned up.'}
          </p>
          {!t.events.length && (
            <div className="actions">
              <button className="btn" onClick={onCreate} data-testid="create-cta">
                Create an event
              </button>
            </div>
          )}
          {t.detailsError && <p className="err">{t.detailsError}</p>}
        </div>
      </div>
    );
  }

  const ev = details.event;
  const now = t.serverNow();
  const stats = details.stats;
  const personaStake = toBigInt(ev.stakeShannons) * BigInt(multiplier);
  const full = stats.remainingSeats <= 0;
  const canCancel =
    me && keys && ['held', 'pending_hold', 'vip_confirmed', 'waitlisted'].includes(me.status) && now < ev.earlyCancelDeadlineAt && acceptsRsvps(ev);
  const payoutMine = me ? toBigInt(me.payoutReceivedShannons) : 0n;

  let hl = '';
  let sub = '';
  let actions: ReactNode = null;

  if (ev.status === 'cancelled') {
    hl = 'This event was cancelled';
    sub = 'Every hold was released. Nobody was charged.';
  } else if (ev.status === 'settled' || ev.status === 'settling') {
    hl = ev.status === 'settling' ? 'Settling now' : `${ev.title} is closed`;
    if (me?.status === 'checked_in') {
      sub = payoutMine > 0n ? 'You came, so your hold was never charged. Your share from no-shows:' : 'You came, so your hold was never charged.';
    } else if (me?.status === 'no_show_settled') {
      sub = `You missed it. Your ${ckbLabel(me.requiredStakeShannons)} went to ${ev.splitMode === 'venue_recovery' ? 'the venue' : 'the people who came'}.`;
    } else {
      sub = 'Everyone who came got their hold back at the door.';
    }
    actions = (
      <>
        {me?.status === 'checked_in' && payoutMine > 0n && (
          <span className="payout-big">
            <CountUp shannons={payoutMine} prefix="+" animate={t.justSettled(ev.id)} delay={1250} /> CKB
          </span>
        )}
        <button className="btn ghost" onClick={() => goTab('passport')}>
          See your passport
        </button>
        {me && (me.status === 'checked_in' || me.status === 'no_show_settled') && ev.status === 'settled' && (
          <button className="tlink" onClick={() => goTab('passport')} data-testid="proof-link">
            Verify attendance proof
          </button>
        )}
      </>
    );
  } else if (!me || !['pending_hold', 'held', 'vip_confirmed', 'checked_in', 'waitlisted'].includes(me.status)) {
    const left = stats.remainingSeats;
    if (ev.phase === 'cutoff_passed') {
      hl = 'Doors are closed';
      sub = 'Check-in has ended. The host settles the holds next.';
    } else {
      hl = full ? 'The room is full' : left === 1 ? 'One seat left' : `${left} seats left`;
      sub = full
        ? 'Join the waitlist. Nothing is held unless a seat opens up for you.'
        : multiplier === 0
          ? 'Your Show-Up Score means you hold nothing. Just confirm your seat.'
          : `Free if you come. If you skip it, the ${ckbLabel(personaStake)} hold goes to ${ev.splitMode === 'venue_recovery' ? 'the venue' : 'the people who showed up'}.`;
      if (me?.status === 'cancelled_early') sub = `You released a seat earlier, nothing was charged. ${sub}`;
      if (me?.status === 'expired') sub = `Your last hold was not paid in time. ${sub}`;
      const label = full ? 'Hold to join waitlist' : multiplier === 0 ? 'Confirm VIP seat' : `Hold to lock ${ckbLabel(personaStake)} seat`;
      actions = (
        <>
          <HoldButton label={label} onProgress={onProgress} onComplete={lock} disabled={!persona} testId="hold-btn" />
          <span className="meta small">Free to cancel until {formatTime(ev.earlyCancelDeadlineAt)}</span>
        </>
      );
    }
  } else if (me.status === 'pending_hold') {
    hl = 'Pay the hold to lock it';
    sub = `Scan with a Fiber wallet. ${ckbLabel(me.requiredStakeShannons)} is held, not spent, and released when you check in.`;
    actions = (
      <InvoicePanel
        guest={me}
        now={now}
        onRelease={canCancel ? release : null}
        busy={busy === 'release'}
        rsvpSecret={keys?.rsvpSecret ?? null}
      />
    );
  } else if (me.status === 'held' || me.status === 'vip_confirmed') {
    hl = me.status === 'held' ? 'Your seat is held' : 'Your seat is confirmed';
    sub =
      me.status === 'held'
        ? `${ckbLabel(me.requiredStakeShannons)} is on hold, not spent. It is released the moment you check in at the door.`
        : 'No hold needed with your Show-Up Score. See you there.';
    actions = (
      <>
        <button className="btn" onClick={() => goTab('door')} data-testid="go-door">
          Go to the door
        </button>
        {canCancel && (
          <button className="tlink" onClick={release} disabled={busy === 'release'} data-testid="release-btn">
            {busy === 'release' ? 'Releasing' : 'Release seat, free'}
          </button>
        )}
      </>
    );
  } else if (me.status === 'checked_in') {
    hl = 'You’re in';
    sub = `Checked in at ${me.checkedInAt ? formatTime(me.checkedInAt) : 'the door'}. Your hold was released. You paid nothing.`;
    actions = (
      <button className="btn ghost" onClick={() => goTab('passport')}>
        See your passport
      </button>
    );
  } else if (me.status === 'waitlisted') {
    hl = `Number ${me.waitlistPosition ?? ''} on the waitlist`;
    sub = 'If a seat opens, it is offered to you first. Nothing is held until then.';
    actions = canCancel ? (
      <button className="tlink" onClick={release} disabled={busy === 'release'}>
        Leave the waitlist
      </button>
    ) : null;
  }

  // Guest list: you first, then seats, then waitlist.
  const guests = details.rsvps.filter((g) => isSeat(g) || g.status === 'waitlisted');
  const ordered = [
    ...guests.filter((g) => g.id === me?.id),
    ...guests.filter((g) => g.id !== me?.id && isSeat(g)),
    ...guests.filter((g) => g.id !== me?.id && g.status === 'waitlisted'),
  ];
  const animatePayouts = t.justSettled(ev.id);

  return (
    <div className="pane">
      <div className="lead">
        <div className="title">{ev.title}</div>
        <div className="meta">
          {formatDateTime(ev.startsAt)} · {ev.venue}
        </div>
        <h1 className="hl" data-testid="event-hl">
          {hl}
        </h1>
        <p className="sub">{sub}</p>
        <div className="actions">{actions}</div>
      </div>
      <div className="list">
        <div className="lh">
          <span>Guests</span>
          <span className="num">
            {stats.occupiedSeats} of {ev.capacity} seats
            {stats.waitlistedCount ? ` · ${stats.waitlistedCount} waiting` : ''}
          </span>
        </div>
        <div className="rows" data-testid="guest-list">
          {ordered.map((g, i) => (
            <GuestRow
              key={g.id}
              g={g}
              mine={g.id === me?.id}
              open={selected === g.id}
              onToggle={() => setSelected(selected === g.id ? null : g.id)}
              punch={punch(g.id, g.status)}
              animatePayout={animatePayouts}
              delay={1250 + i * 90}
              stake={ev.stakeShannons}
            />
          ))}
          {ordered.length === 0 && <div className="row static muted">Nobody yet. The first seat is yours.</div>}
          {ev.capacity > (scene?.shownSeats ?? ev.capacity) && (
            <div className="row static muted">The room shows the first {scene?.shownSeats} seats.</div>
          )}
        </div>
      </div>
    </div>
  );
}

function GuestRow({
  g,
  mine,
  open,
  onToggle,
  punch,
  animatePayout,
  delay,
  stake,
}: {
  g: GuestRecord;
  mine: boolean;
  open: boolean;
  onToggle: () => void;
  punch: boolean;
  animatePayout: boolean;
  delay: number;
  stake: string;
}) {
  const t = useTurnup();
  const rep = t.reputationFor(g.attendeePubkey);
  const payout = toBigInt(g.payoutReceivedShannons);
  let amount: ReactNode;
  let plus = false;
  if (g.status === 'checked_in') {
    plus = payout > 0n;
    amount = payout > 0n ? <CountUp shannons={payout} prefix="+" animate={animatePayout} delay={delay} /> : '0';
  } else if (g.status === 'no_show_settled') amount = `−${formatCkb(g.requiredStakeShannons)}`;
  else if (g.status === 'held' || g.status === 'pending_hold') amount = formatCkb(g.requiredStakeShannons);
  // Waitlisted, released or VIP: nothing is held.
  else amount = '0';
  const tierTxt =
    g.reputationTier === 'vip'
      ? 'No hold needed'
      : g.reputationTier === 'flaker'
        ? `Holds ${ckbLabel(g.requiredStakeShannons)}, twice the usual`
        : `Holds ${ckbLabel(toBigInt(stake) * BigInt(g.stakeMultiplier))}`;
  const total = rep ? rep.attendedCount + rep.noShowCount : 0;
  const desc = rep && total > 0
    ? `Show-Up Score ${rep.reliabilityScore}%, came to ${rep.attendedCount} of ${total}. ${tierTxt}.`
    : `First event on Turnup. ${tierTxt}.`;
  return (
    <>
      <button className={`row${open ? ' sel' : ''}`} data-guest={g.id} aria-expanded={open} onClick={onToggle}>
        <span className="nm">
          {g.attendeeName}
          {mine && <span className="you"> (you)</span>}
        </span>
        <span className="st">
          {punch ? <Stamp text={STAMP_LABEL[g.status] ?? g.status} punch soft={g.status === 'no_show_settled'} /> : STATUS_LABEL[g.status] ?? g.status}
        </span>
        <span className={`am num${plus ? ' plus' : ''}`}>
          {amount} <span className="meta small">CKB</span>
        </span>
      </button>
      <div className={`detail${open ? ' open' : ''}`}>
        <div>
          <p>{desc}</p>
          {g.status === 'waitlisted' && <p>Waitlist position {g.waitlistPosition}.</p>}
          {g.status === 'checked_in' && g.checkedInAt && <p>Checked in at {formatTime(g.checkedInAt)}, hold released at no charge.</p>}
        </div>
      </div>
    </>
  );
}

function InvoicePanel({
  guest,
  now,
  onRelease,
  busy,
  rsvpSecret,
}: {
  guest: GuestRecord;
  now: number;
  onRelease: (() => void) | null;
  busy: boolean;
  rsvpSecret: string | null;
}) {
  const t = useTurnup();
  const [paying, setPaying] = useState(false);
  const invoice = guest.invoiceAddress ?? null;
  if (!invoice) {
    return <p className="meta small">Open this device again to see the hold invoice.</p>;
  }
  const builtInPayer = Boolean(
    t.inspector?.participants.some(
      (p) => p.role !== 'hub' && p.pubkey.toLowerCase() === guest.attendeePubkey.toLowerCase(),
    ),
  );
  const canSandboxPay = Boolean(t.health?.publicSandbox && rsvpSecret && builtInPayer);
  const payFromSandbox = async () => {
    if (!rsvpSecret) return;
    setPaying(true);
    try {
      await api.sandboxPayRsvp(guest.id, rsvpSecret);
      t.toast('Hold locked via Testnet Fiber wallet.');
      await t.refresh();
    } catch (err) {
      t.fail(err);
    } finally {
      setPaying(false);
    }
  };
  return (
    <div className="invoice" data-testid="invoice-panel">
      <QrSvg value={invoice} label="Hold invoice" className="invoice-qr" />
      <div className="invoice-body">
        <div className="kv">
          <span className="k">Hold</span>
          <span className="v num">{ckbLabel(guest.requiredStakeShannons)}</span>
        </div>
        <div className="kv">
          <span className="k">Pay within</span>
          <span className="v num">{guest.holdDeadlineAt ? relativeTime(guest.holdDeadlineAt, now).replace(/^in /, '') : 'a few minutes'}</span>
        </div>
        <div className="kv">
          <span className="k">Status</span>
          <span className="v">
            <span className="watch" aria-hidden="true" /> Waiting for payment
          </span>
        </div>
        <div className="invoice-str" title={invoice}>
          {invoice}
        </div>
        <div className="actions tight">
          {canSandboxPay && (
            <button
              className="btn small"
              type="button"
              onClick={() => void payFromSandbox()}
              disabled={paying}
              data-testid="sandbox-pay"
            >
              {paying ? 'Paying' : 'Pay from Testnet wallet'}
            </button>
          )}
          <CopyText value={invoice} label="Copy invoice" />
          {onRelease && (
            <button className="tlink" onClick={onRelease} disabled={busy}>
              Release seat, free
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
