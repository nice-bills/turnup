import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TurnupProvider, useTurnup, type Tab } from './store';
import { Stage } from '../membrane/Stage';
import type { MembraneRenderer } from '../membrane/renderer';
import { assignSlots, buildDoorScene, buildEventScene, buildPassportScene, settlementRoutes } from '../membrane/scene';
import { MAX_SEAT_CELLS } from '../membrane/layout';
import { canRsvpNow, myGuest } from './derive';
import { EventPane } from '../tabs/EventPane';
import { DoorOverlay, DoorPane, useDoorQr } from '../tabs/DoorPane';
import { PassportPane, usePassportHistory } from '../tabs/PassportPane';
import { HostPane } from '../tabs/HostPane';
import { Inspector } from '../tabs/Inspector';
import { PersonaMenu } from '../components/PersonaMenu';

export function App() {
  return (
    <TurnupProvider>
      <Shell />
    </TurnupProvider>
  );
}

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'event', label: 'Event' },
  { id: 'door', label: 'Door' },
  { id: 'passport', label: 'Passport' },
  { id: 'host', label: 'Host' },
];

function usePill(dep: unknown) {
  const wrap = useRef<HTMLElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const place = useCallback(() => {
    const w = wrap.current;
    const p = pill.current;
    if (!w || !p) return;
    const btn = w.querySelector<HTMLElement>('[aria-selected="true"], [aria-pressed="true"]');
    if (!btn) return;
    p.style.width = `${btn.offsetWidth}px`;
    p.style.transform = `translateX(${btn.offsetLeft}px)`;
  }, []);
  useLayoutEffect(place, [dep, place]);
  useEffect(() => {
    window.addEventListener('resize', place);
    void document.fonts?.ready.then(place);
    return () => window.removeEventListener('resize', place);
  }, [place]);
  return { wrap, pill };
}

function Shell() {
  const t = useTurnup();
  const { details, persona, tab } = t;
  const renderer = useRef<MembraneRenderer | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [passportSel, setPassportSel] = useState<number | null>(null);
  const slotMaps = useRef(new Map<string, Map<string, number>>());
  const tabs = usePill(tab);

  // Stable seat slots per event.
  const slots = useMemo(() => {
    if (!details) return new Map<string, number>();
    const id = details.event.id;
    const prev = slotMaps.current.get(id) ?? new Map<string, number>();
    const next = assignSlots(prev, details.rsvps, Math.min(MAX_SEAT_CELLS, details.event.capacity));
    slotMaps.current.set(id, next);
    return next;
  }, [details]);

  const rep = t.reputationFor(persona?.pubkey);
  const canRsvp = canRsvpNow(details, persona?.pubkey);
  const eventScene = useMemo(() => {
    if (!details) return null;
    return buildEventScene({
      details,
      slots,
      personaPubkey: persona?.pubkey ?? null,
      personaName: persona?.name ?? null,
      selectedGuestId: selected,
      canRsvp,
      personaMultiplier: rep?.stakeMultiplier ?? 1,
    });
  }, [details, slots, persona?.pubkey, persona?.name, selected, canRsvp, rep?.stakeMultiplier]);

  const me = myGuest(details, persona?.pubkey);
  const doorQr = useDoorQr(tab === 'door');
  const passport = usePassportHistory(tab === 'passport');

  const doorState: 'none' | 'held' | 'in' =
    me?.status === 'checked_in' ? 'in' : doorQr.qr && details && (details.event.status === 'open' || details.event.status === 'checkin_open') ? 'held' : 'none';

  const scene = useMemo(() => {
    if (tab === 'door') return { id: 'door', ...buildDoorScene(doorState) };
    if (tab === 'passport') return { id: 'passport', ...buildPassportScene(passport.groups, passportSel) };
    const s = eventScene;
    if (!s) return { id: 'empty', targets: buildDoorScene('none').targets, bounds: {} };
    return { id: `event:${details?.event.id ?? 'none'}`, targets: s.targets, bounds: s.bounds };
  }, [tab, doorState, passport.groups, passportSel, eventScene, details?.event.id]);

  // Settlement droplets when this session sees an event flip to settled.
  const lastStatus = useRef<{ id: string; status: string } | null>(null);
  useEffect(() => {
    if (!details || !eventScene) return;
    const prev = lastStatus.current;
    lastStatus.current = { id: details.event.id, status: details.event.status };
    if (prev && prev.id === details.event.id && prev.status !== 'settled' && details.event.status === 'settled') {
      const routes = settlementRoutes(details, eventScene.guestToKey);
      window.setTimeout(() => renderer.current?.burst(routes.from, routes.to), 120);
      t.markSettled(details.event.id);
    }
  }, [details, eventScene, t]);

  // Pulse a cell whenever a guest checks in. The first snapshot of each event only primes.
  const lastChecked = useRef<{ eventId: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (!details || !eventScene) return;
    const ids = new Set(details.rsvps.filter((g) => g.status === 'checked_in').map((g) => g.id));
    const prev = lastChecked.current;
    if (prev && prev.eventId === details.event.id) {
      for (const id of ids) {
        if (prev.ids.has(id)) continue;
        const key = eventScene.guestToKey.get(id);
        if (key) renderer.current?.pulse(key, 1);
      }
    }
    lastChecked.current = { eventId: details.event.id, ids };
  }, [details, eventScene]);

  const replaySettlement = useCallback(() => {
    if (!details || !eventScene) return;
    const routes = settlementRoutes(details, eventScene.guestToKey);
    renderer.current?.burst(routes.from, routes.to);
  }, [details, eventScene]);

  const onSelectCell = useCallback(
    (key: string) => {
      if (tab === 'passport') {
        const i = Number(key.slice(1));
        setPassportSel((cur) => (cur === i ? null : i));
        return;
      }
      if (tab === 'door') return;
      const id = eventScene?.keyToGuest.get(key);
      if (!id) return;
      setSelected((cur) => (cur === id ? null : id));
      if (window.innerWidth < 980) {
        document.querySelector(`[data-guest="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    },
    [tab, eventScene],
  );

  const stageLabel =
    tab === 'passport'
      ? 'Your Show-Up history shown as cells. Bright cells are events you came to.'
      : tab === 'door'
        ? 'Door code for check-in.'
        : details
          ? `Guests at ${details.event.title} shown as cells. Bright cells are checked in. Dark cells with a fill are holding a seat.`
          : 'No event selected.';

  const goTab = (id: Tab) => {
    if (id !== tab) setSelected(null);
    t.setTab(id);
  };

  return (
    <>
      <header className="top">
        <div className="brand">Turnup</div>
        <EventSwitcher
          onNew={() => {
            setCreateOpen(true);
            goTab('host');
          }}
        />
        <nav className="tabs" role="tablist" aria-label="Sections" ref={tabs.wrap}>
          <span className="pill" aria-hidden="true" ref={tabs.pill} />
          {TABS.map((x) => (
            <button key={x.id} role="tab" aria-selected={tab === x.id} onClick={() => goTab(x.id)} data-tab={x.id}>
              {x.label}
            </button>
          ))}
        </nav>
        <div className="top-right">
          <PersonaMenu />
          <button className="insp-btn" onClick={() => t.setInspectorOpen(true)} aria-controls="drawer" aria-expanded={t.inspectorOpen}>
            Inspector
          </button>
        </div>
      </header>
      {t.offline && <div className="banner">Cannot reach the Turnup server. Retrying when it is back.</div>}
      <main className="wrap">
        <Stage
          sceneId={scene.id}
          targets={scene.targets}
          bounds={scene.bounds}
          label={stageLabel}
          onSelect={onSelectCell}
          onReady={(r) => {
            renderer.current = r;
          }}
          overlay={tab === 'door' ? <DoorOverlay qr={doorQr} state={doorState} /> : null}
        />
        <section className="side">
          {tab === 'event' && (
            <EventPane
              scene={eventScene}
              renderer={renderer}
              selected={selected}
              setSelected={setSelected}
              goTab={goTab}
              onCreate={() => {
                setCreateOpen(true);
                goTab('host');
              }}
            />
          )}
          {tab === 'door' && <DoorPane qr={doorQr} renderer={renderer} goTab={goTab} />}
          {tab === 'passport' && <PassportPane data={passport} selected={passportSel} setSelected={setPassportSel} />}
          {tab === 'host' && (
            <HostPane
              scene={eventScene}
              renderer={renderer}
              selected={selected}
              setSelected={setSelected}
              createOpen={createOpen}
              setCreateOpen={setCreateOpen}
              replay={replaySettlement}
            />
          )}
        </section>
      </main>
      <Inspector />
      <div className="toasts" aria-live="polite">
        {t.toasts.map((x) => (
          <div key={x.id} className={`toast ${x.tone}`}>
            {x.text}
          </div>
        ))}
      </div>
    </>
  );
}

function EventSwitcher({ onNew }: { onNew: () => void }) {
  const t = useTurnup();
  if (!t.eventsLoaded) return <div className="evswitch" aria-hidden="true" />;
  return (
    <div className="evswitch">
      {t.events.length > 1 ? (
        <label className="select">
          <span className="sr">Event</span>
          <select value={t.activeEventId ?? ''} onChange={(e) => t.setActiveEvent(e.target.value || null)} data-testid="event-select">
            {t.events.map((e) => (
              <option key={e.id} value={e.id}>
                {e.title}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <button className="tlink small" onClick={onNew} data-testid="new-event">
        + New event
      </button>
    </div>
  );
}
