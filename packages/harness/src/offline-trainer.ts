import type { GameMemoryStore } from '@gaa/ai-brain';
import {
  ActionSpace, createCheckpoint, QLearningAgent, restoreAgent, runTrainingSession,
  type PolicyCheckpoint, type RLEnvironment, type RewardFunction, type StateEncoder, type StoppingCriteria,
} from '@gaa/reinforcement-learning';
import { createLogger, type EpisodeRecordDTO, type GameActionDefinition, type GameObservation, type TrainingConfigDTO } from '@gaa/shared';

const log = createLogger('harness.offline-trainer');

export interface OfflineTrainOptions {
  memory: GameMemoryStore;
  gameId: string;
  levelId: string;
  actions: GameActionDefinition[];
  encoder: StateEncoder<GameObservation>;
  reward: RewardFunction;
  /** Training environment (may use random starts) and evaluation environment (real level start). */
  env: RLEnvironment<GameObservation>;
  evalEnv: RLEnvironment<GameObservation>;
  maxStepsPerEpisode: number;
  progressOf?: (obs: GameObservation) => number | undefined;
  maxEpisodes?: number;
  evaluationInterval?: number;
  criteria?: Partial<StoppingCriteria>;
  signal?: AbortSignal;
  /** A route through the level (action ids from the real start) used as demonstrations during training. */
  demonstration?: string[];
  onProgress?: (p: { episode: number; epsilon: number; lastEval?: { successRate: number; meanProgress: number } }) => void;
}

export interface OfflineTrainResult {
  levelId: string;
  runId: string;
  episodes: number;
  aiTransitions: number;
  ready: boolean;
  stopReason: string;
  bestSuccessRate: number;
  bestProgress: number;
  states: number;
  startedFrom: 'empty' | 'checkpoint';
  humanReplayed: number;
  checkpointId?: string;
}

/**
 * Trains one level's Q-learning policy offline (in a simulator built from the level file: no game window and no
 * input to any game). The policy starts from the level's existing policy (which holds what was learned from the
 * player's own play) and every evaluated improvement is saved as a snapshot checkpoint that records the human
 * experience already included, so learning from the player continues on top of it.
 */
export async function trainLevelOffline(o: OfflineTrainOptions): Promise<OfflineTrainResult> {
  const { memory, gameId, levelId } = o;
  const space = new ActionSpace(o.actions.filter((a) => a.trainable !== false));
  const enc = { id: o.encoder.id, version: o.encoder.version };
  const maxEpisodes = o.maxEpisodes ?? 1500;
  const epsilonMin = 0.05;
  const hp = { learningRate: 0.2, discountFactor: 0.95, epsilonStart: 1, epsilonMin, epsilonDecay: Math.pow(epsilonMin, 1 / Math.max(1, maxEpisodes * 0.6)) };

  // Start from the existing policy (human learning included), then replay human experience not yet in it.
  let agent: QLearningAgent | undefined;
  let humanMark = 0;
  let humanUpdates = 0;
  const snapshot = memory.bestCheckpoint(gameId, levelId) ?? memory.latestCheckpoint(gameId, levelId);
  const working = memory.workingCheckpoint(gameId, levelId);
  const base = working && (!snapshot || (working.updatedAt ?? working.createdAt) > snapshot.createdAt) ? working : snapshot;
  if (base) {
    try {
      const payload = memory.getCheckpointPayload<PolicyCheckpoint>(base.id)!;
      agent = restoreAgent(payload, { actions: space, encoder: enc, hyperparameters: hp });
      humanMark = payload.meta?.humanExperienceMark ?? 0;
      humanUpdates = payload.meta?.humanUpdates ?? 0;
    } catch (e) {
      log.warn('Existing policy could not be restored; training from scratch', { levelId, error: String(e) });
    }
  }
  const startedFrom: OfflineTrainResult['startedFrom'] = agent ? 'checkpoint' : 'empty';
  agent ??= new QLearningAgent(space, undefined, hp);
  agent.epsilon = hp.epsilonStart;
  let humanReplayed = 0;
  for (const r of memory.experiencesAfter(gameId, levelId, humanMark, 'human')) {
    if (space.has(r.actionId)) { agent.learn({ stateKey: r.stateKey, actionId: r.actionId, reward: r.reward, nextStateKey: r.nextStateKey, done: r.done }); humanReplayed++; }
    humanMark = r.id;
  }
  humanUpdates += humanReplayed;
  const hasHuman = humanUpdates > 0;

  // Demonstrations: replay the found route through the evaluation environment and learn from it (repeatedly at the
  // start, then regularly during training so exploration does not wash it out).
  const demo = o.demonstration?.length ? o.demonstration : undefined;
  const replayDemo = async () => {
    let obs = await o.evalEnv.reset({ seed: 1, levelId });
    for (const a of demo!) {
      const s = o.encoder.encode(obs);
      const r = await o.evalEnv.step(a);
      agent!.learn({ stateKey: s.key, actionId: a, reward: o.reward.compute(obs, r.observation).total, nextStateKey: o.encoder.encode(r.observation).key, done: r.done });
      obs = r.observation;
      if (r.done) break;
    }
  };
  if (demo) for (let i = 0; i < 40; i++) await replayDemo();

  const criteria: StoppingCriteria = { maxEpisodes, targetSuccessRate: 0.9, minConsistency: 0.75, requiredPassingEvaluations: 3, patience: 0, ...o.criteria };
  const evaluationInterval = o.evaluationInterval ?? 50;
  const config: TrainingConfigDTO = {
    learningRate: hp.learningRate, discountFactor: hp.discountFactor, epsilonStart: hp.epsilonStart, epsilonMin: hp.epsilonMin, epsilonDecay: hp.epsilonDecay,
    maxEpisodes, maxStepsPerEpisode: o.maxStepsPerEpisode, evaluationInterval, evaluationEpisodes: 5,
    targetSuccessRate: criteria.targetSuccessRate, minConsistency: criteria.minConsistency, requiredPassingEvaluations: criteria.requiredPassingEvaluations, patience: criteria.patience,
  };
  const run = memory.createTrainingRun({ gameId, levelId, config, startEpisode: 0, resumedFrom: base?.id });
  let aiTransitions = 0;
  let pending: EpisodeRecordDTO[] = [];
  let bestSuccess = 0, bestProgress = 0, checkpointId: string | undefined;

  const result = await runTrainingSession({
    env: o.env, evalEnv: o.evalEnv, agent, encoder: o.encoder,
    reward: (prev, next) => o.reward.compute(prev, next).total,
    levelId, maxStepsPerEpisode: o.maxStepsPerEpisode, evaluationInterval, evaluationEpisodes: 5, criteria,
    progressOf: o.progressOf, signal: o.signal,
    onTransition: () => { aiTransitions++; },
    onEpisode: async (episode, r, epsilon) => {
      if (demo && episode % 5 === 0) await replayDemo();
      pending.push({ episode, totalReward: r.totalReward, steps: r.steps, outcome: r.outcome, epsilon, progress: r.progress });
      if (pending.length >= 100) { memory.recordEpisodes(run.id, pending); pending = []; }
      if (episode % 100 === 0) o.onProgress?.({ episode, epsilon });
    },
    onEvaluation: (episode, m, a) => {
      const ev = memory.recordEvaluation({
        runId: run.id, gameId, levelId, afterEpisode: episode, episodes: m.episodes, successRate: m.successRate, meanReward: m.meanReward,
        rewardStdDev: m.rewardStdDev, meanSteps: m.meanSteps, meanProgress: m.meanProgress, consistency: m.consistency, passed: a.passedThisEvaluation,
      } as Parameters<GameMemoryStore['recordEvaluation']>[0]);
      o.onProgress?.({ episode, epsilon: agent!.epsilon, lastEval: { successRate: m.successRate, meanProgress: m.meanProgress } });
      if (!a.improved && !a.ready) return;
      bestSuccess = Math.max(bestSuccess, m.successRate);
      bestProgress = Math.max(bestProgress, m.meanProgress);
      const payload = createCheckpoint(agent!, enc, episode, m, { humanExperienceMark: humanMark, humanUpdates });
      const ckpt = memory.saveCheckpoint({
        gameId, levelId, runId: run.id, episode, states: agent!.q.size(), successRate: m.successRate, meanReward: m.meanReward, consistency: m.consistency,
        trained: a.ready, source: hasHuman ? 'mixed' : 'ai_training', payload,
      });
      memory.markBestCheckpoint(gameId, levelId, ckpt.id);
      memory.updateTrainingRun(run.id, { bestEvalId: ev.id });
      checkpointId = ckpt.id;
    },
  });
  if (pending.length) memory.recordEpisodes(run.id, pending);
  memory.updateTrainingRun(run.id, {
    status: result.stopReason === 'aborted' ? 'stopped' : 'completed', stopReason: result.stopReason, episodesCompleted: result.episodesCompleted,
    ready: result.ready, aiTransitions, ended: true,
  });
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  memory.setLevelStatus(gameId, levelId, result.ready ? 'trained_checkpoint_available' : 'not_trained', result.ready
    ? `Trained offline from the level file: success ${pct(bestSuccess)} from the level start in the simulator (${result.episodesCompleted} episodes).`
    : `Offline training from the level file reached ${pct(bestProgress)} of the level (best success ${pct(bestSuccess)}) after ${result.episodesCompleted} episodes; not yet reliable.`);
  return {
    levelId, runId: run.id, episodes: result.episodesCompleted, aiTransitions, ready: result.ready, stopReason: result.stopReason,
    bestSuccessRate: bestSuccess, bestProgress, states: agent.q.size(), startedFrom, humanReplayed, checkpointId,
  };
}
