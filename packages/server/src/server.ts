import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { TelemetryEvent } from '@turnup/shared';
import type {
  CancelRsvpOptions,
  CheckInAttendeeInput,
  CreateEventInput,
  RsvpForEventInput,
  TurnupService,
} from './engine.js';
import { TurnupError, toPublicEvent } from './engine.js';

export interface HttpServerOptions {
  maxBodyBytes?: number;
  sseKeepAliveMs?: number;
  sseBacklogLimit?: number;
}

type JsonObject = Record<string, unknown>;

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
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

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof TurnupError) {
    sendJson(res, err.statusCode, { error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : 'Internal server error';
  sendJson(res, 500, { error: message, code: 'INTERNAL_ERROR' });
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

export function createTurnupHttpServer(
  service: TurnupService,
  options: HttpServerOptions = {},
): Server {
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const sseKeepAliveMs = options.sseKeepAliveMs ?? 15_000;
  const sseBacklogLimit = options.sseBacklogLimit ?? 50;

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

    // GET /api/health
    if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'health') {
      sendJson(res, 200, {
        ok: true,
        service: 'turnup-server',
        fiberMode: service.fiber.mode,
        ckbMode: service.ckb.mode,
        timestamp: Date.now(),
      });
      return;
    }

    // GET /api/inspector
    if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'inspector') {
      sendJson(res, 200, await service.getInspectorState());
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

      const writeEvent = (event: TelemetryEvent): void => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(`id: ${event.id}\nevent: telemetry\ndata: ${JSON.stringify(event)}\n\n`);
        } catch {
          cleanup();
        }
      };

      const backlog = service.getRecentTelemetry(sseBacklogLimit);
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
        const event = await service.createEvent(input);
        sendJson(res, 201, { event: toPublicEvent(event) });
        return;
      }
    }

    // /api/events/:id
    if (
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'events' &&
      method === 'GET'
    ) {
      const eventId = segments[2]!;
      sendJson(res, 200, service.getEventDetails(eventId));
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
      sendJson(res, 200, { qr: service.getLiveDoorQr(eventId) });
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
      const input: RsvpForEventInput = {
        eventId,
        attendeeId: getString(body, 'attendeeId'),
        attendeeName: getString(body, 'attendeeName'),
        attendeePubkey: getString(body, 'attendeePubkey') as RsvpForEventInput['attendeePubkey'],
        attendeeCkbAddress: getString(body, 'attendeeCkbAddress'),
        autoPayFromNodeId: asStringOrUndefined(body.autoPayFromNodeId),
      };
      const rsvp = await service.rsvpForEvent(input);
      sendJson(res, 201, { rsvp });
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
      const body = await readJsonBody(req, maxBodyBytes);
      const input: CheckInAttendeeInput = {
        eventId,
        attendeeId: getString(body, 'attendeeId'),
        qrToken: getString(body, 'qrToken'),
        nowMs: asNumberOrUndefined(body.nowMs),
      };
      const result = await service.checkInAttendee(input);
      sendJson(res, 200, result);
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
      const body = await readJsonBody(req, maxBodyBytes);
      const details = await service.closeAndSettleEvent(eventId, {
        nowMs: asNumberOrUndefined(body.nowMs),
      });
      sendJson(res, 200, details);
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
      const body = await readJsonBody(req, maxBodyBytes);
      const cancelOptions: CancelRsvpOptions = {
        force: body.force === true,
        nowMs: asNumberOrUndefined(body.nowMs),
      };
      const result = await service.cancelRsvpEarly(rsvpId, cancelOptions);
      sendJson(res, 200, result);
      return;
    }

    // GET /api/reputation
    if (method === 'GET' && segments.length === 2 && segments[0] === 'api' && segments[1] === 'reputation') {
      sendJson(res, 200, { reputation: service.listReputation() });
      return;
    }

    // GET /api/reputation/:attendeeId
    if (
      method === 'GET' &&
      segments.length === 3 &&
      segments[0] === 'api' &&
      segments[1] === 'reputation'
    ) {
      const attendeeId = segments[2]!;
      sendJson(res, 200, { reputation: service.getReputation(attendeeId) });
      return;
    }

    sendJson(res, 404, { error: `Route not found: ${method} ${url.pathname}`, code: 'NOT_FOUND' });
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
