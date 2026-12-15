import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { useTurnup, type Tab } from '../app/store';
import { api, type RotatingQrPayload } from '../lib/api';
import { ckbLabel, formatTime } from '../lib/format';
import { QrSvg, Stamp } from '../components/bits';
import type { MembraneRenderer } from '../membrane/renderer';
import { myGuest } from '../app/derive';

const DOORS_EARLY_MS = 15 * 60 * 1000;

export interface DoorQrState {
  qr: RotatingQrPayload | null;
  token: string | null;
  live: boolean;
  fetchFresh: () => Promise<RotatingQrPayload | null>;
  applyToken: (token: string) => void;
}

/** Rotating door code: SSE push, re-aligned to each 10 s window with a fetch at validUntil. */
export function useDoorQr(enabled: boolean): DoorQrState {
  const t = useTurnup();
  const ev = t.details?.event ?? null;
  const keys = t.eventKeys(ev?.id ?? null);
  const token = keys.kioskToken ?? keys.hostToken ?? null;
  const tokenAuth = keys.kioskToken ? { kioskToken: keys.kioskToken } : { hostToken: keys.hostToken ?? null };
  const [qr, setQr] = useState<RotatingQrPayload | null>(null);
  const [live, setLive] = useState(false);
  const open = Boolean(ev && (ev.status === 'open' || ev.status === 'checkin_open'));
  const evId = ev?.id ?? null;
  const authRef = useRef(tokenAuth);
  authRef.current = tokenAuth;

  const fetchFresh = useCallback(async () => {
    if (!evId || !token) return null;
    try {
      const { qr: fresh } = await api.getQr(evId, authRef.current);
      setQr(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, [evId, token]);

  useEffect(() => {
    setQr(null);
    setLive(false);
    if (!enabled || !evId || !token || !open) return;
    const es = new EventSource(api.qrStreamUrl(evId, token));
    es.addEventListener('qr', (msg) => {
      try {
        const data = JSON.parse((msg as MessageEvent<string>).data) as { qr: RotatingQrPayload };
        setQr((cur) => (cur && cur.windowIndex >= data.qr.windowIndex ? cur : data.qr));
        setLive(true);
      } catch {
        // ignore malformed frame
      }
    });
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) setLive(false);
    };
    return () => es.close();
  }, [enabled, evId, token, open]);

  // Window alignment: the stream ticks from connect time, so fetch exactly at rollover.
  const validUntil = qr?.validUntil ?? null;
  useEffect(() => {
    if (!enabled || !validUntil || !open) return;
    const wait = Math.max(60, validUntil - t.serverNow() + 60);
    const timer = window.setTimeout(() => void fetchFresh(), wait);
    return () => window.clearTimeout(timer);
  }, [enabled, validUntil, open, fetchFresh, t]);

  const applyToken = useCallback(
    (tok: string) => {
      if (evId) t.setEventKeys(evId, { kioskToken: tok.trim() });
    },
    [evId, t],
  );

  return { qr: open ? qr : null, token, live, fetchFresh, applyToken };
}

export function DoorOverlay({ qr, state }: { qr: DoorQrState; state: 'none' | 'held' | 'in' }) {
  const t = useTurnup();
  const arc = useRef<SVGCircleElement>(null);
  const cap = useRef<HTMLDivElement>(null);
  const validUntil = qr.qr?.validUntil ?? 0;
  const showQr = state === 'held' && qr.qr;

  useEffect(() => {
    if (!showQr) return;
    let raf = 0;
    const tick = () => {
      const left = Math.max(0, Math.min(10_000, validUntil - t.serverNow()));
      if (arc.current) arc.current.style.strokeDashoffset = (1256.6 * (1 - left / 10_000)).toFixed(1);
      if (cap.current) cap.current.textContent = `New code in ${Math.max(1, Math.ceil(left / 1000))}s`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [showQr, validUntil, t]);

  return (
    <div className="door on">
      {showQr && (
        <svg className="ring" viewBox="0 0 412 412" aria-hidden="true">
          <circle cx="206" cy="206" r="200" stroke="rgba(195,213,174,.12)" strokeWidth="2" />
          <circle
            ref={arc}
            cx="206"
            cy="206"
            r="200"
            stroke="#C3D5AE"
            strokeWidth="2.5"
            transform="rotate(-90 206 206)"
            strokeDasharray="1256.6"
            strokeDashoffset="0"
          />
        </svg>
      )}
      {showQr ? (() => {
        const localHost = window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
        const baseOrigin = localHost && t.health?.lanOrigin ? t.health.lanOrigin : window.location.origin;
        const scanUrl = `${baseOrigin}/?checkin=${encodeURIComponent(qr.qr!.eventId)}&token=${encodeURIComponent(qr.qr!.token)}#door`;
        return (
          <div className="cellqr" key={qr.qr!.windowIndex} data-testid="door-qr">
            <QrSvg value={scanUrl} label="Door code" />
            <div className="cap num" ref={cap}>
              New code in 10s
            </div>
          </div>
        );
      })() : state === 'in' ? (
        <div className="cellqr">
          <div className="big">You&rsquo;re in</div>
          <div className="cap">Hold released · 0 CKB charged</div>
          <Stamp text="Checked in" punch />
        </div>
      ) : (
        <div className="cellqr dim">
          <div className="big">{qr.token ? 'No code yet' : 'Scan at the door'}</div>
          <div className="cap">
            {qr.token ? 'The door opens with the event' : "Point your camera at the host's screen"}
          </div>
        </div>
      )}
    </div>
  );
}

export function DoorPane({
  qr,
  renderer,
  goTab,
}: {
  qr: DoorQrState;
  renderer: MutableRefObject<MembraneRenderer | null>;
  goTab: (t: Tab) => void;
}) {
  const t = useTurnup();
  const { details, persona } = t;
  const [busy, setBusy] = useState(false);
  const [pasted, setPasted] = useState('');
  const [kioskFormOpen, setKioskFormOpen] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const me = myGuest(details, persona?.pubkey);
  const keys = t.rsvpKeys(details?.event.id ?? null, persona?.pubkey);

  useEffect(() => setReceipt(null), [details?.event.id, persona?.id]);

  if (!details) {
    return (
      <div className="pane">
        <div className="lead">
          <div className="title">Door</div>
          <h1 className="hl">No event selected</h1>
          <p className="sub">Pick or create an event first.</p>
        </div>
      </div>
    );
  }
  const ev = details.event;
  const now = t.serverNow();
  const opensAt = ev.startsAt - DOORS_EARLY_MS;
  const doorsOpen = now >= opensAt && now <= ev.checkinCutoffAt;
  const meta = `${ev.title} · doors ${formatTime(opensAt)} to ${formatTime(ev.checkinCutoffAt)}`;

  const scan = async () => {
    if (!me || !keys) return;
    setBusy(true);
    try {
      const fresh = (await qr.fetchFresh()) ?? qr.qr;
      if (!fresh) throw new Error('No door code available');
      const res = await api.checkIn(ev.id, fresh.token, keys.rsvpSecret);
      setReceipt(res.receiptSig);
      renderer.current?.snap('pass');
      t.toast('Checked in. Your hold was released, nothing charged.');
      await t.refresh();
    } catch (err) {
      t.fail(err);
    } finally {
      setBusy(false);
    }
  };

  let hl = '';
  let sub = '';
  let actions: ReactNode = null;

  if (me?.status === 'checked_in') {
    hl = 'Checked in';
    sub = `Scanned at ${me.checkedInAt ? formatTime(me.checkedInAt) : 'the door'}. Your ${ckbLabel(me.requiredStakeShannons)} hold went straight back. Nothing was charged.`;
    const sig = receipt ?? me.checkinReceiptSig ?? null;
    actions = (
      <>
        <button className="btn ghost" onClick={() => goTab('event')}>
          Back to the room
        </button>
        {sig && <span className="meta small">Signed door receipt saved</span>}
      </>
    );
  } else if (ev.status === 'settled' || ev.status === 'cancelled' || ev.phase === 'cutoff_passed') {
    hl = 'Doors are closed';
    sub = 'There is no code to show for this event any more.';
  } else if (me && (me.status === 'held' || me.status === 'vip_confirmed')) {
    if (qr.token) {
      hl = doorsOpen ? 'Scan the door code' : 'Doors are not open yet';
      sub = doorsOpen
        ? 'The code changes every 10 seconds, so a screenshot will not get anyone else in. Scanning releases your hold at no charge.'
        : `Check-in opens at ${formatTime(opensAt)}, 15 minutes before the start.`;
      actions = keys ? (
        <button className="btn" onClick={scan} disabled={busy || !doorsOpen || !qr.qr} data-testid="scan-btn">
          {busy ? 'Releasing hold' : 'Scan & release $0 hold'}
        </button>
      ) : (
        <span className="meta small">This device does not hold {persona?.name}&rsquo;s pass.</span>
      );
    } else {
      hl = doorsOpen ? 'Scan at the door' : 'Doors are not open yet';
      sub = doorsOpen
        ? "Point your phone camera at the host's rotating Door QR when you arrive. Only the host displays the code; scanning releases your hold at $0."
        : `Check-in opens at ${formatTime(opensAt)}, 15 minutes before the start. Point your phone camera at the host's Door QR when you arrive.`;
      actions = keys ? (
        <span className="meta small">Your seat pass is ready on this device.</span>
      ) : (
        <span className="meta small">
          Open Turnup on the device that RSVPed as {persona?.name} so your check-in pass is ready.
        </span>
      );
    }
  } else if (me?.status === 'pending_hold') {
    hl = 'Pay the hold first';
    sub = 'Your seat is reserved. The door pass works once the hold is paid.';
    actions = (
      <button className="btn ghost" onClick={() => goTab('event')}>
        Pay the hold
      </button>
    );
  } else {
    hl = 'Hold a seat first';
    sub = 'Your door pass works once your seat is held.';
    actions = (
      <button className="btn" onClick={() => goTab('event')}>
        Hold a seat
      </button>
    );
  }

  return (
    <div className="pane">
      <div className="lead">
        <div className="title">Door</div>
        <div className="meta">{meta}</div>
        <h1 className="hl" data-testid="door-hl">
          {hl}
        </h1>
        <p className="sub">{sub}</p>
        <div className="actions">{actions}</div>
        {!qr.token && ev.status !== 'settled' && ev.status !== 'cancelled' && (
          <div className="kiosk-setup">
            <button
              className="tlink small"
              type="button"
              aria-expanded={kioskFormOpen}
              onClick={() => setKioskFormOpen((open) => !open)}
            >
              {kioskFormOpen ? 'Hide door screen setup' : 'Setting up a host door screen?'}
            </button>
            {kioskFormOpen && (
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (pasted.trim()) qr.applyToken(pasted);
                }}
              >
                <input
                  className="field mono"
                  placeholder="Door device key"
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                  spellCheck={false}
                  aria-label="Door device key"
                />
                <button className="btn small" type="submit">
                  Unlock
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
