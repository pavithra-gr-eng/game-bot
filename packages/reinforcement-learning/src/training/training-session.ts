import type { RLEnvironment, StateEncoder, Transition } from '../core/types';
import { evaluatePolicy, type EvaluationMetrics } from '../evaluation/evaluator';
import { ReadinessTracker, type ReadinessAssessment, type StoppingCriteria } from '../evaluation/readiness';
import type { QLearningAgent } from '../q-learning/q-learning-agent';
import { runEpisode, type EpisodeResult } from './episode-runner';

export interface TrainingSessionOptions<TObs> {
  env: RLEnvironment<TObs>;
  /** Separate environment instance for evaluation so training state is never disturbed. */
  evalEnv?: RLEnvironment<TObs>;
  agent: QLearningAgent;
  encoder: StateEncoder<TObs>;
  reward: (prev: TObs | undefined, next: TObs) => number;
  levelId?: string;
  maxStepsPerEpisode: number;
  evaluationInterval: number;
  evaluationEpisodes: number;
  criteria: StoppingCriteria;
  /** Episode number to start counting from (for resumed training). */
  startEpisode?: number;
  seed?: number;
  progressOf?: (obs: TObs) => number | undefined;
  signal?: AbortSignal;
  onPhase?: (phase: 'training' | 'evaluation') => void;
  onEpisode?: (episode: number, r: EpisodeResult, epsilon: number) => void | Promise<void>;
  onTransition?: (t: Transition) => void;
  onEvaluation?: (episode: number, m: EvaluationMetrics, a: ReadinessAssessment & { improved: boolean }) => void | Promise<void>;
}

export interface TrainingSessionResult {
  episodesCompleted: number;
  stopReason: 'criteria_met' | 'max_episodes' | 'no_improvement' | 'aborted';
  ready: boolean;
  lastEvaluation?: EvaluationMetrics;
  bestEvaluation?: EvaluationMetrics;
}

/**
 * Full training loop: ε-greedy episodes with online Q-learning, periodic greedy evaluation,
 * and readiness/stopping decisions driven by evaluation results.
 */
export async function runTrainingSession<TObs>(o: TrainingSessionOptions<TObs>): Promise<TrainingSessionResult> {
  const tracker = new ReadinessTracker(o.criteria);
  const start = o.startEpisode ?? 0;
  const seed = o.seed ?? 7;
  let episode = start;
  let last: EvaluationMetrics | undefined;
  let best: EvaluationMetrics | undefined;
  o.onPhase?.('training');

  while (episode < o.criteria.maxEpisodes) {
    if (o.signal?.aborted) return { episodesCompleted: episode, stopReason: 'aborted', ready: false, lastEvaluation: last, bestEvaluation: best };
    const r = await runEpisode({
      env: o.env,
      agent: o.agent,
      encoder: o.encoder,
      reward: o.reward,
      maxSteps: o.maxStepsPerEpisode,
      explore: true,
      learn: true,
      seed: seed * 100_003 + episode,
      levelId: o.levelId,
      progressOf: o.progressOf,
      onTransition: o.onTransition,
      signal: o.signal,
    });
    episode++;
    o.agent.decayEpsilon();
    await o.onEpisode?.(episode, r, o.agent.epsilon);

    if (episode % o.evaluationInterval === 0 || episode >= o.criteria.maxEpisodes) {
      o.onPhase?.('evaluation');
      last = await evaluatePolicy({
        env: o.evalEnv ?? o.env,
        agent: o.agent,
        encoder: o.encoder,
        reward: o.reward,
        episodes: o.evaluationEpisodes,
        maxSteps: o.maxStepsPerEpisode,
        levelId: o.levelId,
        progressOf: o.progressOf,
        signal: o.signal,
      });
      const a = tracker.assess(last, episode);
      if (a.improved) best = last;
      await o.onEvaluation?.(episode, last, a);
      if (a.shouldStop) {
        return { episodesCompleted: episode, stopReason: a.stopReason!, ready: a.ready, lastEvaluation: last, bestEvaluation: best };
      }
      o.onPhase?.('training');
    }
    // Yield so a hosting server stays responsive during long training.
    if (episode % 5 === 0) await new Promise((res) => setImmediate(res));
  }
  return { episodesCompleted: episode, stopReason: 'max_episodes', ready: false, lastEvaluation: last, bestEvaluation: best };
}
