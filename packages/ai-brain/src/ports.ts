import type { PolicyCheckpoint, QLearningAgent, StateEncoder } from '@gaa/reinforcement-learning';
import type {
  CheckpointDTO,
  FrameCapture,
  GameManifest,
  GameObservation,
  LevelLearningStatusDTO,
  Logger,
} from '@gaa/shared';
import type { GameMemoryStore } from './memory/game-memory-store';
import type { LlmSettings } from './llm/llm-settings';
import type { AgentActivityMonitor } from './orchestration/activity';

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
  /**
   * Show a short message on top of the player's game window (hints). It never takes focus and never sends
   * input to the game. Returns false when the game window is not available.
   */
  showMessage(gameId: string, text: string, durationMs?: number): Promise<boolean>;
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
  saveCheckpoint(gameId: string, levelId: string, source: CheckpointDTO['source']): CheckpointDTO | null;
  /** Persist human learning (rolling working checkpoint + experience high-water mark). */
  commitHumanLearning(gameId: string, levelId: string, episodeEnded: boolean): { workingCheckpointId?: string; humanMark: number };
  exportCheckpoint?(checkpointId: string): PolicyCheckpoint | undefined;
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

export interface BrainDependencies {
  memory: GameMemoryStore;
  game: GameContextPort;
  policy: PolicyPort;
  llm: LlmSettings;
  logger: Logger;
  /** Live agent activity (set by the AI Brain). */
  activity?: AgentActivityMonitor;
}

export const BRAIN_CONTEXT_KEY = 'brain';
