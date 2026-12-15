import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TelemetryEvent } from '@turnup/shared';
import type {
  CheckInAttendeeInput,
  CreateEventInput,
  RsvpForEventInput,
  TurnupService,
} from './engine.js';
import { TurnupError } from './engine.js';

export interface HttpServerOptions {
  maxBodyBytes?: number;
  sseKeepAliveMs?: number;
  sseBacklogLimit?: number;
  demoMode?: boolean;
  adminToken?: string;
  staticDir?: string | null;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function resolveDefaultStaticDir(): string | null {
  const envDir = process.env.TURNUP_WEB_DIST;
  if (envDir && existsSync(envDir)) return resolve(envDir);
  const candidates = [
    resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../web/dist'),
    resolve(fileURLToPath(new URL('.', import.meta.url)), '../../web/dist'),
    resolve(process.cwd(), 'packages/web/dist'),
  ];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, 'index.html'))) return candidate;
  }
  return null;
}

type JsonObject = Record<string, unknown>;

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

function errorBody(code: string, message: string) {
  return { error: { code, message }, code, message };
}

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof TurnupError) {
    sendJson(res, err.statusCode, errorBody(err.code, err.message));
    return;
  }
  sendJson(res, 500, errorBody('INTERNAL_ERROR', 'Internal server error'));
}

async function readJsonBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<JsonObject> {
  return new Promise<JsonObject>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBodyBytes) {
        fail(
          new TurnupError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Request body exceeds ${maxBodyBytes} bytes`,
          ),
        );
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new TurnupError(400, 'INVALID_JSON', 'Request body must be a JSON object'));
          return;
        }
        resolve(parsed as JsonObject);
      } catch {
        reject(new TurnupError(400, 'INVALID_JSON', 'Request body is not valid JSON'));
      }
    });

    req.on('error', (err) => {
      fail(err);
    });
  });
}

function getString(body: JsonObject, key: string): string {
  const value = body[key];
  return typeof value === 'string' ? value : '';
}

function asStringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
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

interface RequestAuth {
  hostToken: string | null;
  kioskToken: string | null;
  adminToken: string | null;
  bearerToken: string | null;
  queryToken: string | null;
}

function extractAuth(req: IncomingMessage, url: URL): RequestAuth {
  const authorization = headerValue(req, 'authorization');
  let bearerToken: string | null = null;
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) bearerToken = match[1].trim();
  }
  const queryToken = url.searchParams.get('token');
  const fallback = bearerToken ?? queryToken;
  return {
    bearerToken,
    queryToken,
    hostToken: headerValue(req, 'x-host-token') ?? fallback,
    kioskToken: headerValue(req, 'x-kiosk-token') ?? fallback,
    adminToken: headerValue(req, 'x-admin-token') ?? fallback,
  };
}

function constantTimeEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

export function createTurnupHttpServer(
  service: TurnupService,
  options: HttpServerOptions = {},
): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const sseKeepAliveMs = options.sseKeepAliveMs ?? 15_000;
  const sseBacklogLimit = options.sseBacklogLimit ?? 50;
  const demoMode = options.demoMode ?? process.env.TURNUP_DEMO_MODE === '1';
  const adminToken = options.adminToken ?? process.env.TURNUP_ADMIN_TOKEN ?? '';
  const staticDir =
    options.staticDir === undefined ? resolveDefaultStaticDir() : options.staticDir;

  const tryServeStatic = (pathname: string, res: ServerResponse): boolean => {
    if (!staticDir || pathname.startsWith('/api/') || pathname === '/api') return false;
    const safeRoot = resolve(staticDir);
    const cleaned = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let candidate = resolve(safeRoot, cleaned);
    if (candidate !== safeRoot && !candidate.startsWith(safeRoot + sep)) return false;
    if (!existsSync(candidate) || statSync(candidate).isDirectory()) {
      candidate = resolve(safeRoot, 'index.html');
      if (!existsSync(candidate)) return false;
    }
    const content = readFileSync(candidate);
    const mime = MIME_TYPES[extname(candidate).toLowerCase()] ?? 'application/octet-stream';
    res.statusCode = 200;
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', content.length);
    if (candidate.includes(`${sep}assets${sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.end(content);
    return true;
  };

  const requireHostEvent = (eventId: string, auth: RequestAuth) => {
    const event = service.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    if (!service.verifyHostToken(event, auth.hostToken)) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid host token required');
    }
    return event;
  };

  const requireKioskOrHostEvent = (eventId: string, auth: RequestAuth) => {
    const event = service.getEvent(eventId);
    if (!event) throw new TurnupError(404, 'EVENT_NOT_FOUND', `Event not found: ${eventId}`);
    if (
      !service.verifyHostToken(event, auth.hostToken) &&
      !service.verifyKioskToken(event, auth.kioskToken)
    ) {
      throw new TurnupError(401, 'UNAUTHORIZED', 'Valid kiosk or host token required');
    }
    return event;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      setCorsHeaders(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const segments = url.pathname
      .split('/')
      .filter((part) => part.length > 0)
      .map(decodeSegment);
    const auth = extractAuth(req, url);

    // GET /api/health
    if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'health') {
      sendJson(res, 200, {
        ok: true,
        service: 'turnup-server',
        fiberMode: service.fiber.mode,
        ckbMode: service.ckb.mode,
        demoMode,
        clockOffsetMs: service.getClockOffset(),
        timestamp: service.currentNow(),
      });
      return;
    }

    // GET /api/inspector
    if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'inspector') {
      sendJson(res, 200, await service.getInspectorState());
      return;
    }

    // POST /api/admin/clock
    if (
      method === 'POST' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'admin' &&
      segments[2] === 'clock'
    ) {
      if (!demoMode) {
        throw new TurnupError(403, 'DEMO_MODE_DISABLED', 'Demo clock requires TURNUP_DEMO_MODE=1');
      }
      if (!adminToken || !constantTimeEquals(auth.adminToken, adminToken)) {
        throw new TurnupError(401, 'UNAUTHORIZED', 'Valid admin token required');
      }
      const body = await readJsonBody(req, maxBodyBytes);
      const offsetMs = body.offsetMs;
      if (typeof offsetMs !== 'number' || !Number.isFinite(offsetMs)) {
        throw new TurnupError(400, 'VALIDATION_ERROR', 'offsetMs must be a finite number');
      }
      const now = service.setClockOffset(offsetMs);
      sendJson(res, 200, { ok: true, offsetMs: service.getClockOffset(), now });
      return;
    }

    // GET /api/telemetry/stream (SSE)
    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'telemetry' &&
      segments[2] === 'stream'
    ) {
      setCorsHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const eventIdFilter = url.searchParams.get('eventId') ?? undefined;
      const lastEventHeader = headerValue(req, 'last-event-id') ?? url.searchParams.get('lastEventId');
      const parsedLastSeq = lastEventHeader ? Number.parseInt(lastEventHeader, 10) : NaN;
      const lastSeq = Number.isFinite(parsedLastSeq) && parsedLastSeq > 0 ? parsedLastSeq : 0;

      const writeEvent = (event: TelemetryEvent): void => {
        if (res.writableEnded || res.destroyed) return;
        if (eventIdFilter && event.eventId !== eventIdFilter) return;
        if (lastSeq > 0 && event.seq !== undefined && event.seq <= lastSeq) return;
        try {
          const sseId = event.seq ?? event.id;
          res.write(`id: ${sseId}\nevent: telemetry\ndata: ${JSON.stringify(event)}\n\n`);
        } catch {
          cleanup();
        }
      };

      const backlog =
        lastSeq > 0
          ? service.getTelemetrySince(lastSeq, eventIdFilter, sseBacklogLimit)
          : service.getRecentTelemetry(sseBacklogLimit, eventIdFilter);
      for (const event of backlog) writeEvent(event);

      const unsubscribe = service.subscribeTelemetry(writeEvent);
      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(': keepalive\n\n');
        } catch {
          cleanup();
        }
      }, sseKeepAliveMs);
      keepAlive.unref?.();

      let cleaned = false;
      function cleanup(): void {
        if (cleaned) return;
        cleaned = true;
        clearInterval(keepAlive);
        unsubscribe();
      }

      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    // /api/events
    if (segments.length === 2 && segments[0] === 'api' && segments[1] === 'events') {
      if (method === 'GET') {
        sendJson(res, 200, { events: service.listEvents() });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, maxBodyBytes);
        const input: CreateEventInput = {
          title: getString(body, 'title'),
          description: asStringOrUndefined(body.description),
          venue: getString(body, 'venue'),
          hostId: asStringOrUndefined(body.hostId),
          hostName: asStringOrUndefined(body.hostName),
          hostPubkey: getString(body, 'hostPubkey') as CreateEventInput['hostPubkey'],
          capacity: typeof body.capacity === 'number' ? body.capacity : Number(body.capacity),
          stakeShannons:
            typeof body.stakeShannons === 'number' || typeof body.stakeShannons === 'string'
              ? String(body.stakeShannons)
              : '',
          sponsorPoolShannons:
            body.sponsorPoolShannons !== undefined
              ? String(body.sponsorPoolShannons)
              : undefined,
          splitMode: getString(body, 'splitMode') as CreateEventInput['splitMode'],
          startsAt: asNumberOrUndefined(body.startsAt),
          checkinCutoffAt: asNumberOrUndefined(body.checkinCutoffAt),
          earlyCancelDeadlineAt: asNumberOrUndefined(body.earlyCancelDeadlineAt),
        };
        const result = await service.createEvent(input);
        sendJson(res, 201, result);
        return;
      }
    }

    // GET /api/events/by-slug/:slug
    if (
      method === 'GET' &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[2] === 'by-slug'
    ) {
      const slug = segments[3]!;
      const base = service.getEventBySlug(slug);
      const isHost = service.verifyHostToken(base.event.id, auth.hostToken);
      const rsvpSecret =
        url.searchParams.get('rsvpSecret') ?? headerValue(req, 'x-rsvp-secret') ?? undefined;
      const details = isHost
        ? service.getEventBySlug(slug, { isHost: true, rsvpSecret })
        : service.getEventBySlug(slug, { rsvpSecret });
      sendJson(res, 200, details);
      return;
    }

    // GET /api/events/:id
    if (
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      method === 'GET'
    ) {
      const eventId = segments[2]!;
      const isHost = service.verifyHostToken(eventId, auth.hostToken);
      const rsvpSecret =
        url.searchParams.get('rsvpSecret') ?? headerValue(req, 'x-rsvp-secret') ?? undefined;
      sendJson(res, 200, service.getEventDetails(eventId, { isHost, rsvpSecret }));
      return;
    }

    // GET /api/events/:id/qr
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'qr' &&
      method === 'GET'
    ) {
      const eventId = segments[2]!;
      requireKioskOrHostEvent(eventId, auth);
      sendJson(res, 200, { qr: service.getLiveDoorQr(eventId) });
      return;
    }

    // GET /api/events/:id/qr/stream (SSE pushing fresh QR every window)
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'qr' &&
      segments[4] === 'stream' &&
      method === 'GET'
    ) {
      const eventId = segments[2]!;
      requireKioskOrHostEvent(eventId, auth);
      setCorsHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const pushQr = (): void => {
        if (res.writableEnded || res.destroyed) return;
        try {
          const qr = service.getLiveDoorQr(eventId);
          res.write(`id: ${qr.windowIndex}\nevent: qr\ndata: ${JSON.stringify({ qr })}\n\n`);
        } catch {
          cleanup();
        }
      };
      pushQr();
      const timer = setInterval(pushQr, 10_000);
      timer.unref?.();
      let cleaned = false;
      function cleanup(): void {
        if (cleaned) return;
        cleaned = true;
        clearInterval(timer);
      }
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    // POST /api/events/:id/sponsor/fund
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'sponsor' &&
      segments[4] === 'fund' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      requireHostEvent(eventId, auth);
      const body = await readJsonBody(req, maxBodyBytes);
      const requestedPayerNodeId = asStringOrUndefined(body.payerNodeId);
      if (requestedPayerNodeId) {
        if (!demoMode) {
          throw new TurnupError(
            403,
            'DEMO_MODE_DISABLED',
            'payerNodeId requires TURNUP_DEMO_MODE=1',
          );
        }
        if (!adminToken || !constantTimeEquals(auth.adminToken, adminToken)) {
          throw new TurnupError(
            401,
            'UNAUTHORIZED',
            'Valid admin token required to use demo payerNodeId',
          );
        }
      }
      const result = await service.fundSponsorPool(eventId, {
        payerNodeId: requestedPayerNodeId,
      });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/events/:id/rsvp
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'rsvp' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      const body = await readJsonBody(req, maxBodyBytes);
      const requestedAutoPay = asStringOrUndefined(body.autoPayFromNodeId);
      let demoAdminVerified = false;
      if (requestedAutoPay) {
        if (!demoMode) {
          throw new TurnupError(
            403,
            'DEMO_MODE_DISABLED',
            'autoPayFromNodeId requires TURNUP_DEMO_MODE=1',
          );
        }
        if (!adminToken || !constantTimeEquals(auth.adminToken, adminToken)) {
          throw new TurnupError(
            401,
            'UNAUTHORIZED',
            'Valid admin token required to use demo autoPayFromNodeId',
          );
        }
        demoAdminVerified = true;
      }
      const identityToken =
        asStringOrUndefined(body.identityToken) ??
        headerValue(req, 'x-identity-token') ??
        undefined;
      const input: RsvpForEventInput = {
        eventId,
        attendeeId: getString(body, 'attendeeId'),
        attendeeName: getString(body, 'attendeeName'),
        attendeePubkey: getString(body, 'attendeePubkey') as RsvpForEventInput['attendeePubkey'],
        attendeeCkbAddress: getString(body, 'attendeeCkbAddress'),
        identityToken,
        demoAdminVerified,
        autoPayFromNodeId: requestedAutoPay,
      };
      const result = await service.rsvpForEvent(input);
      sendJson(res, 201, result);
      return;
    }

    // GET /api/rsvps/:id
    if (
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'rsvps' &&
      method === 'GET'
    ) {
      const rsvpId = segments[2]!;
      const rsvpSecret =
        url.searchParams.get('rsvpSecret') ?? headerValue(req, 'x-rsvp-secret');
      const rsvp = service.getRsvpForViewer(rsvpId, {
        hostToken: auth.hostToken,
        rsvpSecret,
      });
      sendJson(res, 200, { rsvp });
      return;
    }

    // POST /api/rsvps/:id/sync
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'rsvps' &&
      segments[3] === 'sync' &&
      method === 'POST'
    ) {
      const rsvpId = segments[2]!;
      await readJsonBody(req, maxBodyBytes);
      const rsvp = await service.syncExternalHoldPayment(rsvpId);
      sendJson(res, 200, { rsvp });
      return;
    }

    // POST /api/rsvps/:id/cancel
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'rsvps' &&
      segments[3] === 'cancel' &&
      method === 'POST'
    ) {
      const rsvpId = segments[2]!;
      const ownerEventId = service.getRsvpOwnerEventId(rsvpId);
      const hostVerified = service.verifyHostToken(ownerEventId, auth.hostToken);
      const body = await readJsonBody(req, maxBodyBytes);
      const rsvpSecret =
        asStringOrUndefined(body.rsvpSecret) ??
        url.searchParams.get('rsvpSecret') ??
        headerValue(req, 'x-rsvp-secret') ??
        undefined;
      const result = await service.cancelRsvpEarly(rsvpId, {
        rsvpSecret,
        force: hostVerified,
      });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/events/:id/checkin
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'checkin' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      const overrideAuth =
        service.verifyHostToken(eventId, auth.hostToken) ||
        service.verifyKioskToken(eventId, auth.kioskToken);
      const body = await readJsonBody(req, maxBodyBytes);
      const input: CheckInAttendeeInput = {
        eventId,
        attendeeId: asStringOrUndefined(body.attendeeId),
        rsvpId: asStringOrUndefined(body.rsvpId),
        qrToken: getString(body, 'qrToken'),
        rsvpSecret:
          asStringOrUndefined(body.rsvpSecret) ??
          headerValue(req, 'x-rsvp-secret') ??
          undefined,
        hostOverride: overrideAuth,
      };
      const result = await service.checkInAttendee(input);
      sendJson(res, 200, result);
      return;
    }

    // GET /api/events/:id/settlement/preview
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'settlement' &&
      segments[4] === 'preview' &&
      method === 'GET'
    ) {
      const eventId = segments[2]!;
      requireHostEvent(eventId, auth);
      sendJson(res, 200, service.previewSettlement(eventId));
      return;
    }

    // POST /api/events/:id/settle
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'settle' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      requireHostEvent(eventId, auth);
      await readJsonBody(req, maxBodyBytes);
      const details = await service.closeAndSettleEvent(eventId);
      sendJson(res, 200, details);
      return;
    }

    // POST /api/events/:id/settle/resume
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'settle' &&
      segments[4] === 'resume' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      requireHostEvent(eventId, auth);
      await readJsonBody(req, maxBodyBytes);
      const details = await service.resumeSettlement(eventId);
      sendJson(res, 200, details);
      return;
    }

    // POST /api/events/:id/cancel
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'cancel' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      requireHostEvent(eventId, auth);
      await readJsonBody(req, maxBodyBytes);
      const details = await service.cancelEvent(eventId);
      sendJson(res, 200, details);
      return;
    }

    // POST /api/events/:id/anchor/retry
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'anchor' &&
      segments[4] === 'retry' &&
      method === 'POST'
    ) {
      const eventId = segments[2]!;
      requireHostEvent(eventId, auth);
      await readJsonBody(req, maxBodyBytes);
      const event = await service.retryAnchor(eventId);
      sendJson(res, 200, { event });
      return;
    }

    // POST /api/payouts/:id/retry
    if (
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'payouts' &&
      segments[3] === 'retry' &&
      method === 'POST'
    ) {
      const payoutId = segments[2]!;
      const ownerEventId = service.getPayoutOwnerEventId(payoutId);
      requireHostEvent(ownerEventId, auth);
      const body = await readJsonBody(req, maxBodyBytes);
      const payout = await service.retryPayout(payoutId, {
        confirmResend: body.confirmResend === true,
      });
      sendJson(res, 200, { payout });
      return;
    }

    // GET /api/events/:id/proof/:rsvpId
    if (
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      segments[3] === 'proof' &&
      method === 'GET'
    ) {
      const eventId = segments[2]!;
      const rsvpId = segments[4]!;
      sendJson(res, 200, service.getAttendanceProof(eventId, rsvpId));
      return;
    }

    // GET /api/reputation
    if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'reputation') {
      sendJson(res, 200, { reputation: service.listReputation() });
      return;
    }

    // GET /api/reputation/:pubkeyOrId
    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'reputation'
    ) {
      const pubkeyOrId = segments[2]!;
      sendJson(res, 200, { reputation: service.getReputation(pubkeyOrId) });
      return;
    }

    if (method === 'GET' && tryServeStatic(url.pathname, res)) {
      return;
    }

    sendJson(
      res,
      404,
      errorBody('NOT_FOUND', `Route not found: ${method} ${url.pathname}`),
    );
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      sendError(res, err);
    });
  });

  return server;
}