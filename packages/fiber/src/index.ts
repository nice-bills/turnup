import path from 'node:path';
import type { FiberEngine } from '@turnup/shared';
import { LiveFiberEngine, loadClusterConfig } from './live-engine.js';
import { SimulatedFiberEngine } from './simulated-engine.js';

export * from './rpc.js';
export * from './live-engine.js';
export * from './simulated-engine.js';

/**
 * Create the Fiber engine for the current runtime.
 *
 * - Pass `configPath` (or set `TURNUP_FIBER_MODE=live`) to use a live fnn cluster.
 * - Otherwise return the deterministic in-memory simulator.
 */
export function createFiberEngine(configPath?: string): FiberEngine {
  const mode = (
    process.env.TURNUP_FIBER_MODE ??
    process.env.FIBER_MODE ??
    ''
  ).toLowerCase();

  if (configPath) {
    return new LiveFiberEngine(loadClusterConfig(configPath));
  }

  if (mode === 'live') {
    const configFile =
      process.env.TURNUP_FIBER_CONFIG ??
      path.resolve(process.cwd(), 'nodes.testnet.json');
    return new LiveFiberEngine(loadClusterConfig(configFile));
  }

  return new SimulatedFiberEngine();
}
