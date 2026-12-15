// Typed client for @turnup/server. Every route, header and payload mirrors
// packages/server/src/server.ts. Auth headers are attached per call, never
// globally: a host token on /cancel means "force" and on /checkin means
// "host override", so attendee actions must never carry it by accident.

import type {
  AttendanceMerkleProof,
  FiberInvoiceStatus,
  Hex,
  NodeBalanceSnapshot,
  PayoutRecord,
  PublicEventAttendeeSummary,
  PublicParticipant,
  PublicRsvpRecord,
  PublicTurnupEvent,
  ReputationRecord,
  RotatingQrPayload,
  SplitMode,
  TelemetryEvent,
} from '@turnup/shared';

export type {
  AttendanceMerkleProof,
  Hex,
  NodeBalanceSnapshot,
  PayoutRecord,
  PublicEventAttendeeSummary,
  PublicParticipant,
  PublicRsvpRecord,
  PublicTurnupEvent,
  ReputationRecord,
  RotatingQrPayload,
  SplitMode,
  TelemetryEvent,
};

export interface Health {
  ok: boolean;
  service: string;
  fiberMode: 'live' | 'simulated';
  ckbMode: 'testnet' | 'devnet' | 'offline';
  demoMode: boolean;
  publicSandbox?: boolean;
  clockOffsetMs: number;
  timestamp: number;
  lanOrigin?: string;
}

export interface EventStats {
  capacity: number;
  occupiedSeats: number;
  remainingSeats: number;
  checkedInCount: number;
  heldCount: number;
  pendingHoldCount: number;
  vipConfirmedCount: number;
  waitlistedCount: number;
  cancelledEarlyCount: number;
  noShowCount: number;
  expiredCount: number;
  totalForfeitedShannons: string;
  totalDistributedShannons: string;
  protocolFeeShannons: string;
}

/** A guest row as the UI sees it: host view has full records, public view has summaries. */
export type GuestRecord = PublicEventAttendeeSummary & Partial<PublicRsvpRecord>;

export interface EventDetails {
  event: PublicTurnupEvent;
  rsvps: GuestRecord[];
  attendees: PublicEventAttendeeSummary[];
  viewerRsvp?: PublicRsvpRecord | null;
  payouts: PayoutRecord[];
  stats: EventStats;
  viewer: 'public' | 'attendee' | 'host';
}

export interface CreateEventBody {
  title: string;
  description?: string;
  venue: string;
  hostId?: string;
  hostName?: string;
  hostPubkey: string;
  capacity: number;
  stakeShannons: string;
  sponsorPoolShannons?: string;
  splitMode: SplitMode;
  startsAt?: number;
  checkinCutoffAt?: number;
  earlyCancelDeadlineAt?: number;
}

export interface CreateEventResult {
  event: PublicTurnupEvent;
  hostToken: string;
  kioskToken: string;
}

export interface RsvpBody {
  attendeeId: string;
  attendeeName: string;
  attendeePubkey: string;
  attendeeCkbAddress: string;
  identityToken?: string;
  autoPayFromNodeId?: string;
}

export interface RsvpResult {
  rsvp: PublicRsvpRecord;
  rsvpSecret: string;
  identityToken?: string;
}

export interface CancelRsvpResult {
  rsvp: PublicRsvpRecord;
  promoted: PublicRsvpRecord | null;
}

export interface CheckInResult {
  rsvp: PublicRsvpRecord;
  event: PublicTurnupEvent;
  receiptSig: Hex;
}

export interface SponsorFundingResult {
  event: PublicTurnupEvent;
  funded: boolean;
  invoiceStatus: FiberInvoiceStatus;
}

export interface SettlementPreview {
  eventId: string;
  phase: string;
  checkedInCount: number;
  potentialNoShowCount: number;
  forfeitedPoolShannons: string;
  sponsorFundedShannons: string;
  totalPoolShannons: string;
  protocolFeeShannons: string;
  plannedPayouts: Array<{
    recipientId: string;
    recipientName: string;
    recipientPubkey: Hex;
    reason: PayoutRecord['reason'];
    amountShannons: string;
  }>;
}

export interface AttendanceProofResult {
  eventId: string;
  rsvpId: string;
  merkleRoot: Hex;
  proof: AttendanceMerkleProof;
  verified: boolean;
  valid: boolean;
}

export interface CkbStatus {
  mode: 'testnet' | 'devnet' | 'offline';
  rpcUrl: string;
  tipBlockNumber: string | null;
  contractDeployed: boolean;
  contractCodeHash: Hex;
  deployerAddress: string | null;
}

export interface InspectorState {
  fiberMode: 'live' | 'simulated';
  fiberCurrency: string;
  ckbMode: 'testnet' | 'devnet' | 'offline';
  cluster: NodeBalanceSnapshot[];
  participants: PublicParticipant[];
  ckb: CkbStatus;
  eventsCount: number;
  settledEventsCount: number;
  telemetry: TelemetryEvent[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface Auth {
  hostToken?: string | null;
  kioskToken?: string | null;
  adminToken?: string | null;
  rsvpSecret?: string | null;
  identityToken?: string | null;
}

export function authHeaders(auth: Auth = {}): Record<string, string> {
  const h: Record<string, string> = {};
  if (auth.hostToken) h['X-Host-Token'] = auth.hostToken;
  if (auth.kioskToken) h['X-Kiosk-Token'] = auth.kioskToken;
  if (auth.adminToken) h['X-Admin-Token'] = auth.adminToken;
  if (auth.rsvpSecret) h['X-Rsvp-Secret'] = auth.rsvpSecret;
  if (auth.identityToken) h['X-Identity-Token'] = auth.identityToken;
  return h;
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export function createApi(base = '', fetcher: Fetcher = (i, init) => fetch(i, init)) {
  async function request<T>(method: 'GET' | 'POST', path: string, opts: { auth?: Auth; body?: unknown } = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json', ...authHeaders(opts.auth) };
    let body: string | undefined;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body ?? {});
    }
    let res: Response;
    try {
      res = await fetcher(`${base}${path}`, { method, headers, body });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the Turnup server');
    }
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const d = (data ?? {}) as { code?: string; message?: string; error?: { code?: string; message?: string } };
      throw new ApiError(
        res.status,
        d.error?.code ?? d.code ?? 'HTTP_ERROR',
        d.error?.message ?? d.message ?? `Request failed (${res.status})`,
      );
    }
    return data as T;
  }

  const enc = encodeURIComponent;

  return {
    health: () => request<Health>('GET', '/api/health'),
    inspector: () => request<InspectorState>('GET', '/api/inspector'),
    setClock: (offsetMs: number, adminToken: string) =>
      request<{ ok: boolean; offsetMs: number; now: number }>('POST', '/api/admin/clock', {
        auth: { adminToken },
        body: { offsetMs },
      }),

    listEvents: () => request<{ events: PublicTurnupEvent[] }>('GET', '/api/events'),
    createEvent: (body: CreateEventBody) => request<CreateEventResult>('POST', '/api/events', { body }),
    getEvent: (id: string, auth: Pick<Auth, 'hostToken' | 'rsvpSecret'> = {}) =>
      request<EventDetails>('GET', `/api/events/${enc(id)}`, { auth }),
    fundSponsor: (id: string, hostToken: string, demo?: { payerNodeId: string; adminToken: string }) =>
      request<SponsorFundingResult>('POST', `/api/events/${enc(id)}/sponsor/fund`, {
        auth: { hostToken, adminToken: demo?.adminToken },
        body: demo ? { payerNodeId: demo.payerNodeId } : {},
      }),

    sandboxCloseDoors: (eventId: string, hostToken: string) =>
      request<{ ok: boolean; offsetMs: number; now: number }>('POST', `/api/events/${enc(eventId)}/sandbox-close-doors`, {
        auth: { hostToken },
        body: {},
      }),
    sandboxFundSponsor: (eventId: string, hostToken: string) =>
      request<SponsorFundingResult>('POST', `/api/events/${enc(eventId)}/sponsor/fund`, {
        auth: { hostToken },
        body: { sandboxPay: true },
      }),
    rsvp: (id: string, body: RsvpBody, adminToken?: string | null) =>
      request<RsvpResult>('POST', `/api/events/${enc(id)}/rsvp`, {
        auth: { adminToken: body.autoPayFromNodeId ? adminToken : null },
        body,
      }),
    getRsvp: (rsvpId: string, auth: Pick<Auth, 'hostToken' | 'rsvpSecret'>) =>
      request<{ rsvp: PublicRsvpRecord }>('GET', `/api/rsvps/${enc(rsvpId)}`, { auth }),
    syncRsvp: (rsvpId: string) => request<{ rsvp: PublicRsvpRecord }>('POST', `/api/rsvps/${enc(rsvpId)}/sync`),
    sandboxPayRsvp: (rsvpId: string, rsvpSecret: string) =>
      request<{ rsvp: PublicRsvpRecord }>('POST', `/api/rsvps/${enc(rsvpId)}/sandbox-pay`, {
        auth: { rsvpSecret },
        body: { rsvpSecret },
      }),
    /** Attendee self-cancel. Deliberately never sends a host token. */
    cancelRsvp: (rsvpId: string, rsvpSecret: string) =>
      request<CancelRsvpResult>('POST', `/api/rsvps/${enc(rsvpId)}/cancel`, {
        auth: { rsvpSecret },
        body: { rsvpSecret },
      }),
    /** Host release (force). */
    hostReleaseRsvp: (rsvpId: string, hostToken: string) =>
      request<CancelRsvpResult>('POST', `/api/rsvps/${enc(rsvpId)}/cancel`, { auth: { hostToken } }),

    getQr: (id: string, auth: Pick<Auth, 'hostToken' | 'kioskToken'>) =>
      request<{ qr: RotatingQrPayload }>('GET', `/api/events/${enc(id)}/qr`, { auth }),
    qrStreamUrl: (id: string, token: string) => `${base}/api/events/${enc(id)}/qr/stream?token=${enc(token)}`,
    /** Attendee check-in with their own secret. */
    checkIn: (id: string, qrToken: string, rsvpSecret: string) =>
      request<CheckInResult>('POST', `/api/events/${enc(id)}/checkin`, {
        auth: { rsvpSecret },
        body: { qrToken, rsvpSecret },
      }),
    /** Host / kiosk override check-in for a named RSVP. */
    hostCheckIn: (id: string, rsvpId: string, qrToken: string, auth: Pick<Auth, 'hostToken' | 'kioskToken'>) =>
      request<CheckInResult>('POST', `/api/events/${enc(id)}/checkin`, { auth, body: { rsvpId, qrToken } }),

    settlementPreview: (id: string, hostToken: string) =>
      request<SettlementPreview>('GET', `/api/events/${enc(id)}/settlement/preview`, { auth: { hostToken } }),
    settle: (id: string, hostToken: string) =>
      request<EventDetails>('POST', `/api/events/${enc(id)}/settle`, { auth: { hostToken } }),
    resumeSettle: (id: string, hostToken: string) =>
      request<EventDetails>('POST', `/api/events/${enc(id)}/settle/resume`, { auth: { hostToken } }),
    cancelEvent: (id: string, hostToken: string) =>
      request<EventDetails>('POST', `/api/events/${enc(id)}/cancel`, { auth: { hostToken } }),
    retryAnchor: (id: string, hostToken: string) =>
      request<{ event: PublicTurnupEvent }>('POST', `/api/events/${enc(id)}/anchor/retry`, { auth: { hostToken } }),
    retryPayout: (payoutId: string, hostToken: string, confirmResend = false) =>
      request<{ payout: PayoutRecord }>('POST', `/api/payouts/${enc(payoutId)}/retry`, {
        auth: { hostToken },
        body: { confirmResend },
      }),

    proof: (id: string, rsvpId: string) =>
      request<AttendanceProofResult>('GET', `/api/events/${enc(id)}/proof/${enc(rsvpId)}`),
    reputationList: () => request<{ reputation: ReputationRecord[] }>('GET', '/api/reputation'),
    reputation: (pubkey: string) => request<{ reputation: ReputationRecord }>('GET', `/api/reputation/${enc(pubkey)}`),
    telemetryStreamUrl: () => `${base}/api/telemetry/stream`,
  };
}

export type Api = ReturnType<typeof createApi>;

export const api = createApi('');

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return friendlyError(err);
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}

const FRIENDLY: Record<string, string> = {
  NETWORK_ERROR: 'Cannot reach the Turnup server. Check that it is running.',
  PUBKEY_OWNERSHIP_REQUIRED: 'This key already has a history here. Use the device that first RSVPed with it.',
  DUPLICATE_RSVP: 'You already have a seat request for this event.',
  EVENT_CLOSED: 'RSVPs for this event have closed.',
  EVENT_NOT_OPEN: 'This event is no longer taking RSVPs.',
  CHECKIN_NOT_OPEN: 'Doors are not open yet. Check-in opens 15 minutes before the start.',
  CHECKIN_CLOSED: 'Check-in has closed for this event.',
  INVALID_QR_TOKEN: 'That door code expired. Try again with the fresh one.',
  SETTLEMENT_TOO_EARLY: 'Settlement opens once check-in closes.',
  UNAUTHORIZED: 'This device does not have permission for that.',
};

export function friendlyError(err: ApiError): string {
  return FRIENDLY[err.code] ?? err.message;
}
