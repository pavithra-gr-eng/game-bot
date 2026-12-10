import type { ExperienceRecord, GameMemoryStore, TrainingPort } from '@gaa/ai-brain';
import {
  DEFAULT_HYPERPARAMETERS,
  QLearningAgent,
  runTrainingSession,
  validateHyperparameters,
  type EpisodeResult,
  type EvaluationMetrics,
  type Transition,
} from '@gaa/reinforcement-learning';
import { join } from 'node:path';
import type { GameAdapter } from '@gaa/game-integration';
import { AppError, badRequest, conflict, createLogger, EventBus, type EpisodeRecordDTO, type ExecutionMode, type TrainingConfigDTO, type TrainingRunDTO } from '@gaa/shared';
import type { ControlPermissions } from './control-permissions';
import { AdapterEnvironment } from './environment-bridge';
import type { GameSessionManager } from './game-session-manager';
import type { ModeController } from './mode-controller';
import type { PolicyRegistry } from './policy-registry';

export interface TrainingEvents extends Record<string, unknown> {
  progress: { gameId: string; runId: string; episode: number; reward: number; outcome: string; epsilon: number };
  evaluation: { gameId: string; runId: string; episode: number; successRate: number; consistency: number; passed: boolean; ready: boolean };
  finished: { gameId: string; runId: string; status: TrainingRunDTO['status']; stopReason: string; ready: boolean };
}

interface ActiveRun {
  runId: string;
  gameId: string;
  levelId: string;
  abort: AbortController;
  done: Promise<void>;
}

/** Sample 1 in N non-terminal AI transitions into experience memory (all terminal ones are kept). */
const AI_EXPERIENCE_SAMPLE = 20;

/**
 * Runs Q-learning training sessions on isolated training instances, persists episodes,
 * evaluations and checkpoints, and decides readiness from evaluation evidence only.
 */
export class TrainingManager implements TrainingPort {
  readonly events = new EventBus<TrainingEvents>();
  private active = new Map<string, ActiveRun>();
  private log = createLogger('harness.training');

  constructor(
    private readonly memory: GameMemoryStore,
    private readonly sessions: GameSessionManager,
    private readonly policies: PolicyRegistry,
    private readonly modes: ModeController,
    private readonly permissions: ControlPermissions,
    /** Where separate-process training instances keep their private files. */
    private readonly instancesDir: string,
  ) {}

  defaultConfig(gameId: string): TrainingConfigDTO {
    const hints = this.sessions.get(gameId).adapter.getLearningHints?.() ?? {};
    return {
      learningRate: DEFAULT_HYPERPARAMETERS.learningRate,
      discountFactor: DEFAULT_HYPERPARAMETERS.discountFactor,
      epsilonStart: DEFAULT_HYPERPARAMETERS.epsilonStart,
      epsilonMin: DEFAULT_HYPERPARAMETERS.epsilonMin,
      epsilonDecay: DEFAULT_HYPERPARAMETERS.epsilonDecay,
      maxEpisodes: 4000,
      maxStepsPerEpisode: hints.maxStepsPerEpisode ?? 500,
      evaluationInterval: 50,
      evaluationEpisodes: 20,
      targetSuccessRate: 0.9,
      minConsistency: 0.75,
      requiredPassingEvaluations: 3,
      patience: 0,
      executionMode: this.sessions.get(gameId).adapter.getCapabilities().trainingExecution[0],
    };
  }

  getActiveRun(gameId: string): TrainingRunDTO | undefined {
    const a = this.active.get(gameId);
    return a ? this.memory.getTrainingRun(a.runId) : undefined;
  }

  isTraining(gameId: string): boolean {
    return this.active.has(gameId);
  }

  async startTraining(req: {
    gameId: string; levelId: string; config?: Partial<TrainingConfigDTO>; resumeFromCheckpointId?: string;
    /** Explicit approval to train on the user's live game when the adapter has no isolated instance. */
    allowLiveControl?: boolean;
  }): Promise<TrainingRunDTO> {
    const { gameId, levelId } = req;
    const rt = this.sessions.get(gameId);
    if (!rt.manifest.levels.some((l) => l.id === levelId)) throw badRequest(`Unknown level ${levelId} for ${gameId}`);
    if (this.active.has(gameId)) throw conflict(`A training run is already active for ${gameId}`);
    const config = { ...this.defaultConfig(gameId), ...stripUndefined(req.config ?? {}) };
    validateConfig(config);
    // Isolation policy: AI training/evaluation never takes over the user's live game window.
    const caps = rt.adapter.getCapabilities();
    const isolated = !!rt.adapter.createTrainingInstance && caps.isolation !== 'none';
    if (!isolated) {
      if (!req.allowLiveControl || !this.permissions.isGranted(gameId)) {
        throw conflict(
          `${rt.manifest.name} has no isolated training instance, so training would control your live game window. ` +
            'This requires explicit approval: grant live control for this game and start training with allowLiveControl=true.',
          { isolation: caps.isolation },
        );
      }
    }
    const mode: ExecutionMode = config.executionMode ?? caps.trainingExecution[0] ?? 'realtime';
    if (isolated && !caps.trainingExecution.includes(mode)) {
      throw badRequest(`Execution mode "${mode}" is not supported by ${rt.manifest.name}. Supported: ${caps.trainingExecution.join(', ')}`);
    }
    config.executionMode = mode;

    // Build or restore the agent.
    let agent: QLearningAgent;
    let startEpisode = 0;
    const hyper = {
      learningRate: config.learningRate, discountFactor: config.discountFactor, epsilonStart: config.epsilonStart,
      epsilonMin: config.epsilonMin, epsilonDecay: config.epsilonDecay,
    };
    if (req.resumeFromCheckpointId) {
      const ckpt = this.memory.getCheckpoint(req.resumeFromCheckpointId);
      if (!ckpt || ckpt.gameId !== gameId || ckpt.levelId !== levelId) throw badRequest('Checkpoint does not belong to this game/level');
      agent = this.policies.restore(gameId, ckpt.id, hyper);
      startEpisode = ckpt.episode;
    } else {
      const existing = this.policies.getAgent(gameId, levelId);
      agent = existing ? new QLearningAgent(existing.actions, existing.q, hyper) : new QLearningAgent(this.policies.actionSpace(gameId), undefined, hyper);
      agent.epsilon = config.epsilonStart;
    }
    if (startEpisode >= config.maxEpisodes) config.maxEpisodes = startEpisode + config.maxEpisodes;

    this.modes.enter(gameId, 'training', `level ${levelId}`);
    let run: TrainingRunDTO;
    try {
      run = this.memory.createTrainingRun({ gameId, levelId, config, startEpisode, resumedFrom: req.resumeFromCheckpointId });
    } catch (e) {
      this.modes.exit(gameId);
      throw e;
    }
    const resumed = !!req.resumeFromCheckpointId || this.policies.hasTrainedCheckpoint(gameId, levelId);
    this.policies.activity.set(gameId, { runId: run.id, levelId, phase: 'training', resumed });
    this.policies.setAgent(gameId, levelId, agent, req.resumeFromCheckpointId);
    this.memory.setLevelStatus(gameId, levelId, resumed ? 'continuing_learning' : 'training', `Run ${run.id} started${req.resumeFromCheckpointId ? ` from checkpoint ${req.resumeFromCheckpointId}` : ''}.`);

    // Isolated instances: training never touches the human-facing game instance.
    let trainAdapter: GameAdapter;
    let evalAdapter: GameAdapter;
    if (isolated) {
      const execution = { mode, speed: config.speed };
      const workDir = join(this.instancesDir, gameId);
      trainAdapter = rt.adapter.createTrainingInstance!({ lives: 1, seed: 11, execution, instanceId: `${run.id}-train`, workDir });
      // Separate-process games reuse the training instance for evaluation (one extra game process at most).
      evalAdapter = caps.isolation === 'separate-process' ? trainAdapter : rt.adapter.createTrainingInstance!({ lives: 1, seed: 97, execution, instanceId: `${run.id}-eval`, workDir });
    } else {
      this.log.warn('Training on the LIVE game instance with explicit user approval', { gameId, runId: run.id });
      trainAdapter = rt.adapter;
      evalAdapter = rt.adapter;
    }
    const abort = new AbortController();
    const done = this.execute({ runId: run.id, gameId, levelId, config, agent, startEpisode, trainAdapter, evalAdapter, abort }).finally(async () => {
      if (isolated) {
        await trainAdapter.shutdown().catch(() => undefined);
        if (evalAdapter !== trainAdapter) await evalAdapter.shutdown().catch(() => undefined);
      }
      this.active.delete(gameId);
      this.policies.activity.delete(gameId);
      this.modes.exit(gameId, 'training', 'evaluating');
    });
    this.active.set(gameId, { runId: run.id, gameId, levelId, abort, done });
    this.log.info('Training started', { runId: run.id, gameId, levelId, resumedFrom: req.resumeFromCheckpointId });
    return this.memory.getTrainingRun(run.id)!;
  }

  private async execute(p: {
    runId: string; gameId: string; levelId: string; config: TrainingConfigDTO; agent: QLearningAgent; startEpisode: number;
    trainAdapter: import('@gaa/game-integration').GameAdapter; evalAdapter: import('@gaa/game-integration').GameAdapter; abort: AbortController;
  }): Promise<void> {
    const { runId, gameId, levelId, config, agent } = p;
    const rt = this.sessions.get(gameId);
    const episodeBuf: EpisodeRecordDTO[] = [];
    const expBuf: ExperienceRecord[] = [];
    let aiTransitions = 0;
    let lastEpisode = p.startEpisode;
    let lastMetrics: EvaluationMetrics | undefined;
    let lastCheckpointEpisode = -1;
    const flush = () => {
      this.memory.recordEpisodes(runId, episodeBuf.splice(0));
      this.memory.recordExperiences(expBuf.splice(0));
      this.memory.updateTrainingRun(runId, { episodesCompleted: lastEpisode, aiTransitions });
    };
    try {
      const result = await runTrainingSession({
        env: new AdapterEnvironment(p.trainAdapter, levelId),
        evalEnv: new AdapterEnvironment(p.evalAdapter, levelId),
        agent,
        encoder: rt.encoder,
        reward: (prev, next) => rt.reward.compute(prev, next).total,
        levelId,
        maxStepsPerEpisode: config.maxStepsPerEpisode,
        evaluationInterval: config.evaluationInterval,
        evaluationEpisodes: config.evaluationEpisodes,
        criteria: {
          maxEpisodes: config.maxEpisodes, targetSuccessRate: config.targetSuccessRate, minConsistency: config.minConsistency,
          requiredPassingEvaluations: config.requiredPassingEvaluations, patience: config.patience,
        },
        startEpisode: p.startEpisode,
        seed: hashSeed(runId),
        progressOf: (o) => o.progress,
        signal: p.abort.signal,
        onPhase: (phase) => {
          const a = this.policies.activity.get(gameId);
          if (a) a.phase = phase;
          if (phase === 'evaluation') this.modes.transition(gameId, 'training', 'evaluating');
          else this.modes.transition(gameId, 'evaluating', 'training');
        },
        onTransition: (t: Transition) => {
          aiTransitions++;
          if (t.done || aiTransitions % AI_EXPERIENCE_SAMPLE === 0) {
            const outcome = !t.done ? undefined : t.reward > 10 ? 'complete' : t.reward < -10 ? 'death' : 'timeout';
            expBuf.push({ gameId, levelId, stateKey: t.stateKey, actionId: t.actionId, reward: t.reward, nextStateKey: t.nextStateKey, done: t.done, outcome, source: 'ai' });
          }
        },
        onEpisode: (episode: number, r: EpisodeResult, epsilon: number) => {
          lastEpisode = episode;
          episodeBuf.push({ episode, totalReward: r.totalReward, steps: r.steps, outcome: r.outcome, epsilon, progress: r.progress });
          if (episodeBuf.length >= 25) flush();
          this.events.emit('progress', { gameId, runId, episode, reward: r.totalReward, outcome: r.outcome, epsilon });
        },
        onEvaluation: (episode, m, a) => {
          flush();
          lastMetrics = m;
          const ev = this.memory.recordEvaluation({
            runId, gameId, levelId, afterEpisode: episode, episodes: m.episodes, successRate: m.successRate, meanReward: m.meanReward,
            rewardStdDev: m.rewardStdDev, meanSteps: m.meanSteps, meanProgress: m.meanProgress, consistency: m.consistency, passed: a.passedThisEvaluation,
          });
          if (a.improved) this.memory.updateTrainingRun(runId, { bestEvalId: ev.id });
          this.policies.saveCheckpoint(gameId, levelId, 'ai_training', m, { runId, episode, trained: a.ready });
          lastCheckpointEpisode = episode;
          if (a.ready) this.memory.updateTrainingRun(runId, { ready: true });
          this.memory.setLevelStatus(gameId, levelId, a.ready ? 'trained_checkpoint_available' : 'training', a.reason);
          this.events.emit('evaluation', { gameId, runId, episode, successRate: m.successRate, consistency: m.consistency, passed: a.passedThisEvaluation, ready: a.ready });
        },
      });
      flush();
      if (lastCheckpointEpisode !== result.episodesCompleted) {
        this.policies.saveCheckpoint(gameId, levelId, 'ai_training', lastMetrics, { runId, episode: result.episodesCompleted, trained: false });
      }
      const status: TrainingRunDTO['status'] = result.stopReason === 'aborted' ? 'stopped' : 'completed';
      this.memory.updateTrainingRun(runId, { status, stopReason: result.stopReason, ready: result.ready, ended: true, episodesCompleted: result.episodesCompleted });
      this.finalizeStatus(gameId, levelId, result.ready, result.stopReason, result.bestEvaluation);
      this.events.emit('finished', { gameId, runId, status, stopReason: result.stopReason, ready: result.ready });
      this.log.info('Training finished', { runId, stopReason: result.stopReason, ready: result.ready, episodes: result.episodesCompleted });
    } catch (e) {
      flush();
      const msg = e instanceof Error ? e.message : String(e);
      this.memory.updateTrainingRun(runId, { status: 'failed', stopReason: msg, ended: true });
      this.memory.setLevelStatus(gameId, levelId, 'not_trained', `Training failed: ${msg}`);
      this.events.emit('finished', { gameId, runId, status: 'failed', stopReason: msg, ready: false });
      this.log.error('Training failed', { runId, error: msg });
    }
  }

  /** After a run, the active policy becomes the best evaluated checkpoint and the level status is decided. */
  private finalizeStatus(gameId: string, levelId: string, ready: boolean, stopReason: string, best?: EvaluationMetrics): void {
    const bestCkpt = this.memory.bestCheckpoint(gameId, levelId);
    if (bestCkpt) {
      try {
        this.policies.setAgent(gameId, levelId, this.policies.restore(gameId, bestCkpt.id), bestCkpt.id);
      } catch (e) {
        this.log.error('Could not load best checkpoint after training', { error: String(e) });
      }
    }
    const pct = (x?: number) => (x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
    if (ready) {
      this.memory.setLevelStatus(gameId, levelId, 'trained_checkpoint_available', `Readiness criteria met (best success ${pct(best?.successRate)}, consistency ${best?.consistency.toFixed(2) ?? 'n/a'}).`);
    } else if (this.policies.hasTrainedCheckpoint(gameId, levelId)) {
      this.memory.setLevelStatus(gameId, levelId, 'trained_checkpoint_available', `Latest run ended (${stopReason}) without new readiness; an earlier trained checkpoint is still available.`);
    } else {
      this.memory.setLevelStatus(gameId, levelId, 'not_trained', `Run ended (${stopReason}) before meeting the readiness criteria — best success ${pct(best?.successRate)}. Continue training to improve.`);
    }
  }

  async stopTraining(gameId: string): Promise<boolean> {
    const a = this.active.get(gameId);
    if (!a) return false;
    a.abort.abort();
    await a.done;
    return true;
  }

  /** Wait for the active run of a game to finish (tests / graceful shutdown). */
  async waitFor(gameId: string): Promise<void> {
    await this.active.get(gameId)?.done;
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.active.keys()].map((g) => this.stopTraining(g)));
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;
}

function validateConfig(c: TrainingConfigDTO): void {
  try {
    validateHyperparameters(c);
  } catch (e) {
    throw badRequest((e as Error).message);
  }
  const intFields: Array<keyof TrainingConfigDTO> = ['maxEpisodes', 'maxStepsPerEpisode', 'evaluationInterval', 'evaluationEpisodes', 'requiredPassingEvaluations'];
  for (const f of intFields) if (!Number.isInteger(c[f]) || (c[f] as number) < 1) throw badRequest(`${f} must be a positive integer`);
  if (c.targetSuccessRate < 0 || c.targetSuccessRate > 1) throw badRequest('targetSuccessRate must be in [0,1]');
  if (c.minConsistency < 0 || c.minConsistency > 1) throw badRequest('minConsistency must be in [0,1]');
  if (c.maxEpisodes > 200_000) throw new AppError('maxEpisodes too large', 'BAD_REQUEST', 400);
}

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) % 100_000;
}
