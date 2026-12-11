import { ActionSpace } from '../actions/action-space';
import { createRng, type ActionValueFunction, type EncodedState, type Rng, type Transition } from '../core/types';
import { QTable } from '../q-table/q-table';
import { generalStateKey } from '../state/observation-encoder';

export interface QLearningHyperparameters {
  /** α – learning rate. */
  learningRate: number;
  /** γ – discount factor. */
  discountFactor: number;
  /** Exploration schedule (ε-greedy). */
  epsilonStart: number;
  epsilonMin: number;
  /** Multiplicative decay applied once per episode. */
  epsilonDecay: number;
}

export const DEFAULT_HYPERPARAMETERS: QLearningHyperparameters = {
  learningRate: 0.2,
  discountFactor: 0.95,
  epsilonStart: 1,
  epsilonMin: 0.05,
  epsilonDecay: 0.99,
};

export interface PolicyDecision {
  actionIndex: number;
  actionId: string;
  explored: boolean;
  qValues: number[];
}

export interface PolicyConfidence {
  known: boolean;
  bestActionId: string | null;
  bestValue: number;
  /** Difference between best and second-best Q-value. */
  margin: number;
  /** Total visits of this state. */
  visits: number;
  /** Visits of the best action. */
  bestVisits: number;
}

/**
 * Off-policy tabular Q-learning:
 *   Q(s,a) ← Q(s,a) + α [ r + γ·max_a' Q(s',a') − Q(s,a) ]
 * Because it is off-policy, it can learn both from its own ε-greedy exploration and
 * from transitions observed while a human plays.
 */
export class QLearningAgent {
  epsilon: number;
  readonly hp: QLearningHyperparameters;
  private rng: Rng;
  updates = 0;

  constructor(
    readonly actions: ActionSpace,
    readonly q: ActionValueFunction = new QTable(actions.size),
    hp: Partial<QLearningHyperparameters> = {},
    seed = 42,
  ) {
    this.hp = { ...DEFAULT_HYPERPARAMETERS, ...hp };
    validateHyperparameters(this.hp);
    if (q.actionCount !== actions.size) throw new Error('Value function / action space size mismatch');
    this.epsilon = this.hp.epsilonStart;
    this.rng = createRng(seed);
  }

  reseed(seed: number): void {
    this.rng = createRng(seed);
  }

  /** ε-greedy selection. With explore=false the greedy (evaluation) policy is used. */
  /**
   * The key the policy answers for: the state itself when it was learned at this place, otherwise its general
   * situation (same surroundings anywhere in the level).
   */
  resolve(state: EncodedState | string): string {
    const key = typeof state === 'string' ? state : state.key;
    if (this.q.visits(key) > 0) return key;
    const general = generalStateKey(key);
    return general !== key && this.q.visits(general) > 0 ? general : key;
  }

  selectAction(state: EncodedState | string, explore = true): PolicyDecision {
    const qValues = this.q.values(this.resolve(state));
    if (explore && this.rng() < this.epsilon) {
      const idx = Math.floor(this.rng() * this.actions.size);
      return { actionIndex: idx, actionId: this.actions.idAt(idx), explored: true, qValues };
    }
    const idx = argmaxRandomTie(qValues, this.rng);
    return { actionIndex: idx, actionId: this.actions.idAt(idx), explored: false, qValues };
  }

  /** Apply one Q-learning update. Returns the TD error. */
  learn(t: Pick<Transition, 'stateKey' | 'actionId' | 'reward' | 'nextStateKey' | 'done'>): number {
    const a = this.actions.indexOf(t.actionId);
    const future = t.done ? 0 : Math.max(...this.q.values(this.resolve(t.nextStateKey)));
    const target = t.reward + this.hp.discountFactor * future;
    this.updates++;
    // Every transition also teaches the general situation (without position), the fallback for unseen places.
    const general = generalStateKey(t.stateKey);
    if (general !== t.stateKey) {
      const gNext = generalStateKey(t.nextStateKey);
      const gFuture = t.done ? 0 : Math.max(...this.q.values(this.q.visits(gNext) > 0 ? gNext : this.resolve(t.nextStateKey)));
      this.q.update(general, a, t.reward + this.hp.discountFactor * gFuture, this.hp.learningRate);
    }
    return this.q.update(t.stateKey, a, target, this.hp.learningRate);
  }

  decayEpsilon(): number {
    this.epsilon = Math.max(this.hp.epsilonMin, this.epsilon * this.hp.epsilonDecay);
    return this.epsilon;
  }

  confidence(input: EncodedState | string): PolicyConfidence {
    const state = this.resolve(input);
    const visits = this.q.visits(state);
    if (visits === 0) {
      return { known: false, bestActionId: null, bestValue: 0, margin: 0, visits: 0, bestVisits: 0 };
    }
    const v = this.q.values(state);
    const order = v.map((x, i) => [x, i] as const).sort((a, b) => b[0] - a[0]);
    const best = order[0];
    const second = order[1] ?? order[0];
    return {
      known: true,
      bestActionId: this.actions.idAt(best[1]),
      bestValue: best[0],
      margin: best[0] - second[0],
      visits,
      bestVisits: this.q.visits(state, best[1]),
    };
  }
}

function argmaxRandomTie(values: number[], rng: Rng): number {
  let best = -Infinity;
  const idx: number[] = [];
  values.forEach((v, i) => {
    if (v > best + 1e-12) {
      best = v;
      idx.length = 0;
      idx.push(i);
    } else if (Math.abs(v - best) <= 1e-12) idx.push(i);
  });
  return idx.length === 1 ? idx[0] : idx[Math.floor(rng() * idx.length)];
}

export function validateHyperparameters(hp: QLearningHyperparameters): void {
  const inRange = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;
  if (!inRange(hp.learningRate, 1e-6, 1)) throw new Error('learningRate must be in (0, 1]');
  if (!inRange(hp.discountFactor, 0, 1)) throw new Error('discountFactor must be in [0, 1]');
  if (!inRange(hp.epsilonStart, 0, 1) || !inRange(hp.epsilonMin, 0, 1)) throw new Error('epsilon must be in [0, 1]');
  if (hp.epsilonMin > hp.epsilonStart) throw new Error('epsilonMin must be <= epsilonStart');
  if (!inRange(hp.epsilonDecay, 0, 1)) throw new Error('epsilonDecay must be in (0, 1]');
}
