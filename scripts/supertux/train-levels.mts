/**
 * Offline RL training for SuperTux levels from the level files (no game window, no input to any game).
 *
 *   npm run train:levels                              # every level, into data/game-ai.db
 *   npm run train:levels -- --levels welcome_antarctica,journey_begins --episodes 3000
 *   npm run train:levels -- --shard 0/4               # this process trains every 4th level (run 4 in parallel)
 *   npm run train:levels -- --db C:/temp/copy.db      # train into another database
 *
 * Per level: a route through the level is searched in the simulator (and used as demonstrations), the policy
 * continues from the level's existing policy (human learning included), the best evaluated policy is saved as a
 * new checkpoint (nothing is overwritten), and the final policy is evaluated from the real level start.
 * SIMULATOR results are written to data/reports/sim-training-<level>.json, apart from real gameplay results.
 * Restart the API server afterwards so it loads the new policies.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GameMemoryStore } from '@gaa/ai-brain';
import { detectSuperTux, SUPERTUX_ACTIONS, SuperTuxData, SuperTuxLevelSim } from '@gaa/game-integration';
import { trainLevelOffline } from '@gaa/harness';
import { ActionSpace, ObservationStateEncoder, restoreAgent, RewardFunction, type PolicyCheckpoint } from '@gaa/reinforcement-learning';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const root = resolve(import.meta.dirname, '..', '..');
const dbPath = arg('db') ?? join(root, 'data', 'game-ai.db');
const reportDir = arg('reports') ?? join(root, 'data', 'reports');
mkdirSync(reportDir, { recursive: true });
const episodes = Number(arg('episodes') ?? 3000);
const beam = Number(arg('beam') ?? 150);
const install = detectSuperTux();
if (!install) { console.error('SuperTux is not installed.'); process.exit(1); }
const data = new SuperTuxData(install.dataDir);
const wanted = arg('levels');
let levels = wanted && wanted !== 'all' ? data.levels.filter((l) => wanted.split(',').includes(l.id)) : data.levels;
const shard = arg('shard');
if (shard) { const [i, n] = shard.split('/').map(Number); levels = levels.filter((_, k) => k % n === i); }
const memory = new GameMemoryStore(dbPath);
const encoder = new ObservationStateEncoder({ unit: 1, runSpeed: 8.5, positionTiles: { x: 2, y: 3 } });
const reward = new RewardFunction({ unit: 1 });
const trainable = SUPERTUX_ACTIONS.filter((a) => a.trainable !== false);
const actionIds = trainable.map((a) => a.id);

console.log(`Offline training: ${levels.length} level(s), up to ${episodes} episodes each, database ${dbPath}`);
for (const l of levels) {
  let model;
  try { model = data.model(l.id); } catch (e) { console.log(`  ${l.id}: skipped (${String(e)})`); continue; }
  const t0 = Date.now();
  // Route search (several search seeds for levels it does not solve at once).
  const planner = new SuperTuxLevelSim(l.id, model);
  let route = await planner.planRoute(actionIds, { beamWidth: beam, seed: 7 });
  for (const seed of [11, 23]) {
    if (route.success) break;
    const again = await planner.planRoute(actionIds, { beamWidth: beam, seed });
    if (again.success || again.progress > route.progress) route = again;
  }
  const env = new SuperTuxLevelSim(l.id, model, { randomStartProb: 0.6 });
  const evalEnv = new SuperTuxLevelSim(l.id, model, { randomStartProb: 0 });
  const r = await trainLevelOffline({
    memory, gameId: 'supertux', levelId: l.id, actions: SUPERTUX_ACTIONS, encoder, reward, env, evalEnv,
    maxStepsPerEpisode: evalEnv.maxSteps, progressOf: (o) => evalEnv.progress(o), maxEpisodes: episodes, demonstration: route.actions,
  });

  // Final evaluation of the saved best policy: 5 greedy runs from the real start (slightly different start pixels).
  const ckpt = memory.bestCheckpoint('supertux', l.id);
  const runs: Array<{ outcome: string; progress: number; failure?: string; atTile?: number }> = [];
  if (ckpt) {
    const agent = restoreAgent(memory.getCheckpointPayload<PolicyCheckpoint>(ckpt.id)!, { actions: new ActionSpace(trainable), encoder: { id: encoder.id, version: encoder.version } });
    for (let seed = 1; seed <= 5; seed++) {
      let obs = await evalEnv.reset({ seed });
      let res: Awaited<ReturnType<typeof evalEnv.step>> | undefined;
      let best = 0;
      for (let i = 0; i < evalEnv.maxSteps && !res?.done; i++) {
        res = await evalEnv.step(agent.selectAction(encoder.encode(obs), false).actionId);
        obs = res.observation;
        best = Math.max(best, evalEnv.progress(obs));
      }
      const death = obs.events.find((e) => e.type === 'player_died');
      runs.push({ outcome: res?.outcome ?? 'timeout', progress: Math.round(best * 100) / 100, failure: death?.cause ?? (res?.outcome ? undefined : 'did not reach the goal in time'), atTile: death ? Math.round(evalEnv.position.x / 32) : undefined });
    }
  }
  const completion = runs.filter((x) => x.outcome === 'success').length / Math.max(1, runs.length);
  const report = {
    kind: 'simulator', levelId: l.id, name: l.name, index: l.index, evaluatedAt: new Date().toISOString(),
    routeFound: route.success, routeProgress: route.progress,
    completionRate: completion, furthestProgress: Math.max(0, ...runs.map((x) => x.progress)),
    failures: runs.filter((x) => x.outcome !== 'success').map((x) => ({ cause: x.failure, atTile: x.atTile, progress: x.progress })),
    situationsLearned: r.states, episodes: r.episodes, aiTransitions: r.aiTransitions, humanReplayed: r.humanReplayed,
    startedFrom: r.startedFrom, checkpointId: ckpt?.id, trainingRunId: r.runId,
  };
  writeFileSync(join(reportDir, `sim-training-${l.id}.json`), JSON.stringify(report, null, 2));
  console.log(`  ${String(l.index).padStart(2)}. ${l.name.padEnd(30)} completion ${Math.round(completion * 100)}% (5 runs), furthest ${Math.round(report.furthestProgress * 100)}%, route ${route.success ? 'found' : `${Math.round(route.progress * 100)}%`}, ${r.states} situations (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}
