import type { PolicyCheckpoint, QLearningAgent, StateEncoder, EvaluationMetrics, StoppingCriteria } from '@gaa/reinforcement-learning';
import type {
  CheckpointDTO,
  FrameCapture,
  GameManifest,
  GameObservation,
  LevelLearningStatusDTO,
  Logger,
  TrainingConfigDTO,
  TrainingRunDTO,
} from '@gaa/shared';
import type { GameMemoryStore } from './memory/game-memory-store';
import type { LlmSettings } from './llm/llm-settings';

/**
 * Ports are the contracts the AI Brain needs from the Harness. The Harness implements them;
 * the Brain never touches game adapters, timers or training loops directly.
 */
export interface GameContextPort {
  listGameIds(): string[];
  getManifest(gameId: string): GameManifest;
  /** Current observation of the human-facing game instance, or null if no game is running. */
  getObservation(gameId: string): Promise<GameObservation | null>;
  captureFrame(gameId: string): Promise<FrameCapture | null>;
}

export interface PolicyView {
  gameId: string;
  levelId: string;
  agent: QLearningAgent | null;
  encoder: StateEncoder<GameObservation>;
  status: LevelLearningStatusDTO;
  /** True only when evaluation-based readiness criteria were met. */
  trained: boolean;
}

export interface PolicyPort {
  getPolicy(gameId: string, levelId: string): PolicyView;
  getEncoder(gameId: string): StateEncoder<GameObservation>;
  getLevelStatus(gameId: string, levelId: string): LevelLearningStatusDTO;
  /** Off-policy Q-learning updates from human transitions. Rejects non-human transitions. */
  learnFromHuman(gameId: string, levelId: string, transitions: HumanTransition[]): { applied: number; skipped: number };
  saveCheckpoint(gameId: string, levelId: string, source: CheckpointDTO['source'], metrics?: EvaluationMetrics): CheckpointDTO | null;
  /** Greedy evaluation on an isolated instance; null if the adapter has no isolated instance. */
  evaluate(gameId: string, levelId: string, episodes: number): Promise<EvaluationMetrics | null>;
  /** Persist human learning (rolling working checkpoint + experience high-water mark). */
  commitHumanLearning(gameId: string, levelId: string, episodeEnded: boolean): { workingCheckpointId?: string; humanMark: number };
  /** Evaluate human-learned progress with the training readiness criteria; may save a (trained) snapshot. */
  evaluateHumanProgress(gameId: string, levelId: string, criteria: StoppingCriteria, opts?: { force?: boolean }): Promise<HumanLearningProgress>;
  exportCheckpoint?(checkpointId: string): PolicyCheckpoint | undefined;
}

export interface HumanLearningProgress {
  evaluated: boolean;
  reason: string;
  evaluationId?: string;
  successRate?: number;
  consistency?: number;
  meanReward?: number;
  passed?: boolean;
  consecutivePasses?: number;
  ready?: boolean;
  checkpointId?: string;
}

export interface HumanTransition {
  stateKey: string;
  actionId: string;
  reward: number;
  nextStateKey: string;
  done: boolean;
  outcome?: 'death' | 'complete' | 'timeout';
  source: 'human' | 'ai';
  tick: number;
}

export interface TrainingPort {
  startTraining(req: { gameId: string; levelId: string; config?: Partial<TrainingConfigDTO>; resumeFromCheckpointId?: string; allowLiveControl?: boolean }): Promise<TrainingRunDTO>;
  stopTraining(gameId: string): Promise<boolean>;
  getActiveRun(gameId: string): TrainingRunDTO | undefined;
  defaultConfig(gameId: string): TrainingConfigDTO;
}

export interface BrainDependencies {
  memory: GameMemoryStore;
  game: GameContextPort;
  policy: PolicyPort;
  training: TrainingPort;
  llm: LlmSettings;
  logger: Logger;
}

export const BRAIN_CONTEXT_KEY = 'brain';
