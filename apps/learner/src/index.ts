/**
 * Background human-learning service.
 *
 * Runs on its own, independent of the player's assistant window and of the developer dashboard. Whenever a
 * game that is played in its own window (SuperTux) is open, it records the player's play: the keys held while
 * the game window has focus, the resulting game states, positions, deaths, restarts, progress and events. It
 * turns these into RL transitions (duplicates and invalid steps are rejected), saves them in the shared
 * database and updates the Q-table/policy through the AI Brain's learn-from-gameplay workflow. When the game
 * closes it ends the session and refreshes the game's Mastra Knowledge with what was learned.
 *
 * It never starts the game (attach-only), never sends keys or mouse input, and shows nothing in the game or the
 * assistant. Its status goes to data/learner-status.json for the developer dashboard.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GameAIHarness } from '@gaa/harness';
import { registryFromEnvironment } from '@gaa/game-integration';
import { createLogger } from '@gaa/shared';

const root = resolve(import.meta.dirname, '../../..');
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
const log = createLogger('learner');
const dataDir = resolve(process.env.DATA_DIR ?? join(root, 'data'));
const POLL_MS = Number(process.env.LEARNER_POLL_MS ?? 2000);
const KNOWLEDGE_REFRESH_MS = 60_000;

const harness = new GameAIHarness({ dataDir, registry: registryFromEnvironment(), syncKnowledge: false }).init();
// Only games the person plays in their own window, whose keys the adapter can observe.
const watched = harness.games.list().filter((g) => !g.manifest.isMock && g.adapter.getCapabilities().humanInput === 'os-polling' && g.adapter.readHumanInput);
const lastKnowledgeSync = new Map<string, { at: number; steps: number }>();
const statusFile = join(dataDir, 'learner-status.json');

function sharedLevel(gameId: string): string | undefined {
  try { return (JSON.parse(readFileSync(join(dataDir, 'live-context.json'), 'utf8')) as Record<string, string>)[gameId]; } catch { return undefined; }
}

async function syncKnowledge(gameId: string, steps: number) {
  lastKnowledgeSync.set(gameId, { at: Date.now(), steps });
  await harness.observer.idle(); // learning first, so the pages include it
  const [r] = await harness.syncKnowledge([gameId]);
  if (r) log.info('Knowledge refreshed from learned gameplay', r);
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  const games: Record<string, unknown> = {};
  try {
    for (const g of watched) {
      const gameId = g.gameId;
      // Follow the level the player chose in the assistant (shared through the data dir).
      const level = sharedLevel(gameId);
      const adapter: any = g.adapter;
      if (level && adapter.levelContext !== level) {
        try { adapter.setLevelContext?.(level); log.info('Level context', { gameId, levelId: level }); } catch (e) { log.warn('Bad level context', { gameId, level, error: String(e) }); }
      }
      const win = await g.adapter.detectWindow();
      const observing = harness.observer.isObserving(gameId);
      if (win.found && !observing && harness.modes.get(gameId) === 'idle') {
        try {
          await harness.startPlay(gameId, { attachOnly: true });
          log.info('Game window found: recording human gameplay', { gameId, session: harness.observer.session(gameId)?.sessionId });
        } catch (e) {
          log.warn('Could not start recording', { gameId, error: e instanceof Error ? e.message : String(e) });
        }
      } else if (!win.found && observing) {
        const s = harness.observer.session(gameId);
        await harness.stopPlay(gameId);
        log.info('Game closed: session saved', { gameId, session: s?.sessionId, steps: s?.steps, rejected: s?.rejected });
        await syncKnowledge(gameId, s?.steps ?? 0);
      } else if (observing) {
        const s = harness.observer.session(gameId);
        const last = lastKnowledgeSync.get(gameId);
        if (s && s.steps > (last?.steps ?? 0) && Date.now() - (last?.at ?? 0) > KNOWLEDGE_REFRESH_MS) await syncKnowledge(gameId, s.steps);
      }
      const session = harness.observer.session(gameId);
      games[gameId] = {
        window: win.found,
        levelContext: level ?? null,
        recording: !!session,
        session,
        experiences: harness.memory.experienceCounts(gameId),
      };
    }
  } catch (e) {
    log.warn('Learner tick failed', { error: e instanceof Error ? e.message : String(e) });
  } finally {
    try { writeFileSync(statusFile, JSON.stringify({ pid: process.pid, startedAt: started, updatedAt: new Date().toISOString(), dataDir, games }, null, 1)); } catch { /* ignore */ }
    busy = false;
  }
}

const started = new Date().toISOString();
log.info('Background human-learning service started', { dataDir, games: watched.map((g) => g.gameId), pollMs: POLL_MS, sendsInput: false });
if (!watched.length) log.warn('No game played in its own window is installed; nothing to watch.');
const timer = setInterval(() => void tick(), POLL_MS);
void tick();

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info(`Received ${signal}, saving and stopping`);
  clearInterval(timer);
  while (busy) await new Promise((r) => setTimeout(r, 50));
  await harness.shutdown(); // ends open sessions: buffered transitions are saved
  try { rmSync(statusFile, { force: true }); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
