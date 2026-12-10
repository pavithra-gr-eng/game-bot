import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { GameAIHarness } from '@gaa/harness';
import type { KnowledgeCategory } from '@gaa/ai-brain';
import { AppError, badRequest, createLogger, type LogLevel } from '@gaa/shared';

const log = createLogger('server');

async function body<T = any>(c: { req: { json: () => Promise<unknown> } }): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    throw badRequest('Request body must be valid JSON');
  }
}

/** REST API between the Next.js frontend and the Harness. */
/** The player's assistant window: a small standalone page, independent of the developer dashboard. */
const ASSISTANT_HTML = readFileSync(new URL('./player/assistant.html', import.meta.url), 'utf8');

export function createApp(harness: GameAIHarness, opts: { corsOrigins?: string[] } = {}) {
  const app = new Hono();
  app.get('/assistant', (c) => c.html(ASSISTANT_HTML));
  // Background human-learning service (apps/learner): its own status file, shown in the developer dashboard.
  app.get('/api/learner', (c) => c.json(harness.learnerStatus()));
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
  app.get('/api/observability/logs', (c) =>
    c.json(harness.logs({ limit: Number(c.req.query('limit') ?? 200), level: c.req.query('level') as LogLevel | undefined, component: c.req.query('component') })),
  );
  app.get('/api/observability/workflows', (c) =>
    c.json(harness.workflowRuns({ gameId: c.req.query('gameId'), workflowId: c.req.query('workflowId'), limit: Number(c.req.query('limit') ?? 50) })),
  );

  // ── Games ────────────────────────────────────────────────────────────────
  app.get('/api/games', (c) => c.json(harness.listGames()));
  app.get('/api/games/:gameId/manifest', (c) => c.json(harness.getManifest(c.req.param('gameId'))));
  app.get('/api/games/:gameId/observation', async (c) => c.json(await harness.observation(c.req.param('gameId'))));
  app.get('/api/games/:gameId/frame', async (c) => c.json({ frame: await harness.frame(c.req.param('gameId')) }));

  // Human gameplay (observation mode)
  app.post('/api/games/:gameId/play/start', async (c) => c.json(await harness.startPlay(c.req.param('gameId'))));
  app.post('/api/games/:gameId/play/stop', async (c) => c.json(await harness.stopPlay(c.req.param('gameId'))));
  app.post('/api/games/:gameId/play/input', async (c) => {
    const b = await body<{ actionId?: string; keys?: string[] }>(c);
    return c.json(await harness.playInput(c.req.param('gameId'), b));
  });
  app.post('/api/games/:gameId/play/menu', async (c) => {
    const b = await body<any>(c);
    const allowed = ['start', 'restart', 'select_level', 'pause', 'resume', 'main_menu'];
    if (!allowed.includes(b?.type)) throw badRequest(`Menu command type must be one of ${allowed.join(', ')}`);
    if (b.type === 'select_level' && typeof b.levelId !== 'string') throw badRequest('levelId is required');
    return c.json(await harness.menu(c.req.param('gameId'), b));
  });

  // ── Chat & hints ─────────────────────────────────────────────────────────
  app.post('/api/games/:gameId/chat', async (c) => {
    const b = await body<{ message: string; sessionId?: string }>(c);
    if (typeof b?.message !== 'string') throw badRequest('message is required');
    return c.json(await harness.chat(c.req.param('gameId'), b.message, b.sessionId));
  });
  app.post('/api/games/:gameId/hints', async (c) => {
    const b = await body<{ mode?: 'manual' | 'continuous'; previousFingerprint?: string; sessionId?: string }>(c);
    const mode = b?.mode ?? 'manual';
    if (mode !== 'manual' && mode !== 'continuous') throw badRequest('mode must be manual or continuous');
    return c.json(await harness.hint(c.req.param('gameId'), mode, b?.previousFingerprint, typeof b?.sessionId === 'string' ? b.sessionId : undefined));
  });
  app.get('/api/games/:gameId/hints/full', async (c) => c.json(await harness.fullHints(c.req.param('gameId'))));

  // ── Training ─────────────────────────────────────────────────────────────
  app.get('/api/games/:gameId/training', (c) => c.json(harness.trainingOverview(c.req.param('gameId'))));
  app.post('/api/games/:gameId/training/start', async (c) => {
    const b = await body<{ levelId: string; config?: Record<string, number | string>; resumeFromCheckpointId?: string; resume?: boolean; allowLiveControl?: boolean }>(c);
    if (typeof b?.levelId !== 'string') throw badRequest('levelId is required');
    return c.json(await harness.startTraining(c.req.param('gameId'), b));
  });
  // Explicit user approval before any AI input reaches the user's live game window.
  app.get('/api/games/:gameId/context', async (c) => c.json({ observation: await harness.currentContext(c.req.param('gameId')) }));
  app.get('/api/games/:gameId/learning', (c) => c.json(harness.humanLearning(c.req.param('gameId'))));
  app.get('/api/games/:gameId/live', async (c) => c.json(await harness.liveStatus(c.req.param('gameId'))));
  app.get('/api/games/:gameId/control-permission', (c) => c.json(harness.controlStatus(c.req.param('gameId'))));
  app.post('/api/games/:gameId/control-permission', async (c) => {
    const b = await body<{ confirm?: boolean; ttlMs?: number; reason?: string }>(c);
    if (b?.confirm !== true) throw badRequest('Granting live control requires { "confirm": true } from the user');
    return c.json(harness.grantControl(c.req.param('gameId'), { ttlMs: typeof b.ttlMs === 'number' ? b.ttlMs : undefined, reason: b.reason }));
  });
  app.delete('/api/games/:gameId/control-permission', (c) => c.json(harness.revokeControl(c.req.param('gameId'))));
  app.post('/api/games/:gameId/level-context', async (c) => {
    const b = await body<{ levelId?: string | null }>(c);
    return c.json(harness.setLevelContext(c.req.param('gameId'), typeof b?.levelId === 'string' ? b.levelId : undefined));
  });
  app.post('/api/games/:gameId/training/stop', async (c) => c.json(await harness.stopTraining(c.req.param('gameId'))));
  app.get('/api/games/:gameId/training/runs', (c) => c.json(harness.listRuns(c.req.param('gameId'), c.req.query('levelId'))));
  app.get('/api/games/:gameId/training/runs/:runId', (c) =>
    c.json(harness.runDetail(c.req.param('gameId'), c.req.param('runId'), Number(c.req.query('maxPoints') ?? 400))),
  );
  app.get('/api/games/:gameId/evaluations', (c) => c.json(harness.listEvaluations(c.req.param('gameId'), c.req.query('levelId'))));
  app.get('/api/games/:gameId/checkpoints', (c) => c.json(harness.listCheckpoints(c.req.param('gameId'), c.req.query('levelId'))));
  app.post('/api/games/:gameId/checkpoints/:checkpointId/activate', (c) =>
    c.json(harness.activateCheckpoint(c.req.param('gameId'), c.req.param('checkpointId'))),
  );

  // ── Knowledge & history ──────────────────────────────────────────────────
  app.get('/api/games/:gameId/knowledge', (c) => c.json(harness.knowledge(c.req.param('gameId'), c.req.query('category') as KnowledgeCategory | undefined)));
  app.get('/api/games/:gameId/objects', (c) => c.json(harness.objects(c.req.param('gameId'))));
  app.get('/api/games/:gameId/history', (c) => c.json(harness.gameplayHistory(c.req.param('gameId'))));

  return app;
}
