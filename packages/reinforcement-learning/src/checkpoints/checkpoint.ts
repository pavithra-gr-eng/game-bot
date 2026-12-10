import { ActionSpace } from '../actions/action-space';
import type { EvaluationMetrics } from '../evaluation/evaluator';
import { QLearningAgent, type QLearningHyperparameters } from '../q-learning/q-learning-agent';
import { QTable, type SerializedQTable } from '../q-table/q-table';

export const CHECKPOINT_FORMAT_VERSION = 1;

/** Serializable snapshot of a learned policy. Storage is provided by the caller (AI Brain memory). */
export interface PolicyCheckpoint {
  formatVersion: number;
  algorithm: 'q-learning';
  encoder: { id: string; version: number };
  actionIds: string[];
  hyperparameters: QLearningHyperparameters;
  epsilon: number;
  episode: number;
  updates: number;
  valueFunction: SerializedQTable;
  metrics?: EvaluationMetrics;
  /** Provenance: which human experiences are already incorporated (high-water mark of experience ids). */
  meta?: CheckpointMeta;
}

export interface CheckpointMeta {
  humanExperienceMark?: number;
  /** Total human transitions applied to this policy. */
  humanUpdates?: number;
}

export function createCheckpoint(
  agent: QLearningAgent,
  encoder: { id: string; version: number },
  episode: number,
  metrics?: EvaluationMetrics,
  meta?: CheckpointMeta,
): PolicyCheckpoint {
  const vf = agent.q.serialize() as SerializedQTable;
  if (vf.kind !== 'q-table') throw new Error('Only q-table checkpoints are supported');
  return {
    formatVersion: CHECKPOINT_FORMAT_VERSION,
    algorithm: 'q-learning',
    encoder: { id: encoder.id, version: encoder.version },
    actionIds: agent.actions.ids(),
    hyperparameters: { ...agent.hp },
    epsilon: agent.epsilon,
    episode,
    updates: agent.updates,
    valueFunction: vf,
    metrics,
    meta,
  };
}

export interface RestoreOptions {
  actions: ActionSpace;
  encoder: { id: string; version: number };
  /** Override hyperparameters when continuing training. */
  hyperparameters?: Partial<QLearningHyperparameters>;
  /** Keep the checkpoint's epsilon (continue exploring where it left off). */
  keepEpsilon?: boolean;
  seed?: number;
}

/** Restore an agent from a checkpoint, validating it matches the current action space and encoder. */
export function restoreAgent(cp: PolicyCheckpoint, o: RestoreOptions): QLearningAgent {
  if (cp.formatVersion !== CHECKPOINT_FORMAT_VERSION) throw new Error(`Unsupported checkpoint format ${cp.formatVersion}`);
  if (cp.encoder.id !== o.encoder.id || cp.encoder.version !== o.encoder.version) {
    throw new Error(`Checkpoint encoder ${cp.encoder.id}@${cp.encoder.version} does not match ${o.encoder.id}@${o.encoder.version}`);
  }
  const ids = o.actions.ids();
  if (ids.length !== cp.actionIds.length || ids.some((id, i) => id !== cp.actionIds[i])) {
    throw new Error('Checkpoint action space does not match the game adapter action space');
  }
  const table = QTable.deserialize(cp.valueFunction);
  const agent = new QLearningAgent(o.actions, table, { ...cp.hyperparameters, ...o.hyperparameters }, o.seed);
  if (o.keepEpsilon !== false) agent.epsilon = Math.max(agent.hp.epsilonMin, Math.min(cp.epsilon, agent.hp.epsilonStart));
  agent.updates = cp.updates;
  return agent;
}
