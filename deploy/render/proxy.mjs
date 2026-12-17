#!/usr/bin/env node
// Turnup Render reverse proxy.
//
// Render's free/clean URL forwards to the Modal web endpoint, which lives on
// a *.modal.run hostname. This zero-dependency Node proxy streams every
// method and path straight through, including Server-Sent Events, with no
// buffering so live updates flush immediately.

import http from 'node:http';
import https from 'node:https';

const PORT = Number(process.env.PORT || 10000);
const UPSTREAM_URL = (
  process.env.UPSTREAM_URL || 'https://nice-bills--turnup-live-web.us-east.modal.run'
).replace(/\/+$/, '');
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 120000);

const upstream = new URL(UPSTREAM_URL);
if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
  throw new Error(`UPSTREAM_URL must be http or https, got: ${UPSTREAM_URL}`);
}
const upstreamTransport = upstream.protocol === 'http:' ? http : https;
const upstreamBasePath = upstream.pathname.replace(/\/+$/, '');
const upstreamHost = upstream.host;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function cleanHeaders(rawHeaders, { skipHost = false } = {}) {
  const headers = {};
  for (const [rawName, value] of Object.entries(rawHeaders)) {
    const name = rawName.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(name)) continue;
    if (skipHost && name === 'host') continue;
    headers[name] = value;
  }
  return headers;
}

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function joinUpstreamPath(url) {
  const base = upstreamBasePath.endsWith('/')
    ? upstreamBasePath.slice(0, -1)
    : upstreamBasePath;
  return `${base}${url.startsWith('/') ? url : `/${url}`}`;
}

const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];

  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    (pathname === '/_proxy_health' || pathname === '/healthz')
  ) {
    const body = 'ok';
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  res.socket?.setNoDelay(true);

  const headers = cleanHeaders(req.headers, { skipHost: true });
  headers.host = upstreamHost;

  const forwardedProto =
    req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  headers['x-forwarded-proto'] = forwardedProto;
  headers['x-forwarded-host'] =
    req.headers['x-forwarded-host'] || req.headers.host || '';
  const remoteAddress = req.socket.remoteAddress;
  if (remoteAddress) {
    const prior = req.headers['x-forwarded-for'];
    headers['x-forwarded-for'] = prior ? `${prior}, ${remoteAddress}` : remoteAddress;
  }

  let upstreamReq;
  try {
    upstreamReq = upstreamTransport.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: joinUpstreamPath(req.url || '/'),
        headers,
      },
      (upstreamRes) => {
        upstreamReq.setTimeout(0);
        upstreamRes.socket?.setNoDelay(true);

        const status = upstreamRes.statusCode || 502;
        const responseHeaders = cleanHeaders(upstreamRes.headers, {
          skipHost: true,
        });
        const contentType = String(responseHeaders['content-type'] || '');
        const isEventStream = contentType.includes('text/event-stream');
        if (isEventStream) {
          responseHeaders['x-accel-buffering'] = 'no';
          responseHeaders['cache-control'] =
            responseHeaders['cache-control'] || 'no-cache, no-transform';
          responseHeaders['x-proxy-buffering'] = 'no';
        }

        if (upstreamRes.statusMessage) {
          res.writeHead(status, upstreamRes.statusMessage, responseHeaders);
        } else {
          res.writeHead(status, responseHeaders);
        }
        if (isEventStream) res.flushHeaders();

        upstreamRes.on('error', () => res.destroy());
        upstreamRes.on('aborted', () => res.destroy());
        upstreamRes.pipe(res);
      },
    );
  } catch (error) {
    sendJson(res, 502, {
      ok: false,
      error: 'UPSTREAM_REQUEST_FAILED',
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  upstreamReq.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
    upstreamReq.destroy(new Error(`upstream timeout after ${UPSTREAM_TIMEOUT_MS}ms`));
  });

  upstreamReq.on('error', (error) => {
    if (res.writableEnded) return;
    sendJson(res, 502, {
      ok: false,
      error: 'UPSTREAM_UNREACHABLE',
      message: error instanceof Error ? error.message : String(error),
      upstream: UPSTREAM_URL,
    });
  });

  res.on('close', () => {
    if (!res.writableFinished) upstreamReq.destroy();
  });

  req.on('aborted', () => upstreamReq.destroy());
  req.on('error', () => upstreamReq.destroy());

  req.pipe(upstreamReq);
});

// Long-lived SSE streams must not be cut off by Node's inactivity timeouts.
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.on('clientError', (error, socket) => {
  if (!socket.writable) return;
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `[turnup-proxy] listening on http://0.0.0.0:${PORT} -> ${UPSTREAM_URL}`,
  );
});

function shutdown(signal) {
  console.log(`[turnup-proxy] received ${signal}, closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
