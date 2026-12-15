import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeStringEqual } from '@turnup/shared';
import type { TelemetryEvent } from '@turnup/shared';
import type { CheckInAttendeeInput, CreateEventInput, RsvpForEventInput, TurnupService } from './engine.js';
import { TurnupError } from './engine.js';

export interface HttpServerOptions {
  maxBodyBytes?: number;
  sseKeepAliveMs?: number;
  sseBacklogLimit?: number;
  demoMode?: boolean;
  adminToken?: string;
  staticDir?: string | null;
  requireAdminForCreate?: boolean;
  createEventRateLimit?: { max: number; windowMs: number };
  publicSandbox?: boolean;
}

type JsonObject = Record<string, unknown>;
interface RequestAuth {
  hostToken: string | null;
  kioskToken: string | null;
  adminToken: string | null;
  queryToken: string | null;
}
interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  auth: RequestAuth;
  params: Record<string, string>;
}
interface RouteDef {
  method: string;
  pattern: string[];
  handle: (rc: RouteContext) => Promise<void> | void;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff',
};

function resolveDefaultStaticDir(): string | null {
  const envDir = process.env.TURNUP_WEB_DIST;
  if (envDir && existsSync(envDir)) return resolve(envDir);
  const here = fileURLToPath(new URL('.', import.meta.url));
  return [resolve(here, '../../../web/dist'), resolve(here, '../../web/dist'), resolve(process.cwd(), 'packages/web/dist')]
    .find((c) => existsSync(resolve(c, 'index.html'))) ?? null;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Last-Event-ID, X-Host-Token, X-Kiosk-Token, X-Admin-Token, X-Rsvp-Secret, X-Identity-Token',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setCorsHeaders(res);
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function openSseStream(res: ServerResponse): void {
  setCorsHeaders(res);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

const errorBody = (code: string, message: string) => ({ error: { code, message }, code, message });

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof TurnupError) {
    sendJson(res, err.statusCode, errorBody(err.code, err.message));
    return;
  }
  sendJson(res, 500, errorBody('INTERNAL_ERROR', 'Internal server error'));
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<JsonObject> {
  return new Promise<JsonObject>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBodyBytes) {
        fail(new TurnupError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBodyBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolvePromise({});
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return rejectPromise(new TurnupError(400, 'INVALID_JSON', 'Request body must be a JSON object'));
        }
        resolvePromise(parsed as JsonObject);
      } catch {
        rejectPromise(new TurnupError(400, 'INVALID_JSON', 'Request body is not valid JSON'));
      }
    });
    req.on('error', fail);
  });
}

const getString = (body: JsonObject, key: string): string => (typeof body[key] === 'string' ? (body[key] as string) : '');
const asStringOrUndefined = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

function asOptionalTimestamp(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TurnupError(400, 'VALIDATION_ERROR', `${field} must be an integer millisecond timestamp`);
  }
  return value;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new TurnupError(400, 'INVALID_PATH', 'Malformed URL segment');
  }
}

function headerValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function extractAuth(req: IncomingMessage, url: URL): RequestAuth {
  const authz = headerValue(req, 'authorization');
  const bearer = authz ? /^Bearer\s+(.+)$/i.exec(authz.trim())?.[1]?.trim() ?? null : null;
  return {
    hostToken: headerValue(req, 'x-host-token') ?? bearer,
    kioskToken: headerValue(req, 'x-kiosk-token') ?? bearer,
    adminToken: headerValue(req, 'x-admin-token'),
    queryToken: url.searchParams.get('token'),
  };
}

function readRsvpSecret(req: IncomingMessage, url: URL, body?: JsonObject): string | undefined {
  return (
    (body ? asStringOrUndefined(body.rsvpSecret) : undefined) ??
    url.searchParams.get('rsvpSecret') ??
    headerValue(req, 'x-rsvp-secret') ??
    undefined
  );
}

const route = (method: string, path: string, handle: RouteDef['handle']): RouteDef => ({
  method,
  pattern: path.split('/').filter(Boolean),
  handle,
});

function matchRoute(
  routes: readonly RouteDef[],
  method: string,
  segments: string[],
): { route: RouteDef; params: Record<string, string> } | null {
  for (const r of routes) {
    if (r.method !== method || r.pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < r.pattern.length; i++) {
      const pat = r.pattern[i]!;
      if (pat.startsWith(':')) params[pat.slice(1)] = segments[i]!;
      else if (pat !== segments[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

export function createTurnupHttpServer(service: TurnupService, options: HttpServerOptions = {}): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const sseKeepAliveMs = options.sseKeepAliveMs ?? 15_000;
  const sseBacklogLimit = options.sseBacklogLimit ?? 50;
  const demoMode = options.demoMode ?? process.env.TURNUP_DEMO_MODE === '1';
  const publicSandbox = options.publicSandbox ?? process.env.TURNUP_PUBLIC_SANDBOX === '1';
  const adminToken = options.adminToken ?? process.env.TURNUP_ADMIN_TOKEN ?? '';
  const requireAdminForCreate = options.requireAdminForCreate ?? process.env.TURNUP_REQUIRE_ADMIN_FOR_CREATE === '1';
  const createRateMax = options.createEventRateLimit?.max ?? 30;
  const createRateWindowMs = options.createEventRateLimit?.windowMs ?? 10 * 60 * 1000;
  const createTimestamps: number[] = [];
  const sandboxRateMax = 30;
  const sandboxRateWindowMs = 60_000;
  const sandboxTimestamps: number[] = [];
  const staticDir = options.staticDir === undefined ? resolveDefaultStaticDir() : options.staticDir;

  const isAdmin = (auth: RequestAuth): boolean =>
    Boolean(adminToken && timingSafeStringEqual(auth.adminToken, adminToken));

  const requireDemoAdmin = (auth: RequestAuth, feature: string): void => {
    if (!demoMode) throw new TurnupError(403, 'DEMO_MODE_DISABLED', `${feature} requires TURNUP_DEMO_MODE=1`);
    if (!isAdmin(auth)) throw new TurnupError(401, 'UNAUTHORIZED', `Valid admin token required for ${feature}`);
  };

  const requireHostEvent = (eventId: string, auth: RequestAuth) => {
    const event = service.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    if (!service.verifyHostToken(event, auth.hostToken)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid host token required');
    }
    return event;
  };

  const requireKioskOrHostEvent = (eventId: string, auth: RequestAuth, allowQueryToken = false) => {
    const event = service.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    const hostTok = auth.hostToken ?? (allowQueryToken ? auth.queryToken : null);
    const kioskTok = auth.kioskToken ?? (allowQueryToken ? auth.queryToken : null);
    if (!service.verifyHostToken(event, hostTok) && !service.verifyKioskToken(event, kioskTok)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid kiosk or host token required');
    }
    return event;
  };

  const checkCreateRateLimit = (auth: RequestAuth): void => {
    if (requireAdminForCreate && !isAdmin(auth)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid admin token required to create events');
    }
    if (service.ckb.mode === 'offline' || isAdmin(auth)) return;
    const now = Date.now();
    while (createTimestamps.length > 0 && now - createTimestamps[0]! > createRateWindowMs) createTimestamps.shift();
    if (createTimestamps.length >= createRateMax) {
      throw new TurnupError(429, 'RATE_LIMITED', 'Event creation rate limit exceeded; retry later');
    }
    createTimestamps.push(now);
  };

  const requirePublicSandbox = (): void => {
    if (!publicSandbox) throw new TurnupError(403, 'SANDBOX_DISABLED', 'Public sandbox mode is disabled');
  };

  const checkSandboxRateLimit = (): void => {
    const now = Date.now();
    while (sandboxTimestamps.length > 0 && now - sandboxTimestamps[0]! > sandboxRateWindowMs) sandboxTimestamps.shift();
    if (sandboxTimestamps.length >= sandboxRateMax) {
      throw new TurnupError(429, 'RATE_LIMITED', 'Public sandbox rate limit exceeded; retry shortly');
    }
    sandboxTimestamps.push(now);
  };

  const tryServeStatic = (pathname: string, res: ServerResponse): boolean => {
    if (!staticDir || pathname.startsWith('/api/') || pathname === '/api') return false;
    const safeRoot = resolve(staticDir);
    let candidate = resolve(safeRoot, pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
    if (candidate !== safeRoot && !candidate.startsWith(safeRoot + sep)) return false;
    if (!existsSync(candidate) || statSync(candidate).isDirectory()) {
      if (pathname.startsWith('/assets/')) return false;
      candidate = resolve(safeRoot, 'index.html');
      if (!existsSync(candidate)) return false;
    }
    const content = readFileSync(candidate);
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[extname(candidate).toLowerCase()] ?? 'application/octet-stream');
    res.setHeader('Content-Length', content.length);
    res.setHeader('Cache-Control', candidate.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    res.end(content);
    return true;
  };

  const resolveLanOrigin = (req: IncomingMessage): string | undefined => {
    const explicit = process.env.TURNUP_PUBLIC_ORIGIN?.trim();
    if (explicit) return explicit.replace(/\/+$/, '');
    const lanIp = Object.values(networkInterfaces())
      .flat()
      .find((n) => n && n.family === 'IPv4' && !n.internal)?.address;
    if (!lanIp) return undefined;
    const port = req.socket.localPort;
    return port && port !== 80 ? `http://${lanIp}:${port}` : `http://${lanIp}`;
  };

  const routes: RouteDef[] = [
    route('GET', '/api/health', ({ req, res }) => sendJson(res, 200, {
      ok: true, service: 'turnup-server', fiberMode: service.fiber.mode, ckbMode: service.ckb.mode,
      demoMode, publicSandbox, clockOffsetMs: service.getClockOffset(), timestamp: service.currentNow(),
      lanOrigin: resolveLanOrigin(req),
    })),
    route('GET', '/api/inspector', async ({ res }) => sendJson(res, 200, await service.getInspectorState())),
    route('POST', '/api/admin/clock', async ({ req, res, auth }) => {
      requireDemoAdmin(auth, 'Demo clock');
      const body = await readJsonBody(req, maxBodyBytes);
      if (typeof body.offsetMs !== 'number' || !Number.isFinite(body.offsetMs)) {
        throw new TurnupError(400, 'VALIDATION_ERROR', 'offsetMs must be a finite number');
      }
      const now = service.setClockOffset(body.offsetMs);
      sendJson(res, 200, { ok: true, offsetMs: service.getClockOffset(), now });
    }),
    route('GET', '/api/telemetry/stream', ({ req, res, url }) => {
      openSseStream(res);
      const eventIdFilter = url.searchParams.get('eventId') ?? undefined;
      const lastHeader = headerValue(req, 'last-event-id') ?? url.searchParams.get('lastEventId');
      const parsed = lastHeader ? Number.parseInt(lastHeader, 10) : NaN;
      const lastSeq = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      let cleaned = false;
      let unsub = () => {};
      const cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(keepAlive); unsub(); };
      const writeEvent = (ev: TelemetryEvent) => {
        if (res.writableEnded || res.destroyed) return;
        if (eventIdFilter && ev.eventId !== eventIdFilter) return;
        if (lastSeq > 0 && ev.seq !== undefined && ev.seq <= lastSeq) return;
        try { res.write(`id: ${ev.seq ?? ev.id}\nevent: telemetry\ndata: ${JSON.stringify(ev)}\n\n`); } catch { cleanup(); }
      };
      const keepAlive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) { try { res.write(': keepalive\n\n'); } catch { cleanup(); } }
      }, sseKeepAliveMs);
      keepAlive.unref?.();
      const backlog = lastSeq > 0
        ? service.getTelemetrySince(lastSeq, eventIdFilter, sseBacklogLimit)
        : service.getRecentTelemetry(sseBacklogLimit, eventIdFilter);
      for (const ev of backlog) writeEvent(ev);
      unsub = service.subscribeTelemetry(writeEvent);
      req.on('close', cleanup);
      res.on('close', cleanup);
    }),
    route('GET', '/api/events', ({ res }) => sendJson(res, 200, { events: service.listEvents() })),
    route('POST', '/api/events', async ({ req, res, auth }) => {
      checkCreateRateLimit(auth);
      const body = await readJsonBody(req, maxBodyBytes);
      const input: CreateEventInput = {
        title: getString(body, 'title'),
        description: asStringOrUndefined(body.description),
        venue: getString(body, 'venue'),
        hostId: asStringOrUndefined(body.hostId),
        hostName: asStringOrUndefined(body.hostName),
        hostPubkey: getString(body, 'hostPubkey') as CreateEventInput['hostPubkey'],
        capacity: typeof body.capacity === 'number' ? body.capacity : Number(body.capacity),
        stakeShannons: typeof body.stakeShannons === 'number' || typeof body.stakeShannons === 'string' ? String(body.stakeShannons) : '',
        sponsorPoolShannons: body.sponsorPoolShannons !== undefined ? String(body.sponsorPoolShannons) : undefined,
        splitMode: getString(body, 'splitMode') as CreateEventInput['splitMode'],
        startsAt: asOptionalTimestamp(body.startsAt, 'startsAt'),
        checkinCutoffAt: asOptionalTimestamp(body.checkinCutoffAt, 'checkinCutoffAt'),
        earlyCancelDeadlineAt: asOptionalTimestamp(body.earlyCancelDeadlineAt, 'earlyCancelDeadlineAt'),
      };
      sendJson(res, 201, await service.createEvent(input));
    }),
    route('GET', '/api/events/:id', ({ req, res, url, auth, params }) => sendJson(
      res, 200,
      service.getEventDetails(params.id!, { isHost: service.verifyHostToken(params.id!, auth.hostToken), rsvpSecret: readRsvpSecret(req, url) }),
    )),
    route('GET', '/api/events/:id/qr', ({ res, auth, params }) => {
      requireKioskOrHostEvent(params.id!, auth);
      sendJson(res, 200, { qr: service.getLiveDoorQr(params.id!) });
    }),
    route('GET', '/api/events/:id/qr/stream', ({ req, res, auth, params }) => {
      requireKioskOrHostEvent(params.id!, auth, true);
      openSseStream(res);
      let cleaned = false;
      const cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(timer); };
      const pushQr = () => {
        if (res.writableEnded || res.destroyed) return;
        try { const qr = service.getLiveDoorQr(params.id!); res.write(`id: ${qr.windowIndex}\nevent: qr\ndata: ${JSON.stringify({ qr })}\n\n`); } catch { cleanup(); }
      };
      const timer = setInterval(pushQr, 10_000);
      timer.unref?.();
      pushQr();
      req.on('close', cleanup);
      res.on('close', cleanup);
    }),
    route('POST', '/api/events/:id/sponsor/fund', async ({ req, res, auth, params }) => {
      requireHostEvent(params.id!, auth);
      const body = await readJsonBody(req, maxBodyBytes);
      if (body.sandboxPay === true) {
        requirePublicSandbox();
        checkSandboxRateLimit();
        sendJson(res, 200, await service.fundSponsorPool(params.id!, { payerNodeId: 'host' }));
        return;
      }
      const payerNodeId = asStringOrUndefined(body.payerNodeId);
      if (payerNodeId) requireDemoAdmin(auth, 'payerNodeId');
      sendJson(res, 200, await service.fundSponsorPool(params.id!, { payerNodeId }));
    }),
    route('POST', '/api/events/:id/sandbox-close-doors', ({ res, auth, params }) => {
      requirePublicSandbox();
      checkSandboxRateLimit();
      const event = requireHostEvent(params.id!, auth);
      const now = service.currentNow();
      let offsetMs = service.getClockOffset();
      let outNow = now;
      if (now <= event.checkinCutoffAt) {
        offsetMs = offsetMs + (event.checkinCutoffAt - now) + 2_000;
        outNow = service.setClockOffset(offsetMs);
      }
      sendJson(res, 200, { ok: true, offsetMs, now: outNow });
    }),
    route('POST', '/api/events/:id/rsvp', async ({ req, res, auth, params }) => {
      const body = await readJsonBody(req, maxBodyBytes);
      const autoPayFromNodeId = asStringOrUndefined(body.autoPayFromNodeId);
      let demoAdminVerified = false;
      if (autoPayFromNodeId) { requireDemoAdmin(auth, 'autoPayFromNodeId'); demoAdminVerified = true; }
      const input: RsvpForEventInput = {
        eventId: params.id!,
        attendeeId: getString(body, 'attendeeId'),
        attendeeName: getString(body, 'attendeeName'),
        attendeePubkey: getString(body, 'attendeePubkey') as RsvpForEventInput['attendeePubkey'],
        attendeeCkbAddress: getString(body, 'attendeeCkbAddress'),
        identityToken: asStringOrUndefined(body.identityToken) ?? headerValue(req, 'x-identity-token') ?? undefined,
        demoAdminVerified,
        allowDemoPersonaWithoutToken: demoMode || publicSandbox,
        autoPayFromNodeId,
      };
      sendJson(res, 201, await service.rsvpForEvent(input));
    }),
    route('GET', '/api/rsvps/:id', ({ req, res, url, auth, params }) => sendJson(res, 200, {
      rsvp: service.getRsvpForViewer(params.id!, { hostToken: auth.hostToken, rsvpSecret: readRsvpSecret(req, url) }),
    })),
    route('POST', '/api/rsvps/:id/sync', async ({ res, params }) =>
      sendJson(res, 200, { rsvp: await service.syncExternalHoldPayment(params.id!) })),
    route('POST', '/api/rsvps/:id/sandbox-pay', async ({ req, res, url, params }) => {
      requirePublicSandbox();
      checkSandboxRateLimit();
      const body = await readJsonBody(req, maxBodyBytes);
      const rsvpSecret = readRsvpSecret(req, url, body);
      if (!rsvpSecret) throw new TurnupError(401, 'UNAUTHORIZED', 'Valid rsvpSecret required');
      sendJson(res, 200, await service.sandboxPayHold(params.id!, rsvpSecret));
    }),
    route('POST', '/api/rsvps/:id/cancel', async ({ req, res, url, auth, params }) => {
      const force = service.verifyHostToken(service.getRsvpOwnerEventId(params.id!), auth.hostToken);
      const body = await readJsonBody(req, maxBodyBytes);
      sendJson(res, 200, await service.cancelRsvpEarly(params.id!, { rsvpSecret: readRsvpSecret(req, url, body), force }));
    }),
    route('POST', '/api/events/:id/checkin', async ({ req, res, auth, params }) => {
      const hostOverride = service.verifyHostToken(params.id!, auth.hostToken) || service.verifyKioskToken(params.id!, auth.kioskToken);
      const body = await readJsonBody(req, maxBodyBytes);
      const input: CheckInAttendeeInput = {
        eventId: params.id!,
        attendeeId: asStringOrUndefined(body.attendeeId),
        rsvpId: asStringOrUndefined(body.rsvpId),
        qrToken: getString(body, 'qrToken'),
        rsvpSecret: asStringOrUndefined(body.rsvpSecret) ?? headerValue(req, 'x-rsvp-secret') ?? undefined,
        hostOverride,
      };
      sendJson(res, 200, await service.checkInAttendee(input));
    }),
    route('GET', '/api/events/:id/settlement/preview', ({ res, auth, params }) => {
      requireHostEvent(params.id!, auth);
      sendJson(res, 200, service.previewSettlement(params.id!));
    }),
    route('POST', '/api/events/:id/settle', async ({ res, auth, params }) => {
      requireHostEvent(params.id!, auth);
      sendJson(res, 200, await service.closeAndSettleEvent(params.id!));
    }),
    route('POST', '/api/events/:id/settle/resume', async ({ res, auth, params }) => {
      requireHostEvent(params.id!, auth);
      sendJson(res, 200, await service.resumeSettlement(params.id!));
    }),
    route('POST', '/api/events/:id/cancel', async ({ res, auth, params }) => {
      requireHostEvent(params.id!, auth);
      sendJson(res, 200, await service.cancelEvent(params.id!));
    }),
    route('POST', '/api/events/:id/anchor/retry', async ({ res, auth, params }) => {
      requireHostEvent(params.id!, auth);
      sendJson(res, 200, { event: await service.retryAnchor(params.id!) });
    }),
    route('POST', '/api/payouts/:id/retry', async ({ req, res, auth, params }) => {
      requireHostEvent(service.getPayoutOwnerEventId(params.id!), auth);
      const body = await readJsonBody(req, maxBodyBytes);
      sendJson(res, 200, { payout: await service.retryPayout(params.id!, { confirmResend: body.confirmResend === true }) });
    }),
    route('GET', '/api/events/:id/proof/:rsvpId', ({ res, params }) =>
      sendJson(res, 200, service.getAttendanceProof(params.id!, params.rsvpId!))),
    route('GET', '/api/reputation', ({ res }) => sendJson(res, 200, { reputation: service.listReputation() })),
    route('GET', '/api/reputation/:pubkeyOrId', ({ res, params }) =>
      sendJson(res, 200, { reputation: service.getReputation(params.pubkeyOrId!) })),
  ];

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'OPTIONS') { setCorsHeaders(res); res.statusCode = 204; res.end(); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean).map(decodeSegment);
    const matched = matchRoute(routes, method, segments);
    if (matched) {
      await matched.route.handle({ req, res, url, auth: extractAuth(req, url), params: matched.params });
      return;
    }
    if (method === 'GET' && tryServeStatic(url.pathname, res)) return;
    sendJson(res, 404, errorBody('NOT_FOUND', `Route not found: ${method} ${url.pathname}`));
  };

  return createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      sendError(res, err);
    });
  });
}
