import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { GameAIHarness } from '@gaa/harness';
import { AppError, badRequest, createLogger, type LogLevel } from '@gaa/shared';

const log = createLogger('server');

async function body<T = any>(c: { req: { json: () => Promise<unknown> } }): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    throw badRequest('Request body must be valid JSON');
  }
}

/**
 * HTTP API between the player's web page and the Harness. Read-only game access: there is no endpoint that
 * sends input to a game, starts AI training or lets an agent play.
 */
export function createApp(harness: GameAIHarness, opts: { corsOrigins?: string[] } = {}) {
  const app = new Hono();
  app.use('/api/*', cors({ origin: opts.corsOrigins ?? ['http://localhost:3000', 'http://127.0.0.1:3000'] }));

  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status as ContentfulStatusCode);
    }
    log.error('Unhandled error', { path: c.req.path, error: err instanceof Error ? err.stack : String(err) });
    return c.json({ error: { code: 'INTERNAL', message: err instanceof Error ? err.message : 'Internal error' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: `No route ${c.req.method} ${c.req.path}` } }, 404));

  // ── System ───────────────────────────────────────────────────────────────
  app.get('/api/health', (c) => c.json({ ok: true, time: new Date().toISOString() }));
  app.get('/api/status', async (c) => c.json(await harness.status()));
  app.get('/api/logs', (c) => c.json(harness.logs({ limit: Number(c.req.query('limit') ?? 200), level: c.req.query('level') as LogLevel | undefined, component: c.req.query('component') })));
  /** Active agents: which agent is running / waiting / completed, on which task, and the Super Agent's recent plans. */
  app.get('/api/agents', (c) => c.json(harness.agents()));

  // ── Games (observation only) ─────────────────────────────────────────────
  app.get('/api/games', (c) => c.json(harness.listGames()));
  app.get('/api/games/:gameId/live', async (c) => c.json(await harness.liveStatus(c.req.param('gameId'))));
  app.get('/api/games/:gameId/frame', async (c) => c.json({ frame: await harness.frame(c.req.param('gameId')) }));
  app.get('/api/games/:gameId/rl-status', (c) => c.json(harness.rlStatus(c.req.param('gameId'))));
  app.get('/api/games/:gameId/learning', (c) => c.json(harness.humanLearning(c.req.param('gameId'))));
  app.post('/api/games/:gameId/level-context', async (c) => {
    const b = await body<{ levelId?: string | null }>(c);
    return c.json(harness.setLevelContext(c.req.param('gameId'), typeof b?.levelId === 'string' ? b.levelId : undefined));
  });

  // ── Chat & hints (routed to the Super Agent) ─────────────────────────────
  app.get('/api/games/:gameId/chat-log', (c) => c.json(harness.chatLog(c.req.param('gameId'), Number(c.req.query('after') ?? 0))));
  app.post('/api/games/:gameId/chat', async (c) => {
    const b = await body<{ message: string; sessionId?: string }>(c);
    if (typeof b?.message !== 'string') throw badRequest('message is required');
    return c.json(await harness.chat(c.req.param('gameId'), b.message, b.sessionId));
  });
  /** Get Hint: the hint is shown on top of the game window; the response says what was shown. */
  app.post('/api/games/:gameId/hints', async (c) => {
    const b = await body<{ sessionId?: string }>(c).catch(() => ({} as { sessionId?: string }));
    return c.json(await harness.hint(c.req.param('gameId'), 'manual', undefined, typeof b?.sessionId === 'string' ? b.sessionId : undefined));
  });
  /** Automatic hints on the game window (about every 5 s), run by the Harness. */
  app.post('/api/games/:gameId/auto-hints', async (c) => {
    const b = await body<{ enabled?: boolean; intervalMs?: number }>(c);
    if (typeof b?.enabled !== 'boolean') throw badRequest('enabled (true/false) is required');
    return c.json(harness.setAutoHints(c.req.param('gameId'), b.enabled, typeof b.intervalMs === 'number' ? b.intervalMs : undefined));
  });

  return app;
}
