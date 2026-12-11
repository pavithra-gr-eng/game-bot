import { resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { GameAIHarness } from '@gaa/harness';
import { registryFromEnvironment } from '@gaa/game-integration';
import { createLogger } from '@gaa/shared';
import { createApp } from './app';

const log = createLogger('server');
const port = Number(process.env.PORT ?? 4000);
// Resolve the data dir relative to the repository root (apps/server → ../../data) unless overridden.
const dataDir = resolve(process.env.DATA_DIR ?? resolve(import.meta.dirname, '../../../data'));

const harness = new GameAIHarness({ dataDir, registry: registryFromEnvironment() }).init();
// Continuous observation of the player's game and learning from it: runs as long as the server runs,
// whether or not the web page or the chat is open.
harness.startBackground();
const app = createApp(harness, { corsOrigins: process.env.CORS_ORIGINS?.split(',') });

const server = serve({ fetch: app.fetch, port }, (info) => {
  log.info(`Game AI server listening on http://localhost:${info.port}`, { dataDir });
});

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info(`Received ${signal}, shutting down`);
  server.close();
  await harness.shutdown();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
