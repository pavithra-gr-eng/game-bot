/**
 * Offline RL training for SuperTux levels from the level files (no game window, no input to any game).
 *
 *   npm run train:levels                              # every level, into data/game-ai.db
 *   npm run train:levels -- --levels welcome_antarctica,journey_begins --episodes 800
 *   npm run train:levels -- --db C:/temp/copy.db      # train into another database
 *
 * Each level's policy starts from what was already learned (including the player's own play), trains in a
 * simulator built from the real level, is evaluated from the real level start, and the best evaluated policy is
 * saved as the level's checkpoint. Restart the API server afterwards so it loads the new policies.
 */
import { join, resolve } from 'node:path';
import { GameMemoryStore } from '@gaa/ai-brain';
import { detectSuperTux, SUPERTUX_ACTIONS, SuperTuxData, SuperTuxLevelSim } from '@gaa/game-integration';
import { trainLevelOffline } from '@gaa/harness';
import { ObservationStateEncoder, RewardFunction } from '@gaa/reinforcement-learning';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const root = resolve(import.meta.dirname, '..', '..');
const dbPath = arg('db') ?? join(root, 'data', 'game-ai.db');
const episodes = Number(arg('episodes') ?? 1500);
const install = detectSuperTux();
if (!install) { console.error('SuperTux is not installed.'); process.exit(1); }
const data = new SuperTuxData(install.dataDir);
const wanted = arg('levels');
const levels = wanted && wanted !== 'all' ? data.levels.filter((l) => wanted.split(',').includes(l.id)) : data.levels;
const memory = new GameMemoryStore(dbPath);
const encoder = new ObservationStateEncoder({ unit: 1, runSpeed: 8.5 });
const reward = new RewardFunction({ unit: 1 });

console.log(`Offline training: ${levels.length} level(s), up to ${episodes} episodes each, database ${dbPath}`);
const results = [];
for (const l of levels) {
  let model;
  try { model = data.model(l.id); } catch (e) { console.log(`  ${l.id}: skipped (${String(e)})`); continue; }
  const env = new SuperTuxLevelSim(l.id, model, { randomStartProb: 0.6 });
  const evalEnv = new SuperTuxLevelSim(l.id, model, { randomStartProb: 0 });
  const t0 = Date.now();
  // Find a route through the level in the simulator first; it is used as demonstrations.
  const planner = new SuperTuxLevelSim(l.id, model);
  const route = await planner.planRoute(SUPERTUX_ACTIONS.filter((a) => a.trainable !== false).map((a) => a.id), { beamWidth: Number(arg('beam') ?? 60) });
  const r = await trainLevelOffline({
    memory, gameId: 'supertux', levelId: l.id, actions: SUPERTUX_ACTIONS, encoder, reward, env, evalEnv,
    maxStepsPerEpisode: evalEnv.maxSteps, progressOf: (o) => evalEnv.progress(o), maxEpisodes: episodes,
    demonstration: route.actions,
  });
  results.push(r);
  console.log(`  ${String(l.index).padStart(2)}. ${l.name.padEnd(30)} ${r.ready ? 'TRAINED ' : 'partial '} route ${route.success ? 'found' : `${Math.round(route.progress * 100)}%`}, success ${Math.round(r.bestSuccessRate * 100)}%, progress ${Math.round(r.bestProgress * 100)}%, ${r.states} states, ${r.episodes} episodes, ${r.aiTransitions} AI transitions${r.humanReplayed ? `, +${r.humanReplayed} human` : ''} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
const trained = results.filter((r) => r.ready).length;
console.log(`Done: ${trained}/${results.length} levels met the readiness criteria; every level has its best evaluated policy saved.`);
