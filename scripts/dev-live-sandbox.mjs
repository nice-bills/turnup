#!/usr/bin/env node
// Interactive Live Testnet Sandbox runner for desktop + mobile testing.
// Boots the 5-node funded Testnet fnn v0.10.1 cluster + @turnup/server serving @turnup/web
// on 0.0.0.0:3001 with real-time HTTP, error, and Fiber/CKB telemetry logging to data/live-test.log.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTurnupRuntime } from '../packages/server/dist/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEY_PATH = path.join(ROOT, 'data/deployer.key');
const NODES_CONFIG_PATH = path.join(ROOT, 'nodes.testnet.json');
const DEPLOYMENT_PATH = path.join(ROOT, 'packages/ckb/deployment.testnet.json');
const DB_PATH = path.join(ROOT, 'data/turnup-live.db');
const LOG_PATH = path.join(ROOT, 'data/live-test.log');

const PORT = Number(process.env.PORT ?? '3001');
const HOST = process.env.HOST ?? '0.0.0.0';
const ADMIN_TOKEN = process.env.TURNUP_ADMIN_TOKEN ?? 'turnup-demo';

fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });

function logLine(tag, message, extra) {
  const ts = new Date().toISOString().slice(11, 23);
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : '';
  const line = `[${ts}] [${tag}] ${message}${suffix}`;
  console.log(line);
  logStream.write(`${line}\n`);
}

logLine('BOOT', 'Starting 5-node funded fnn v0.10.1 Testnet cluster...');
execFileSync('bash', [path.join(ROOT, 'packages/fiber/scripts/cluster.sh'), 'start'], {
  stdio: 'inherit',
});
execFileSync('node', [path.join(ROOT, 'packages/fiber/scripts/setup-channels.mjs')], {
  stdio: 'inherit',
  env: { ...process.env, TURNUP_CHANNEL_CKB: '500', TURNUP_AUTO_ACCEPT_CKB: '500' },
});
await new Promise((r) => setTimeout(r, 2500));

const privateKey = fs.readFileSync(KEY_PATH, 'utf8').trim();
process.env.TURNUP_DEMO_MODE = '1';
process.env.TURNUP_ADMIN_TOKEN = ADMIN_TOKEN;

const runtime = createTurnupRuntime({
  dbPath: DB_PATH,
  fiberConfigPath: NODES_CONFIG_PATH,
  ckbOptions: {
    mode: 'testnet',
    privateKey,
    deploymentConfigPath: DEPLOYMENT_PATH,
    waitForConfirmationMs: 60_000,
    confirmImmediately: false,
  },
  httpOptions: {
    demoMode: true,
    adminToken: ADMIN_TOKEN,
    publicSandbox: true,
  },
});

// Log every HTTP request, latency, and any 4xx/5xx error body.
runtime.server.on('request', (req, res) => {
  const started = Date.now();
  const url = req.url ?? '/';
  if (url.startsWith('/assets/')) return;

  const chunks = [];
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  if (url.startsWith('/api/') && !url.includes('/stream')) {
    res.write = (chunk, ...rest) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return origWrite(chunk, ...rest);
    };
    res.end = (chunk, ...rest) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return origEnd(chunk, ...rest);
    };
  }

  res.on('finish', () => {
    const ms = Date.now() - started;
    const status = res.statusCode;
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (status >= 400) {
      const body = Buffer.concat(chunks).toString('utf8').slice(0, 400);
      logLine('HTTP_ERR', `${req.method} ${url} -> ${status} (${ms}ms) from ${ip}`, { body });
    } else if (url.startsWith('/api/') || url === '/' || url.startsWith('/?')) {
      logLine('HTTP_OK', `${req.method} ${url} -> ${status} (${ms}ms) from ${ip}`);
    }
  });
});

// Stream all Turnup Fiber/CKB telemetry events to the live log.
runtime.service.subscribeTelemetry((evt) => {
  logLine('TELEMETRY', `#${evt.seq} ${evt.kind}: ${evt.summary}`, evt.data);
});

runtime.server.listen(PORT, HOST, () => {
  logLine(
    'READY',
    `Turnup LIVE Testnet sandbox listening on http://${HOST}:${PORT} (fiber=${runtime.fiber.mode}/${runtime.fiber.currency}, ckb=${runtime.ckb.mode})`,
  );
  logLine('URL', `Desktop: http://127.0.0.1:${PORT}/?demoToken=${ADMIN_TOKEN}`);
  const lanIp = Object.values(os.networkInterfaces())
    .flat()
    .find((n) => n && n.family === 'IPv4' && !n.internal)?.address;
  if (lanIp) {
    logLine('URL', `Mobile (same Wi-Fi/hotspot): http://${lanIp}:${PORT}/?demoToken=${ADMIN_TOKEN}`);
  }
  logLine('LOG', `Live log file: ${LOG_PATH}`);
});

const shutdown = async (signal) => {
  logLine('STOP', `Received ${signal}, shutting down cleanly...`);
  await runtime.close();
  try {
    execFileSync('bash', [path.join(ROOT, 'packages/fiber/scripts/cluster.sh'), 'stop'], {
      stdio: 'inherit',
    });
  } catch {
    // ignore
  }
  logStream.end();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('uncaughtException', (err) => logLine('UNCAUGHT', err.stack ?? String(err)));
process.on('unhandledRejection', (err) => logLine('UNHANDLED', String(err)));
