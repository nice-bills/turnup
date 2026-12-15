import { describe, expect, it } from 'vitest';
import { ApiError, createApi, errorMessage, type Fetcher } from '../src/lib/api';

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function mock(status: number, body: unknown): { calls: Call[]; fetcher: Fetcher } {
  const calls: Call[] = [];
  const fetcher: Fetcher = async (url, init) => {
    calls.push({ url, init });
    return new Response(body === undefined ? '' : JSON.stringify(body), { status });
  };
  return { calls, fetcher };
}

const headers = (c: Call) => (c.init?.headers ?? {}) as Record<string, string>;

describe('api client', () => {
  it('sends the admin token on RSVP only when auto-paying', async () => {
    const m = mock(201, { rsvp: { id: 'r' }, rsvpSecret: 's' });
    const api = createApi('', m.fetcher);
    const body = { attendeeId: 'a', attendeeName: 'A', attendeePubkey: '0x02', attendeeCkbAddress: 'ckt' };
    await api.rsvp('e1', body, 'adm');
    await api.rsvp('e1', { ...body, autoPayFromNodeId: 'alice' }, 'adm');
    expect(headers(m.calls[0]!)['X-Admin-Token']).toBeUndefined();
    expect(headers(m.calls[1]!)['X-Admin-Token']).toBe('adm');
    expect(m.calls[1]!.url).toBe('/api/events/e1/rsvp');
    expect(m.calls[1]!.init?.method).toBe('POST');
  });

  it('never sends a host token on attendee cancel or check-in', async () => {
    const m = mock(200, {});
    const api = createApi('', m.fetcher);
    await api.cancelRsvp('r1', 'sec');
    await api.checkIn('e1', 'qr', 'sec');
    for (const c of m.calls) {
      expect(headers(c)['X-Host-Token']).toBeUndefined();
      expect(headers(c)['X-Rsvp-Secret']).toBe('sec');
    }
    expect(JSON.parse(String(m.calls[1]!.init?.body))).toEqual({ qrToken: 'qr', rsvpSecret: 'sec' });
  });

  it('encodes path segments and builds stream URLs', () => {
    const api = createApi('http://x', mock(200, {}).fetcher);
    expect(api.qrStreamUrl('a/b', 't k')).toBe('http://x/api/events/a%2Fb/qr/stream?token=t%20k');
    expect(api.telemetryStreamUrl()).toBe('http://x/api/telemetry/stream');
  });

  it('maps server errors to ApiError with a friendly message', async () => {
    const api = createApi('', mock(409, { error: { code: 'DUPLICATE_RSVP', message: 'dup' } }).fetcher);
    const err = await api.health().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect(errorMessage(err)).toBe('You already have a seat request for this event.');
  });

  it('maps network failures to status 0', async () => {
    const api = createApi('', async () => {
      throw new TypeError('fetch failed');
    });
    const err = (await api.health().catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(0);
    expect(err.code).toBe('NETWORK_ERROR');
  });
});
