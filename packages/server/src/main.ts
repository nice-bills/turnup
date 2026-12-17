import { createTurnupRuntime } from './runtime.js';

const port = Number(process.env.PORT ?? '3001');
const host = process.env.HOST ?? '0.0.0.0';

const runtime = createTurnupRuntime();

runtime.server.listen(port, host, () => {
  console.log(
    `[turnup] listening on http://localhost:${port} (bind ${host}, fiber=${runtime.fiber.mode}/${runtime.fiber.currency}, ckb=${runtime.ckb.mode})`,
  );
});

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[turnup] received ${signal}, shutting down...`);
  await runtime.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
