/**
 * Core RL contracts. These are intentionally independent of any game integration:
 * an environment is anything that can be reset and stepped with an action id.
 */

/** A state as seen by a value function: a discrete key (Q-table) and a numeric vector (DQN-ready). */
export interface EncodedState {
  key: string;
  features: Record<string, string | number | boolean>;
  vector: number[];
}

export interface StateEncoder<TObs> {
  readonly id: string;
  readonly version: number;
  encode(observation: TObs): EncodedState;
}

export interface StepOutcome<TObs> {
  observation: TObs;
  done: boolean;
  /** 'success' when the episode objective was reached, 'failure' on death/failure. */
  outcome?: 'success' | 'failure';
}

/** Anything RL can interact with. Implemented by the Harness as a bridge over a game adapter. */
export interface RLEnvironment<TObs> {
  reset(options?: { seed?: number; levelId?: string }): Promise<TObs>;
  step(actionId: string): Promise<StepOutcome<TObs>>;
}

export type TransitionSource = 'human' | 'ai';

export interface Transition {
  stateKey: string;
  actionId: string;
  reward: number;
  nextStateKey: string;
  done: boolean;
  source: TransitionSource;
}

/**
 * Action-value function seam. QTable implements it today; a Deep Q-Network can implement
 * the same contract later by using EncodedState.vector instead of the discrete key.
 */
export interface ActionValueFunction {
  readonly kind: string;
  readonly actionCount: number;
  values(state: EncodedState | string): number[];
  /** Move Q(s,a) towards target with learning rate alpha. Returns the TD error before the update. */
  update(state: EncodedState | string, actionIndex: number, target: number, alpha: number): number;
  visits(state: EncodedState | string, actionIndex?: number): number;
  size(): number;
  serialize(): unknown;
}

/** Deterministic PRNG (mulberry32) so training and tests are reproducible. */
export type Rng = () => number;

export function createRng(seed = 1): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function stateKeyOf(state: EncodedState | string): string {
  return typeof state === 'string' ? state : state.key;
}
