// App-wide state: server health, events, the active event's live details,
// personas, persisted secrets, live telemetry, and toasts.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ApiError,
  api,
  errorMessage,
  type EventDetails,
  type Health,
  type InspectorState,
  type PublicParticipant,
  type PublicTurnupEvent,
  type ReputationRecord,
  type TelemetryEvent,
} from '../lib/api';
import {
  loadState,
  pruneToEvents,
  rsvpKey,
  saveState,
  type CustomPersona,
  type EventKeys,
  type Persisted,
  type RsvpKeys,
} from '../lib/storage';

export type Tab = 'event' | 'door' | 'passport' | 'host';

export interface Persona {
  id: string;
  name: string;
  pubkey: string;
  ckbAddress: string;
  /** Demo Fiber node id when this persona is a managed participant. */
  nodeId: string | null;
  custom: boolean;
}

export interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'error';
}

interface Ctx {
  health: Health | null;
  offline: boolean;
  serverNow: () => number;
  inspector: InspectorState | null;
  telemetry: TelemetryEvent[];
  events: PublicTurnupEvent[];
  eventsLoaded: boolean;
  activeEventId: string | null;
  setActiveEvent: (id: string | null) => void;
  details: EventDetails | null;
  detailsError: string | null;
  refresh: () => Promise<void>;
  refreshEvents: () => Promise<PublicTurnupEvent[]>;
  refreshInspector: () => Promise<void>;
  refreshHealth: () => Promise<Health | null>;
  tab: Tab;
  setTab: (t: Tab) => void;
  personas: Persona[];
  persona: Persona | null;
  setPersona: (id: string) => void;
  addCustomPersona: (p: CustomPersona) => void;
  reputation: ReputationRecord[];
  reputationFor: (pubkey: string | null | undefined) => ReputationRecord | null;
  store: Persisted;
  eventKeys: (eventId: string | null) => EventKeys;
  setEventKeys: (eventId: string, keys: EventKeys) => void;
  rsvpKeys: (eventId: string | null, pubkey: string | null | undefined) => RsvpKeys | null;
  setRsvpKeys: (eventId: string, pubkey: string, keys: RsvpKeys | null) => void;
  identityFor: (pubkey: string) => string | null;
  setIdentity: (pubkey: string, token: string) => void;
  adminToken: string | null;
  setAdminToken: (t: string | null) => void;
  demoActive: boolean;
  toast: (text: string, tone?: Toast['tone']) => void;
  toasts: Toast[];
  fail: (err: unknown) => string;
  inspectorOpen: boolean;
  setInspectorOpen: (v: boolean) => void;
  /** Incremented whenever a settlement completes in this session, used to replay droplets. */
  settleSignal: { eventId: string; n: number; at: number } | null;
  markSettled: (eventId: string) => void;
  /** True for a few seconds after this session watched the event settle: payouts count up once. */
  justSettled: (eventId: string) => boolean;
}

const TurnupContext = createContext<Ctx | null>(null);

export function useTurnup(): Ctx {
  const v = useContext(TurnupContext);
  if (!v) throw new Error('useTurnup outside provider');
  return v;
}

function readInitialAdminToken(persisted: Persisted): string | null {
  try {
    const q = new URLSearchParams(window.location.search).get('demoToken');
    if (q) return q;
  } catch {
    // ignore
  }
  const envToken = import.meta.env.VITE_DEMO_ADMIN_TOKEN as string | undefined;
  return persisted.adminToken ?? (envToken && envToken.length > 0 ? envToken : null);
}

export function TurnupProvider({ children }: { children: ReactNode }) {
  const [store, setStore] = useState<Persisted>(() => loadState());
  const [health, setHealth] = useState<Health | null>(null);
  const [offline, setOffline] = useState(false);
  const skew = useRef(0);
  const [inspector, setInspector] = useState<InspectorState | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryEvent[]>([]);
  const [events, setEvents] = useState<PublicTurnupEvent[]>([]);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [details, setDetails] = useState<EventDetails | null>(null);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [tab, setTabState] = useState<Tab>('event');
  const [reputation, setReputation] = useState<ReputationRecord[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [settleSignal, setSettleSignal] = useState<Ctx['settleSignal']>(null);
  const [adminToken, setAdminTokenState] = useState<string | null>(() => readInitialAdminToken(store));
  const storeRef = useRef(store);
  storeRef.current = store;

  const update = useCallback((fn: (s: Persisted) => Persisted) => {
    setStore((prev) => {
      const next = fn(prev);
      saveState(next);
      return next;
    });
  }, []);

  // Remove ?demoToken from the address bar once captured, and persist it.
  useEffect(() => {
    if (!adminToken) return;
    update((s) => (s.adminToken === adminToken ? s : { ...s, adminToken }));
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('demoToken')) {
        url.searchParams.delete('demoToken');
        window.history.replaceState(null, '', url.toString());
      }
    } catch {
      // ignore
    }
  }, [adminToken, update]);

  const serverNow = useCallback(() => Date.now() + skew.current, []);

  const toastSeq = useRef(0);
  const toast = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = ++toastSeq.current;
    setToasts((t) => [...t.slice(-2), { id, text, tone }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 6000 : 3800);
  }, []);
  const fail = useCallback(
    (err: unknown) => {
      const msg = errorMessage(err);
      toast(msg, 'error');
      return msg;
    },
    [toast],
  );

  const refreshHealth = useCallback(async () => {
    try {
      const h = await api.health();
      skew.current = h.timestamp - Date.now();
      setHealth(h);
      setOffline(false);
      return h;
    } catch {
      setOffline(true);
      return null;
    }
  }, []);

  const refreshInspector = useCallback(async () => {
    try {
      setInspector(await api.inspector());
    } catch {
      // Inspector is diagnostic; health shows connectivity.
    }
  }, []);

  const refreshReputation = useCallback(async () => {
    try {
      const r = await api.reputationList();
      setReputation(r.reputation);
    } catch {
      // keep last
    }
  }, []);

  const refreshEvents = useCallback(async () => {
    try {
      const { events: list } = await api.listEvents();
      const sorted = [...list].sort((a, b) => b.createdAt - a.createdAt);
      setEvents(sorted);
      setEventsLoaded(true);
      update((s) => {
        const pruned = pruneToEvents(s, sorted.map((e) => e.id));
        if (!pruned.activeEventId && sorted[0]) pruned.activeEventId = sorted[0].id;
        return pruned;
      });
      return sorted;
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) setOffline(true);
      return [];
    }
  }, [update]);

  const activeEventId = store.activeEventId;

  const fetchSeq = useRef(0);
  const refresh = useCallback(async () => {
    const s = storeRef.current;
    const id = s.activeEventId;
    if (!id) {
      setDetails(null);
      return;
    }
    const seq = ++fetchSeq.current;
    const keys = s.events[id] ?? {};
    const personaId = s.personaId;
    const persona = personaId ? personasRef.current.find((p) => p.id === personaId) : undefined;
    const rk = persona ? s.rsvps[rsvpKey(id, persona.pubkey)] : undefined;
    try {
      const d = await api.getEvent(id, { hostToken: keys.hostToken, rsvpSecret: rk?.rsvpSecret });
      if (seq !== fetchSeq.current) return;
      setDetails(d);
      setDetailsError(null);
    } catch (err) {
      if (seq !== fetchSeq.current) return;
      setDetailsError(errorMessage(err));
    }
  }, []);

  // Personas: demo participants (non-hub) + saved custom keys.
  const personas = useMemo<Persona[]>(() => {
    const parts: PublicParticipant[] = inspector?.participants ?? [];
    const managed = parts
      .filter((p) => p.role === 'attendee')
      .map<Persona>((p) => ({ id: p.id, name: p.name, pubkey: p.pubkey, ckbAddress: p.ckbAddress, nodeId: p.id, custom: false }));
    const custom = store.customPersonas.map<Persona>((p) => ({
      id: p.id,
      name: p.name,
      pubkey: p.pubkey,
      ckbAddress: '',
      nodeId: null,
      custom: true,
    }));
    return [...managed, ...custom];
  }, [inspector?.participants, store.customPersonas]);
  const personasRef = useRef(personas);
  personasRef.current = personas;

  const persona = useMemo(() => {
    if (personas.length === 0) return null;
    return personas.find((p) => p.id === store.personaId) ?? personas[0] ?? null;
  }, [personas, store.personaId]);

  useEffect(() => {
    if (persona && store.personaId !== persona.id) update((s) => ({ ...s, personaId: persona.id }));
  }, [persona, store.personaId, update]);

  // Boot + handle real camera QR scan (?checkin=<eventId>&token=<qrToken>).
  useEffect(() => {
    void (async () => {
      let scanned: { eventId: string; token: string } | null = null;
      try {
        const url = new URL(window.location.href);
        const evId = url.searchParams.get('checkin');
        const tok = url.searchParams.get('token');
        if (evId && tok) {
          scanned = { eventId: evId, token: tok };
          url.searchParams.delete('checkin');
          url.searchParams.delete('token');
          window.history.replaceState(null, '', url.toString());
        }
      } catch {
        // ignore
      }
      await refreshHealth();
      await Promise.all([refreshInspector(), refreshEvents(), refreshReputation()]);
      if (scanned) {
        update((s) => ({ ...s, activeEventId: scanned!.eventId }));
        setTabState('door');
        const cur = storeRef.current;
        const prefix = `${scanned.eventId}:`;
        const activeP = personasRef.current.find((p) => p.id === cur.personaId);
        const preferred = activeP ? cur.rsvps[rsvpKey(scanned.eventId, activeP.pubkey)] : undefined;
        const fallbackEntry = Object.entries(cur.rsvps).find(([k]) => k.startsWith(prefix));
        const rsvpSecret = preferred?.rsvpSecret ?? fallbackEntry?.[1]?.rsvpSecret ?? null;
        if (!rsvpSecret) {
          toast('Seat key is on the device that RSVPed. Open Door there to check in.', 'error');
          return;
        }
        try {
          await api.checkIn(scanned.eventId, scanned.token, rsvpSecret);
          toast('Checked in. Your hold was released at no charge.');
          await refresh();
        } catch (err) {
          fail(err);
        }
      }
    })();
  }, [refreshHealth, refreshInspector, refreshEvents, refreshReputation, update, toast, fail, refresh]);

  // Re-fetch details whenever the event, persona or tokens change.
  const personaPubkey = persona?.pubkey ?? null;
  const activeKeys = activeEventId ? store.events[activeEventId] : undefined;
  const activeRsvp = activeEventId && personaPubkey ? store.rsvps[rsvpKey(activeEventId, personaPubkey)] : undefined;
  useEffect(() => {
    if (!eventsLoaded) return;
    void refresh();
  }, [eventsLoaded, activeEventId, personaPubkey, activeKeys?.hostToken, activeRsvp?.rsvpSecret, refresh]);

  // Live telemetry SSE: log + debounced refresh of affected views.
  const lastSeq = useRef(0);
  const refreshTimer = useRef<number | null>(null);
  const slowTimer = useRef<number | null>(null);
  useEffect(() => {
    if (offline && !health) return;
    let es: EventSource | null = null;
    let retry: number | null = null;
    let closed = false;
    const connect = () => {
      if (closed) return;
      es = new EventSource(api.telemetryStreamUrl());
      es.addEventListener('telemetry', (msg) => {
        let ev: TelemetryEvent;
        try {
          ev = JSON.parse((msg as MessageEvent<string>).data) as TelemetryEvent;
        } catch {
          return;
        }
        const seq = ev.seq ?? 0;
        if (seq && seq <= lastSeq.current) return;
        if (seq) lastSeq.current = seq;
        setTelemetry((prev) => [ev, ...prev].slice(0, 80));
        const current = storeRef.current.activeEventId;
        if (!ev.eventId || ev.eventId === current) {
          if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
          refreshTimer.current = window.setTimeout(() => void refresh(), 180);
        }
        if (slowTimer.current) window.clearTimeout(slowTimer.current);
        slowTimer.current = window.setTimeout(() => {
          void refreshEvents();
          void refreshInspector();
          void refreshReputation();
        }, 600);
      });
      es.onerror = () => {
        // EventSource reconnects by itself while CONNECTING; rebuild if CLOSED.
        if (es && es.readyState === EventSource.CLOSED) {
          es.close();
          retry = window.setTimeout(connect, 3000);
        }
      };
    };
    connect();
    return () => {
      closed = true;
      es?.close();
      if (retry) window.clearTimeout(retry);
    };
  }, [offline, health, refresh, refreshEvents, refreshInspector, refreshReputation]);

  // Seed telemetry log from the inspector snapshot once.
  useEffect(() => {
    if (!inspector || telemetry.length > 0) return;
    const seeded = [...inspector.telemetry].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0));
    setTelemetry(seeded);
    lastSeq.current = Math.max(lastSeq.current, seeded[0]?.seq ?? 0);
  }, [inspector, telemetry.length]);

  // Keep phases (doors open, cutoff) honest as server time passes.
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 15_000);
    return () => window.clearInterval(t);
  }, [refresh]);

  const setActiveEvent = useCallback(
    (id: string | null) => {
      update((s) => ({ ...s, activeEventId: id }));
    },
    [update],
  );

  const setPersona = useCallback((id: string) => update((s) => ({ ...s, personaId: id })), [update]);
  const addCustomPersona = useCallback(
    (p: CustomPersona) =>
      update((s) => ({ ...s, customPersonas: [...s.customPersonas.filter((x) => x.id !== p.id), p], personaId: p.id })),
    [update],
  );

  const eventKeys = useCallback((eventId: string | null) => (eventId ? store.events[eventId] ?? {} : {}), [store.events]);
  const setEventKeys = useCallback(
    (eventId: string, keys: EventKeys) =>
      update((s) => ({ ...s, events: { ...s.events, [eventId]: { ...s.events[eventId], ...keys } } })),
    [update],
  );
  const rsvpKeys = useCallback(
    (eventId: string | null, pubkey: string | null | undefined) =>
      eventId && pubkey ? store.rsvps[rsvpKey(eventId, pubkey)] ?? null : null,
    [store.rsvps],
  );
  const setRsvpKeys = useCallback(
    (eventId: string, pubkey: string, keys: RsvpKeys | null) =>
      update((s) => {
        const rsvps = { ...s.rsvps };
        if (keys) rsvps[rsvpKey(eventId, pubkey)] = keys;
        else delete rsvps[rsvpKey(eventId, pubkey)];
        return { ...s, rsvps };
      }),
    [update],
  );
  const identityFor = useCallback((pubkey: string) => store.identities[pubkey.toLowerCase()] ?? null, [store.identities]);
  const setIdentity = useCallback(
    (pubkey: string, token: string) =>
      update((s) => ({ ...s, identities: { ...s.identities, [pubkey.toLowerCase()]: token } })),
    [update],
  );
  const setAdminToken = useCallback(
    (t: string | null) => {
      setAdminTokenState(t);
      update((s) => ({ ...s, adminToken: t }));
    },
    [update],
  );

  const reputationFor = useCallback(
    (pubkey: string | null | undefined) =>
      pubkey ? reputation.find((r) => r.attendeePubkey.toLowerCase() === pubkey.toLowerCase()) ?? null : null,
    [reputation],
  );

  const setTab = useCallback((t: Tab) => {
    setTabState(t);
    try {
      window.history.replaceState(null, '', `#${t}`);
    } catch {
      // ignore
    }
  }, []);
  useEffect(() => {
    const h = window.location.hash.replace('#', '');
    if (h === 'door' || h === 'passport' || h === 'host' || h === 'event') setTabState(h);
  }, []);

  const markSettled = useCallback((eventId: string) => {
    setSettleSignal((prev) => ({ eventId, n: (prev?.n ?? 0) + 1, at: Date.now() }));
  }, []);

  const demoActive = Boolean(health?.demoMode && adminToken);
  const justSettled = useCallback(
    (eventId: string) => Boolean(settleSignal && settleSignal.eventId === eventId && Date.now() - settleSignal.at < 5000),
    [settleSignal],
  );

  const value: Ctx = {
    health,
    offline,
    serverNow,
    inspector,
    telemetry,
    events,
    eventsLoaded,
    activeEventId,
    setActiveEvent,
    details: details && details.event.id === activeEventId ? details : null,
    detailsError,
    refresh,
    refreshEvents,
    refreshInspector,
    refreshHealth,
    tab,
    setTab,
    personas,
    persona,
    setPersona,
    addCustomPersona,
    reputation,
    reputationFor,
    store,
    eventKeys,
    setEventKeys,
    rsvpKeys,
    setRsvpKeys,
    identityFor,
    setIdentity,
    adminToken,
    setAdminToken,
    demoActive,
    toast,
    toasts,
    fail,
    inspectorOpen,
    setInspectorOpen,
    settleSignal,
    markSettled,
    justSettled,
  };

  return <TurnupContext.Provider value={value}>{children}</TurnupContext.Provider>;
}
