import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FiberEngine } from '@turnup/shared';
import { LiveFiberEngine, loadClusterConfig } from './live-engine.js';
import { SimulatedFiberEngine } from './simulated-engine.js';

export * from './rpc.js';
export * from './live-engine.js';
export * from './simulated-engine.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveDefaultClusterConfigPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'nodes.testnet.json'),
    path.resolve(MODULE_DIR, '../../../nodes.testnet.json'),
    path.resolve(MODULE_DIR, '../../../../nodes.testnet.json'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

/**
 * Create the Fiber engine for the current runtime.
 *
 * - Set `TURNUP_FIBER_MODE=simulated` to force the deterministic in-memory simulator.
 * - Pass `configPath` (or set `TURNUP_FIBER_MODE=live`) to use a live fnn cluster.
 * - Otherwise return the deterministic in-memory simulator.
 */
export function createFiberEngine(configPath?: string): FiberEngine {
  const mode = (process.env.TURNUP_FIBER_MODE ?? '').trim().toLowerCase();

  if (mode === 'simulated') {
    return new SimulatedFiberEngine();
  }

  if (configPath) {
    return new LiveFiberEngine(loadClusterConfig(configPath));
  }

  if (mode === 'live') {
    const configFile =
      process.env.TURNUP_FIBER_CONFIG || resolveDefaultClusterConfigPath();
    return new LiveFiberEngine(loadClusterConfig(configFile));
  }

  return new SimulatedFiberEngine();
}
