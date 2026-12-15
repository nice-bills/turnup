// Durable per-device state: host/kiosk tokens per event, RSVP secrets per
// (event, persona), identity tokens per pubkey, plus UI preferences.
// Every access is guarded: storage can be missing or throw (private mode).

export interface EventKeys {
  hostToken?: string;
  kioskToken?: string;
}

export interface RsvpKeys {
  rsvpId: string;
  rsvpSecret: string;
}

export interface CustomPersona {
  id: string;
  name: string;
  pubkey: string;
}

export interface Persisted {
  version: 1;
  activeEventId: string | null;
  personaId: string | null;
  customPersonas: CustomPersona[];
  events: Record<string, EventKeys>;
  /** key: `${eventId}|${pubkey}` */
  rsvps: Record<string, RsvpKeys>;
  /** key: lowercase pubkey */
  identities: Record<string, string>;
  adminToken: string | null;
}

export const STORAGE_KEY = 'turnup.web.v1';

export function emptyState(): Persisted {
  return {
    version: 1,
    activeEventId: null,
    personaId: null,
    customPersonas: [],
    events: {},
    rsvps: {},
    identities: {},
    adminToken: null,
  };
}

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function safeStore(): KV | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadState(store: KV | null = safeStore()): Persisted {
  if (!store) return emptyState();
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<Persisted>;
    if (!parsed || parsed.version !== 1) return emptyState();
    const base = emptyState();
    return {
      ...base,
      ...parsed,
      customPersonas: Array.isArray(parsed.customPersonas) ? parsed.customPersonas : [],
      events: isRecord(parsed.events) ? (parsed.events as Persisted['events']) : {},
      rsvps: isRecord(parsed.rsvps) ? (parsed.rsvps as Persisted['rsvps']) : {},
      identities: isRecord(parsed.identities) ? (parsed.identities as Persisted['identities']) : {},
    };
  } catch {
    return emptyState();
  }
}

export function saveState(state: Persisted, store: KV | null = safeStore()): void {
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or blocked: state still lives in memory for this session.
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function rsvpKey(eventId: string, pubkey: string): string {
  return `${eventId}|${pubkey.toLowerCase()}`;
}

/** Drop tokens and secrets for events the server no longer knows about. */
export function pruneToEvents(state: Persisted, knownEventIds: Iterable<string>): Persisted {
  const known = new Set(knownEventIds);
  const events: Persisted['events'] = {};
  for (const [id, keys] of Object.entries(state.events)) if (known.has(id)) events[id] = keys;
  const rsvps: Persisted['rsvps'] = {};
  for (const [k, v] of Object.entries(state.rsvps)) {
    const eventId = k.split('|')[0] ?? '';
    if (known.has(eventId)) rsvps[k] = v;
  }
  return {
    ...state,
    events,
    rsvps,
    activeEventId: state.activeEventId && known.has(state.activeEventId) ? state.activeEventId : null,
  };
}
