import type { RLEnvironment, StateEncoder, Transition } from '../core/types';
import type { QLearningAgent } from '../q-learning/q-learning-agent';

export interface EpisodeOptions<TObs> {
  env: RLEnvironment<TObs>;
  agent: QLearningAgent;
  encoder: StateEncoder<TObs>;
  reward: (prev: TObs | undefined, next: TObs) => number;
  maxSteps: number;
  /** ε-greedy exploration (training) vs greedy (evaluation). */
  explore: boolean;
  /** Apply Q-learning updates during the episode. */
  learn: boolean;
  seed?: number;
  levelId?: string;
  /** Optional progress extractor in [0,1] for reporting. */
  progressOf?: (obs: TObs) => number | undefined;
  onTransition?: (t: Transition) => void;
  signal?: AbortSignal;
}

export interface EpisodeResult {
  totalReward: number;
  steps: number;
  outcome: 'success' | 'failure' | 'timeout';
  progress: number;
  explorations: number;
}

/** Runs one episode of agent–environment interaction, learning online when requested. */
export async function runEpisode<TObs>(o: EpisodeOptions<TObs>): Promise<EpisodeResult> {
  let obs: TObs = await o.env.reset({ seed: o.seed, levelId: o.levelId });
  let state = o.encoder.encode(obs);
  let total = 0;
  let explorations = 0;
  let outcome: EpisodeResult['outcome'] = 'timeout';
  let progress = o.progressOf?.(obs) ?? 0;
  let steps = 0;

  for (; steps < o.maxSteps; steps++) {
    if (o.signal?.aborted) break;
    const decision = o.agent.selectAction(state, o.explore);
    if (decision.explored) explorations++;
    const result = await o.env.step(decision.actionId);
    const r = o.reward(obs, result.observation);
    const next = o.encoder.encode(result.observation);
    const t: Transition = {
      stateKey: state.key,
      actionId: decision.actionId,
      reward: r,
      nextStateKey: next.key,
      done: result.done,
      source: 'ai',
    };
    if (o.learn) o.agent.learn(t);
    o.onTransition?.(t);
    total += r;
    obs = result.observation;
    state = next;
    progress = Math.max(progress, o.progressOf?.(obs) ?? 0);
    if (result.done) {
      outcome = result.outcome === 'success' ? 'success' : 'failure';
      steps++;
      break;
    }
  }
  return { totalReward: total, steps, outcome, progress, explorations };
}
