import type { ExecutionMode } from './game-types';
/**
 * DTOs exchanged between the Node server and the Next.js frontend.
 */

export type TrainingStatus =
  | 'not_trained'
  | 'training'
  | 'learning'
  | 'evaluation'
  | 'trained_checkpoint_available'
  | 'continuing_learning';

export const TRAINING_STATUS_LABELS: Record<TrainingStatus, string> = {
  not_trained: 'Not trained',
  training: 'Training',
  learning: 'Learning (from player)',
  evaluation: 'Evaluation',
  trained_checkpoint_available: 'Trained checkpoint available',
  continuing_learning: 'Continuing learning',
};

export type HarnessMode = 'idle' | 'observing' | 'training' | 'evaluating';

/** Where an answer/hint came from. Priority: rl_policy > memory > llm > uncertain. */
export type KnowledgeSource = 'rl_policy' | 'memory' | 'llm' | 'uncertain';

export interface SourceDecision {
  source: KnowledgeSource;
  consulted: boolean;
  used: boolean;
  reason: string;
}

export interface SituationSummary {
  available: boolean;
  levelId?: string;
  screen?: string;
  description: string;
  facts: string[];
  stateKey?: string;
  tags: string[];
}

export interface RecommendedAction {
  actionId: string;
  label: string;
  keys: string[];
  qValue: number;
  margin: number;
  visits: number;
  verified: boolean;
  verificationNotes: string[];
}

export interface ChatResponse {
  answer: string;
  source: KnowledgeSource;
  confidence: number;
  uncertain: boolean;
  intent: string;
  workflow: string;
  runId?: string;
  decisions: SourceDecision[];
  situation?: SituationSummary;
  recommendedAction?: RecommendedAction;
  /** Present when the LLM was used: the answering agent, its subagent delegations and the tools executed. */
  orchestration?: OrchestrationTraceDTO;
  /** The Super Agent's plan: which agents it chose, why, and the model the Harness selected. */
  plan?: { agents: string[]; reason: string; model?: string };
}

export interface OrchestrationTraceDTO {
  agent: string;
  delegations: Array<{ agent: string; success: boolean; durationMs: number; prompt: string }>;
  toolsUsed: Array<{ agent: string; tool: string; ok: boolean }>;
}

export interface Hint {
  id: string;
  text: string;
  source: KnowledgeSource;
  confidence: number;
  fingerprint: string;
  situation?: SituationSummary;
  createdAt: string;
}

export interface HintResponse {
  hint: Hint;
  /** True when the situation has not changed and the previous hint still applies (continuous mode). */
  unchanged: boolean;
  /** Withheld because the same hint was already shown recently (continuous mode never repeats). */
  suppressedRepeat?: boolean;
  /** Whether the hint was shown on top of the game window. */
  delivered?: boolean;
}

export interface FullGameHintSection {
  title: string;
  items: string[];
}

export interface FullGameLevelHints {
  levelId: string;
  name: string;
  index: number;
  objective: string;
  trainingStatus: TrainingStatus;
  sections: FullGameHintSection[];
}

export interface FullGameHints {
  gameId: string;
  gameName: string;
  isMock: boolean;
  howToStart: string;
  controls: { label: string; keys: string[]; meaning: string }[];
  levels: FullGameLevelHints[];
  general: string[];
  generatedAt: string;
}

export interface TrainingConfigDTO {
  learningRate: number;
  discountFactor: number;
  epsilonStart: number;
  epsilonMin: number;
  epsilonDecay: number;
  maxEpisodes: number;
  maxStepsPerEpisode: number;
  evaluationInterval: number;
  evaluationEpisodes: number;
  targetSuccessRate: number;
  minConsistency: number;
  requiredPassingEvaluations: number;
  patience: number;
  /** How the isolated training instance runs (must be supported by the adapter). */
  executionMode?: ExecutionMode;
  /** Game-speed multiplier for accelerated execution (adapter-specific bounds). */
  speed?: number;
}

export interface EpisodeRecordDTO {
  episode: number;
  totalReward: number;
  steps: number;
  outcome: 'success' | 'failure' | 'timeout';
  epsilon: number;
  progress: number;
}

export interface EvaluationResultDTO {
  id: string;
  runId: string;
  gameId: string;
  levelId: string;
  afterEpisode: number;
  episodes: number;
  successRate: number;
  meanReward: number;
  rewardStdDev: number;
  meanSteps: number;
  consistency: number;
  passed: boolean;
  createdAt: string;
}

export interface TrainingRunDTO {
  id: string;
  gameId: string;
  levelId: string;
  status: 'running' | 'completed' | 'stopped' | 'failed';
  stopReason?: string;
  config: TrainingConfigDTO;
  episodesCompleted: number;
  /** Number of AI-generated transitions in this run (AI experience, never mixed with human data). */
  aiTransitions: number;
  resumedFromCheckpointId?: string;
  bestEvaluation?: EvaluationResultDTO;
  readyForUse: boolean;
  startedAt: string;
  endedAt?: string;
}

export interface CheckpointDTO {
  id: string;
  gameId: string;
  levelId: string;
  runId?: string;
  episode: number;
  states: number;
  successRate: number;
  meanReward: number;
  consistency: number;
  trained: boolean;
  isBest: boolean;
  source: 'ai_training' | 'human_gameplay' | 'mixed';
  createdAt: string;
  /** "snapshot" = evaluated checkpoint; "working" = the level's single rolling human-learning checkpoint. */
  kind?: 'snapshot' | 'working';
  updatedAt?: string;
}

export interface LevelLearningStatusDTO {
  gameId: string;
  levelId: string;
  status: TrainingStatus;
  reason: string;
  activeRunId?: string;
  bestCheckpointId?: string;
  humanTransitions: number;
  aiTransitions: number;
  states: number;
}
