import type { BrainDependencies, GameMemoryStore, HumanLearningProgress, HumanTransition, PolicyPort, PolicyView } from '@gaa/ai-brain';
import {
  ActionSpace,
  createCheckpoint,
  evaluatePolicy,
  evaluationPasses,
  evaluationScore,
  QLearningAgent,
  restoreAgent,
  type EvaluationMetrics,
  type PolicyCheckpoint,
  type StateEncoder,
  type StoppingCriteria,
} from '@gaa/reinforcement-learning';
import { createLogger, newId, type CheckpointDTO, type GameObservation, type LevelLearningStatusDTO, type TrainingStatus } from '@gaa/shared';
import { join } from 'node:path';
import { AdapterEnvironment } from './environment-bridge';
import type { GameSessionManager } from './game-session-manager';
import type { ModeController } from './mode-controller';

interface Entry {
  agent: QLearningAgent;
  checkpointId?: string;
  trained: boolean;
  /** Human experiences (by row id) already incorporated into this agent. */
  humanMark: number;
  /** Human transitions applied to this agent over its lifetime. */
  humanUpdates: number;
  /** Human episodes completed since the last human-learning evaluation. */
  humanEpisodesSinceEval: number;
}

export interface TrainingActivity {
  runId: string;
  levelId: string;
  phase: 'training' | 'evaluation';
  resumed: boolean;
}

/** Evaluation run id used for human-learning evaluations of a level (they are not part of an AI training run). */
export const humanEvalRunId = (levelId: string) => `human:${levelId}`;

/**
 * Holds the live Q-learning policies per (game, level), loads them from checkpoints, applies and
 * persists human-gameplay learning, evaluates it, and derives the training status of each level.
 */
export class PolicyRegistry implements PolicyPort {
  private entries = new Map<string, Entry>();
  private actionSpaces = new Map<string, ActionSpace>();
  private log = createLogger('harness.policy');
  /** Set by the TrainingManager so status reflects live runs. */
  activity = new Map<string, TrainingActivity>();
  /** Levels currently being played by a human (gameId → levelId). */
  observing = new Map<string, string>();
  /** Root directory for private files of isolated game instances (set by the Harness). */
  instancesDir?: string;

  constructor(
    private readonly memory: GameMemoryStore,
    private readonly sessions: GameSessionManager,
    private readonly modes: ModeController,
  ) {}

  private key(gameId: string, levelId: string) {
    return `${gameId}::${levelId}`;
  }

  actionSpace(gameId: string): ActionSpace {
    let s = this.actionSpaces.get(gameId);
    if (!s) {
      s = new ActionSpace(this.sessions.get(gameId).manifest.actions);
      this.actionSpaces.set(gameId, s);
    }
    return s;
  }

  getEncoder(gameId: string): StateEncoder<GameObservation> {
    return this.sessions.get(gameId).encoder;
  }

  /**
   * Load the agent for a level. Source order: the rolling human-learning working checkpoint when it is
   * newer than the best evaluated snapshot, otherwise the best (or latest) snapshot. Human experiences
   * recorded after the checkpoint's high-water mark are replayed, so human learning survives restarts.
   */
  getAgent(gameId: string, levelId: string, create = false): QLearningAgent | null {
    const k = this.key(gameId, levelId);
    const existing = this.entries.get(k);
    if (existing) return existing.agent;
    const snapshot = this.memory.bestCheckpoint(gameId, levelId) ?? this.memory.latestCheckpoint(gameId, levelId);
    const working = this.memory.workingCheckpoint(gameId, levelId);
    const useWorking = working && (!snapshot || (working.updatedAt ?? working.createdAt) > snapshot.createdAt);
    const ckpt = useWorking ? working : snapshot;
    let entry: Entry | undefined;
    if (ckpt) {
      try {
        const payload = this.memory.getCheckpointPayload<PolicyCheckpoint>(ckpt.id)!;
        const agent = this.restorePayload(gameId, payload);
        entry = {
          agent, checkpointId: ckpt.id, trained: this.hasTrainedCheckpoint(gameId, levelId),
          humanMark: payload.meta?.humanExperienceMark ?? 0, humanUpdates: payload.meta?.humanUpdates ?? 0, humanEpisodesSinceEval: 0,
        };
      } catch (e) {
        this.log.error('Failed to restore checkpoint; ignoring it', { checkpointId: ckpt.id, error: String(e) });
      }
    }
    if (!entry) {
      // No usable checkpoint: only build a policy if asked to, or if there is human experience to replay.
      const pendingHuman = this.memory.maxExperienceId(gameId, levelId, 'human');
      if (!create && !pendingHuman) return null;
      entry = { agent: new QLearningAgent(this.actionSpace(gameId)), trained: false, humanMark: 0, humanUpdates: 0, humanEpisodesSinceEval: 0 };
    }
    this.entries.set(k, entry);
    const replayed = this.replayHumanExperience(gameId, levelId, entry);
    if (replayed) this.log.info('Replayed human experience not yet in the checkpoint', { gameId, levelId, replayed, from: ckpt?.id ?? 'empty policy' });
    return entry.agent;
  }

  /** Apply stored human experiences newer than the entry's high-water mark (idempotent per mark). */
  private replayHumanExperience(gameId: string, levelId: string, entry: Entry): number {
    const space = this.actionSpace(gameId);
    const rows = this.memory.experiencesAfter(gameId, levelId, entry.humanMark, 'human');
    let n = 0;
    for (const r of rows) {
      if (space.has(r.actionId)) {
        entry.agent.learn({ stateKey: r.stateKey, actionId: r.actionId, reward: r.reward, nextStateKey: r.nextStateKey, done: r.done });
        n++;
      }
      entry.humanMark = r.id;
    }
    entry.humanUpdates += n;
    return n;
  }

  private restorePayload(gameId: string, payload: PolicyCheckpoint, hyper?: Partial<QLearningAgent['hp']>): QLearningAgent {
    const enc = this.getEncoder(gameId);
    return restoreAgent(payload, { actions: this.actionSpace(gameId), encoder: { id: enc.id, version: enc.version }, hyperparameters: hyper });
  }

  restore(gameId: string, checkpointId: string, hyper?: Partial<QLearningAgent['hp']>): QLearningAgent {
    const payload = this.memory.getCheckpointPayload<PolicyCheckpoint>(checkpointId);
    if (!payload) throw new Error(`Checkpoint ${checkpointId} not found`);
    return this.restorePayload(gameId, payload, hyper);
  }

  /** Install an agent as the active policy for a level (after training or resume). */
  setAgent(gameId: string, levelId: string, agent: QLearningAgent, checkpointId?: string): void {
    const payload = checkpointId ? this.memory.getCheckpointPayload<PolicyCheckpoint>(checkpointId) : undefined;
    const prev = this.entries.get(this.key(gameId, levelId));
    this.entries.set(this.key(gameId, levelId), {
      agent, checkpointId, trained: this.hasTrainedCheckpoint(gameId, levelId),
      humanMark: payload?.meta?.humanExperienceMark ?? prev?.humanMark ?? 0,
      humanUpdates: payload?.meta?.humanUpdates ?? prev?.humanUpdates ?? 0,
      humanEpisodesSinceEval: 0,
    });
  }

  /** Human-experience high-water mark of the live policy (carried into AI-training checkpoints). */
  humanMeta(gameId: string, levelId: string): { humanExperienceMark: number; humanUpdates: number } {
    const e = this.entries.get(this.key(gameId, levelId));
    return { humanExperienceMark: e?.humanMark ?? 0, humanUpdates: e?.humanUpdates ?? 0 };
  }

  hasTrainedCheckpoint(gameId: string, levelId: string): boolean {
    return this.memory.listCheckpoints(gameId, levelId, 500).some((c) => c.trained);
  }

  getPolicy(gameId: string, levelId: string): PolicyView {
    const agent = this.getAgent(gameId, levelId);
    const status = this.getLevelStatus(gameId, levelId);
    return { gameId, levelId, agent, encoder: this.getEncoder(gameId), status, trained: this.hasTrainedCheckpoint(gameId, levelId) };
  }

  getLevelStatus(gameId: string, levelId: string): LevelLearningStatusDTO {
    const trained = this.hasTrainedCheckpoint(gameId, levelId);
    const counts = this.memory.experienceCounts(gameId, levelId);
    const run = this.activity.get(gameId);
    const aiTransitions = this.memory.listTrainingRuns(gameId, levelId, 500).reduce((a, r) => a + r.aiTransitions, 0);
    const agent = this.entries.get(this.key(gameId, levelId))?.agent ?? null;
    const best = this.memory.bestCheckpoint(gameId, levelId);
    const working = this.memory.workingCheckpoint(gameId, levelId);
    const base = {
      gameId, levelId, humanTransitions: counts.human, aiTransitions: aiTransitions || counts.ai,
      states: agent?.q.size() ?? working?.states ?? best?.states ?? 0, bestCheckpointId: best?.id,
    };
    let status: TrainingStatus;
    let reason: string;
    if (run && run.levelId === levelId) {
      status = run.phase === 'evaluation' ? 'evaluation' : run.resumed || trained ? 'continuing_learning' : 'training';
      reason = run.phase === 'evaluation' ? 'Evaluating the greedy policy on unseen episode seeds.' : `Training run ${run.runId} in progress.`;
      return { ...base, status, reason, activeRunId: run.runId };
    }
    if (this.observing.get(gameId) === levelId) {
      status = trained ? 'continuing_learning' : 'learning';
      reason = `Learning from the player's gameplay (${counts.human} human transitions so far).`;
      return { ...base, status, reason };
    }
    const stored = this.memory.getLevelStatus(gameId, levelId);
    if (trained) {
      const tb = this.memory.listCheckpoints(gameId, levelId, 500).find((c) => c.trained);
      return { ...base, status: 'trained_checkpoint_available', reason: stored?.status === 'trained_checkpoint_available' ? stored.reason : `Trained checkpoint ${tb?.id} met the evaluation criteria.` };
    }
    if (base.states) reason = `Partial policy (${base.states} states${counts.human ? `, ${counts.human} human transitions` : ''}) has not met the readiness criteria yet.`;
    else reason = stored?.reason ?? 'No learning data yet.';
    return { ...base, status: 'not_trained', reason };
  }

  learnFromHuman(gameId: string, levelId: string, transitions: HumanTransition[]): { applied: number; skipped: number } {
    const agent = this.getAgent(gameId, levelId, true)!;
    const e = this.entries.get(this.key(gameId, levelId))!;
    const space = this.actionSpace(gameId);
    let applied = 0;
    let skipped = 0;
    for (const t of transitions) {
      if (t.source !== 'human' || !space.has(t.actionId)) {
        skipped++;
        continue;
      }
      agent.learn(t);
      applied++;
    }
    e.humanUpdates += applied;
    if (applied) {
      const trained = this.hasTrainedCheckpoint(gameId, levelId);
      this.memory.setLevelStatus(gameId, levelId, trained ? 'continuing_learning' : 'learning', `Applied ${applied} Q-updates from human gameplay.`);
    }
    return { applied, skipped };
  }

  /**
   * Persist human learning: advance the high-water mark to the recorded human experiences and update the
   * level's single rolling working checkpoint in place (no checkpoint-per-flush growth).
   */
  commitHumanLearning(gameId: string, levelId: string, episodeEnded: boolean): { workingCheckpointId?: string; humanMark: number } {
    const e = this.entries.get(this.key(gameId, levelId));
    if (!e) return { humanMark: 0 };
    e.humanMark = Math.max(e.humanMark, this.memory.maxExperienceId(gameId, levelId, 'human'));
    if (episodeEnded) e.humanEpisodesSinceEval++;
    const enc = this.getEncoder(gameId);
    const payload = createCheckpoint(e.agent, { id: enc.id, version: enc.version }, this.memory.latestCheckpoint(gameId, levelId)?.episode ?? 0, undefined, {
      humanExperienceMark: e.humanMark, humanUpdates: e.humanUpdates,
    });
    const w = this.memory.upsertWorkingCheckpoint({ gameId, levelId, states: e.agent.q.size(), episode: payload.episode, payload });
    return { workingCheckpointId: w.id, humanMark: e.humanMark };
  }

  /**
   * Evaluate the human-trained policy with the same readiness criteria as AI training (consecutive
   * passing greedy evaluations on an isolated instance). Saves an evaluated snapshot only when the
   * policy becomes ready or beats the best snapshot; otherwise only the working checkpoint is kept.
   */
  /** When false, human learning never triggers AI evaluation episodes on its own (HUMAN_LEARNING_EVALUATION=off). */
  autoEvaluateHuman = true;

  async evaluateHumanProgress(gameId: string, levelId: string, criteria: StoppingCriteria, opts: { force?: boolean } = {}): Promise<HumanLearningProgress> {
    const e = this.entries.get(this.key(gameId, levelId));
    const hints = this.sessions.get(gameId).adapter.getLearningHints?.() ?? {};
    const interval = Math.max(1, hints.humanEvaluationInterval ?? 1);
    if (!e) return { evaluated: false, reason: 'No policy for this level yet.' };
    if (!opts.force && !this.autoEvaluateHuman) {
      return { evaluated: false, reason: 'Automatic evaluation is switched off (it would run AI episodes in an isolated game). Your gameplay is stored and learned from.' };
    }
    if (!opts.force && e.humanEpisodesSinceEval < interval) {
      return { evaluated: false, reason: `Evaluating every ${interval} human episode(s); ${e.humanEpisodesSinceEval} so far.` };
    }
    const metrics = await this.evaluate(gameId, levelId, hints.humanEvaluationEpisodes ?? 10);
    if (!metrics) return { evaluated: false, reason: 'This game has no isolated instance to evaluate on; human learning is stored but not evaluated.' };
    e.humanEpisodesSinceEval = 0;
    const passed = evaluationPasses(metrics, criteria);
    const runId = humanEvalRunId(levelId);
    const previous = this.memory.listEvaluations(gameId, { runId, limit: Math.max(1, criteria.requiredPassingEvaluations - 1) });
    let consecutive = passed ? 1 : 0;
    if (passed) for (const p of previous) { if (p.passed) consecutive++; else break; }
    const ev = this.memory.recordEvaluation({
      runId, gameId, levelId, afterEpisode: e.humanUpdates, episodes: metrics.episodes, successRate: metrics.successRate, meanReward: metrics.meanReward,
      rewardStdDev: metrics.rewardStdDev, meanSteps: metrics.meanSteps, meanProgress: metrics.meanProgress, consistency: metrics.consistency, passed,
    });
    const ready = consecutive >= criteria.requiredPassingEvaluations;
    const best = this.memory.bestCheckpoint(gameId, levelId);
    const bestPayload = best ? this.memory.getCheckpointPayload<PolicyCheckpoint>(best.id) : undefined;
    const improves = !best || (!best.trained && evaluationScore(metrics) > (bestPayload?.metrics ? evaluationScore(bestPayload.metrics) : -Infinity));
    let checkpoint: CheckpointDTO | null = null;
    if (ready && !this.hasTrainedCheckpoint(gameId, levelId)) {
      checkpoint = this.saveCheckpoint(gameId, levelId, 'human_gameplay', metrics, { trained: true });
      this.memory.setLevelStatus(gameId, levelId, 'trained_checkpoint_available',
        `Readiness criteria met from human gameplay (success ${Math.round(metrics.successRate * 100)}%, consistency ${metrics.consistency.toFixed(2)}, ${consecutive} consecutive passing evaluations).`);
    } else if (improves || (ready && this.hasTrainedCheckpoint(gameId, levelId) && evaluationScore(metrics) > (bestPayload?.metrics ? evaluationScore(bestPayload.metrics) : -Infinity))) {
      checkpoint = this.saveCheckpoint(gameId, levelId, 'human_gameplay', metrics, { trained: ready });
    }
    return {
      evaluated: true, evaluationId: ev.id, successRate: metrics.successRate, consistency: metrics.consistency, meanReward: metrics.meanReward,
      passed, consecutivePasses: consecutive, ready, checkpointId: checkpoint?.id,
      reason: ready ? 'Policy meets the readiness criteria.' : passed ? `Passed ${consecutive}/${criteria.requiredPassingEvaluations} required consecutive evaluations.` : 'Evaluation did not pass the readiness criteria.',
    };
  }

  saveCheckpoint(gameId: string, levelId: string, source: CheckpointDTO['source'], metrics?: EvaluationMetrics, opts: { runId?: string; episode?: number; trained?: boolean } = {}): CheckpointDTO | null {
    const e = this.entries.get(this.key(gameId, levelId));
    if (!e) return null;
    const enc = this.getEncoder(gameId);
    const episode = opts.episode ?? (this.memory.latestCheckpoint(gameId, levelId)?.episode ?? 0);
    const payload = createCheckpoint(e.agent, { id: enc.id, version: enc.version }, episode, metrics, { humanExperienceMark: e.humanMark, humanUpdates: e.humanUpdates });
    const ckpt = this.memory.saveCheckpoint({
      gameId, levelId, runId: opts.runId, episode, states: e.agent.q.size(),
      successRate: metrics?.successRate ?? 0, meanReward: metrics?.meanReward ?? 0, consistency: metrics?.consistency ?? 0,
      trained: opts.trained ?? false, source, payload,
    });
    e.checkpointId = ckpt.id;
    // An evaluated snapshot now holds everything the working checkpoint held.
    this.memory.deleteWorkingCheckpoint(gameId, levelId);
    this.maybeMarkBest(gameId, levelId, ckpt, metrics);
    return this.memory.getCheckpoint(ckpt.id)!;
  }

  /** Best = trained checkpoints first, then highest evaluation score. */
  private maybeMarkBest(gameId: string, levelId: string, ckpt: CheckpointDTO, metrics?: EvaluationMetrics): void {
    if (!metrics) return;
    const best = this.memory.bestCheckpoint(gameId, levelId);
    const bestPayload = best ? this.memory.getCheckpointPayload<PolicyCheckpoint>(best.id) : undefined;
    const bestScore = bestPayload?.metrics ? evaluationScore(bestPayload.metrics) : -Infinity;
    const better = !best || (ckpt.trained && !best.trained) || ((ckpt.trained || !best.trained) && evaluationScore(metrics) > bestScore);
    if (better) this.memory.markBestCheckpoint(gameId, levelId, ckpt.id);
  }

  /** Greedy evaluation on an isolated instance (never the user's live game). The instance is shut down afterwards. */
  async evaluate(gameId: string, levelId: string, episodes: number): Promise<EvaluationMetrics | null> {
    const rt = this.sessions.get(gameId);
    const agent = this.getAgent(gameId, levelId);
    if (!agent || !rt.adapter.createTrainingInstance || rt.adapter.getCapabilities().isolation === 'none') return null;
    const caps = rt.adapter.getCapabilities();
    const instance = rt.adapter.createTrainingInstance({
      lives: 1, instanceId: newId('eval'), execution: { mode: caps.trainingExecution[0] ?? 'headless' },
      workDir: this.instancesDir ? join(this.instancesDir, gameId) : undefined,
    });
    try {
      return await evaluatePolicy({
        env: new AdapterEnvironment(instance, levelId), agent, encoder: rt.encoder, reward: (p, n) => rt.reward.compute(p, n).total, episodes,
        maxSteps: rt.adapter.getLearningHints?.().maxStepsPerEpisode ?? 500, levelId, progressOf: (o) => o.progress,
      });
    } finally {
      await instance.shutdown().catch(() => undefined);
    }
  }

  /** Modes are consulted so dashboards can show what each game is doing. */
  modeOf(gameId: string) {
    return this.modes.get(gameId);
  }
}

export type { BrainDependencies };
