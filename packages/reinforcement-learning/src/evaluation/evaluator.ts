import type { RLEnvironment, StateEncoder } from '../core/types';
import type { QLearningAgent } from '../q-learning/q-learning-agent';
import { runEpisode } from '../training/episode-runner';

export interface EvaluationMetrics {
  episodes: number;
  successRate: number;
  meanReward: number;
  rewardStdDev: number;
  meanSteps: number;
  meanProgress: number;
  /**
   * Consistency in [0,1]: how reliably the greedy policy produces the same outcome across
   * different episode seeds. Combines outcome agreement with reward dispersion.
   */
  consistency: number;
  outcomes: Array<'success' | 'failure' | 'timeout'>;
}

export interface EvaluateOptions<TObs> {
  env: RLEnvironment<TObs>;
  agent: QLearningAgent;
  encoder: StateEncoder<TObs>;
  reward: (prev: TObs | undefined, next: TObs) => number;
  episodes: number;
  maxSteps: number;
  /** Seeds are disjoint from training seeds so evaluation measures generalisation. */
  seedBase?: number;
  levelId?: string;
  progressOf?: (obs: TObs) => number | undefined;
  signal?: AbortSignal;
}

/** Greedy policy evaluation (no exploration, no learning). */
export async function evaluatePolicy<TObs>(o: EvaluateOptions<TObs>): Promise<EvaluationMetrics> {
  const rewards: number[] = [];
  const steps: number[] = [];
  const progress: number[] = [];
  const outcomes: EvaluationMetrics['outcomes'] = [];
  const seedBase = o.seedBase ?? 1_000_000;
  for (let i = 0; i < o.episodes; i++) {
    if (o.signal?.aborted) break;
    const r = await runEpisode({
      env: o.env,
      agent: o.agent,
      encoder: o.encoder,
      reward: o.reward,
      maxSteps: o.maxSteps,
      explore: false,
      learn: false,
      seed: seedBase + i,
      levelId: o.levelId,
      progressOf: o.progressOf,
      signal: o.signal,
    });
    rewards.push(r.totalReward);
    steps.push(r.steps);
    progress.push(r.progress);
    outcomes.push(r.outcome);
  }
  return summarize(rewards, steps, progress, outcomes);
}

export function summarize(
  rewards: number[],
  steps: number[],
  progress: number[],
  outcomes: EvaluationMetrics['outcomes'],
): EvaluationMetrics {
  const n = rewards.length;
  if (n === 0) {
    return { episodes: 0, successRate: 0, meanReward: 0, rewardStdDev: 0, meanSteps: 0, meanProgress: 0, consistency: 0, outcomes };
  }
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanReward = mean(rewards);
  const std = Math.sqrt(mean(rewards.map((r) => (r - meanReward) ** 2)));
  const successes = outcomes.filter((x) => x === 'success').length;
  const successRate = successes / n;
  // Outcome agreement: share of episodes with the majority outcome.
  const counts = new Map<string, number>();
  outcomes.forEach((x) => counts.set(x, (counts.get(x) ?? 0) + 1));
  const agreement = Math.max(...counts.values()) / n;
  // Reward dispersion relative to magnitude (coefficient of variation), mapped to [0,1].
  const cv = std / (Math.abs(meanReward) + 1);
  const dispersion = 1 / (1 + cv);
  const consistency = Number((agreement * dispersion).toFixed(4));
  return {
    episodes: n,
    successRate,
    meanReward,
    rewardStdDev: std,
    meanSteps: mean(steps),
    meanProgress: mean(progress),
    consistency,
    outcomes,
  };
}
