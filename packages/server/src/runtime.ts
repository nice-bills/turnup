import type { Server } from 'node:http';
import { createCkbClient } from '@turnup/ckb';
import type { CreateCkbClientOptions } from '@turnup/ckb';
import { SimulatedFiberEngine, createFiberEngine } from '@turnup/fiber';
import type { SimulatedFiberEngineOptions } from '@turnup/fiber';
import type { CkbClient, FiberEngine } from '@turnup/shared';
import { TurnupDatabase } from './db.js';
import { TurnupService } from './engine.js';
import { createTurnupHttpServer } from './server.js';
import type { HttpServerOptions } from './server.js';

export interface CreateTurnupRuntimeOptions {
  dbPath?: string;
  fiberConfigPath?: string;
  simulatedFiberOptions?: SimulatedFiberEngineOptions;
  ckbOptions?: CreateCkbClientOptions;
  httpOptions?: HttpServerOptions;
  fiber?: FiberEngine;
  ckb?: CkbClient;
  holdSweepIntervalMs?: number;
}

export interface TurnupRuntime {
  db: TurnupDatabase;
  fiber: FiberEngine;
  ckb: CkbClient;
  service: TurnupService;
  server: Server;
  close(): Promise<void>;
}

export function createTurnupRuntime(
  options: CreateTurnupRuntimeOptions = {},
): TurnupRuntime {
  const dbPath =
    options.dbPath ?? process.env.TURNUP_DB_PATH ?? './data/turnup.db';
  const db = new TurnupDatabase(dbPath);
  const fiber =
    options.fiber ??
    (options.simulatedFiberOptions
      ? new SimulatedFiberEngine(options.simulatedFiberOptions)
      : createFiberEngine(
          options.fiberConfigPath ?? process.env.TURNUP_FIBER_CONFIG,
        ));
  const ckb = options.ckb ?? createCkbClient(options.ckbOptions);
  const service = new TurnupService({ db, fiber, ckb });
  service.restoreEngines();
  const server = createTurnupHttpServer(service, options.httpOptions);

  const sweepIntervalMs = options.holdSweepIntervalMs ?? 250;
  let sweepRunning = false;
  const sweepTimer = setInterval(() => {
    if (sweepRunning) return;
    sweepRunning = true;
    void service
      .sweepExpiredHolds()
      .catch(() => {
        // Sweeper failures must not crash the runtime loop.
      })
      .finally(() => {
        sweepRunning = false;
      });
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  const close = async (): Promise<void> => {
    clearInterval(sweepTimer);
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    db.close();
  };

  return { db, fiber, ckb, service, server, close };
}
