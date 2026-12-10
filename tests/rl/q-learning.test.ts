import { describe, expect, it } from 'vitest';
import {
  ActionSpace,
  createCheckpoint,
  QLearningAgent,
  QTable,
  restoreAgent,
  ReadinessTracker,
  summarize,
  ExperienceBuffer,
} from '@gaa/reinforcement-learning';

const actions = () => new ActionSpace([
  { id: 'a', label: 'A', trainable: true },
  { id: 'b', label: 'B', trainable: true },
  { id: 'menu', label: 'Menu', trainable: false },
]);

describe('ActionSpace', () => {
  it('only includes trainable actions supplied by the adapter', () => {
    const s = actions();
    expect(s.ids()).toEqual(['a', 'b']);
    expect(s.has('menu')).toBe(false);
    expect(() => s.indexOf('menu')).toThrow();
  });
  it('rejects empty or duplicate action sets', () => {
    expect(() => new ActionSpace([{ id: 'x', label: 'x', trainable: false }])).toThrow();
    expect(() => new ActionSpace([{ id: 'x', label: 'x', trainable: true }, { id: 'x', label: 'x', trainable: true }])).toThrow();
  });
});

describe('QTable', () => {
  it('returns initial values for unseen states and tracks visits', () => {
    const t = new QTable(2, 0.5);
    expect(t.values('s')).toEqual([0.5, 0.5]);
    expect(t.visits('s')).toBe(0);
    t.update('s', 1, 1.5, 0.5);
    expect(t.values('s')).toEqual([0.5, 1.0]);
    expect(t.visits('s')).toBe(1);
    expect(t.visits('s', 1)).toBe(1);
    expect(t.size()).toBe(1);
  });
  it('serializes and deserializes losslessly and rejects corrupt data', () => {
    const t = new QTable(2);
    t.update('x', 0, 3, 1);
    const copy = QTable.deserialize(t.serialize());
    expect(copy.values('x')).toEqual([3, 0]);
    const bad = t.serialize();
    bad.rows.x.q = [1];
    expect(() => QTable.deserialize(bad)).toThrow(/Corrupt/);
  });
});

describe('QLearningAgent', () => {
  it('applies the Q-learning update rule Q ← Q + α(r + γ·maxQ′ − Q)', () => {
    const agent = new QLearningAgent(actions(), undefined, { learningRate: 0.5, discountFactor: 0.9 });
    agent.q.update('s2', 0, 10, 1); // Q(s2,a) = 10
    const td = agent.learn({ stateKey: 's1', actionId: 'b', reward: 1, nextStateKey: 's2', done: false });
    // target = 1 + 0.9 * 10 = 10, Q(s1,b) = 0 + 0.5 * 10 = 5
    expect(td).toBeCloseTo(10);
    expect(agent.q.values('s1')[1]).toBeCloseTo(5);
  });
  it('does not bootstrap from terminal states', () => {
    const agent = new QLearningAgent(actions(), undefined, { learningRate: 1, discountFactor: 0.9 });
    agent.q.update('end', 0, 100, 1);
    agent.learn({ stateKey: 's', actionId: 'a', reward: -5, nextStateKey: 'end', done: true });
    expect(agent.q.values('s')[0]).toBe(-5);
  });
  it('decays epsilon multiplicatively down to the minimum', () => {
    const agent = new QLearningAgent(actions(), undefined, { epsilonStart: 1, epsilonMin: 0.1, epsilonDecay: 0.5 });
    agent.decayEpsilon();
    expect(agent.epsilon).toBe(0.5);
    for (let i = 0; i < 10; i++) agent.decayEpsilon();
    expect(agent.epsilon).toBe(0.1);
  });
  it('explores with probability ε and exploits otherwise', () => {
    const agent = new QLearningAgent(actions(), undefined, { epsilonStart: 0, epsilonMin: 0 }, 1);
    agent.q.update('s', 1, 5, 1);
    for (let i = 0; i < 20; i++) expect(agent.selectAction('s').actionId).toBe('b');
    const explorer = new QLearningAgent(actions(), undefined, { epsilonStart: 1, epsilonMin: 1, epsilonDecay: 1 }, 3);
    const picks = new Set(Array.from({ length: 50 }, () => explorer.selectAction('s').actionId));
    expect(picks.size).toBe(2);
    expect(explorer.selectAction('s', false).explored).toBe(false);
  });
  it('validates hyperparameters', () => {
    expect(() => new QLearningAgent(actions(), undefined, { learningRate: 0 })).toThrow();
    expect(() => new QLearningAgent(actions(), undefined, { discountFactor: 1.5 })).toThrow();
    expect(() => new QLearningAgent(actions(), undefined, { epsilonStart: 0.1, epsilonMin: 0.5 })).toThrow();
  });
  it('reports policy confidence (visits and margin)', () => {
    const agent = new QLearningAgent(actions());
    expect(agent.confidence('s').known).toBe(false);
    agent.learn({ stateKey: 's', actionId: 'a', reward: 4, nextStateKey: 't', done: true });
    const c = agent.confidence('s');
    expect(c.known).toBe(true);
    expect(c.bestActionId).toBe('a');
    expect(c.margin).toBeGreaterThan(0);
    expect(c.visits).toBe(1);
  });
});

describe('Checkpoints', () => {
  it('round-trips an agent and validates the action space / encoder', () => {
    const agent = new QLearningAgent(actions(), undefined, { epsilonStart: 0.8 });
    agent.learn({ stateKey: 's', actionId: 'b', reward: 2, nextStateKey: 't', done: true });
    const cp = createCheckpoint(agent, { id: 'enc', version: 1 }, 42);
    const json = JSON.parse(JSON.stringify(cp));
    const restored = restoreAgent(json, { actions: actions(), encoder: { id: 'enc', version: 1 } });
    expect(restored.q.values('s')).toEqual(agent.q.values('s'));
    expect(restored.epsilon).toBeCloseTo(0.8);
    expect(() => restoreAgent(json, { actions: actions(), encoder: { id: 'enc', version: 2 } })).toThrow(/encoder/);
    const other = new ActionSpace([{ id: 'z', label: 'z', trainable: true }, { id: 'b', label: 'b', trainable: true }]);
    expect(() => restoreAgent(json, { actions: other, encoder: { id: 'enc', version: 1 } })).toThrow(/action space/);
  });
});

describe('Evaluation & readiness', () => {
  it('summarizes success rate, reward spread and consistency', () => {
    const m = summarize([10, 10, 10, 10], [5, 5, 5, 5], [1, 1, 1, 1], ['success', 'success', 'success', 'success']);
    expect(m.successRate).toBe(1);
    expect(m.rewardStdDev).toBe(0);
    expect(m.consistency).toBe(1);
    const mixed = summarize([50, -50, 50, -50], [1, 1, 1, 1], [1, 0, 1, 0], ['success', 'failure', 'success', 'failure']);
    expect(mixed.successRate).toBe(0.5);
    expect(mixed.consistency).toBeLessThan(0.5);
  });
  it('requires consecutive passing evaluations — not episode counts — to declare readiness', () => {
    const tr = new ReadinessTracker({ maxEpisodes: 10_000, targetSuccessRate: 0.9, minConsistency: 0.7, requiredPassingEvaluations: 2, patience: 0 });
    const good = summarize([10, 10], [1, 1], [1, 1], ['success', 'success']);
    const bad = summarize([-10, 10], [1, 1], [0, 1], ['failure', 'success']);
    expect(tr.assess(good, 100).ready).toBe(false);
    expect(tr.assess(bad, 5000).ready).toBe(false); // many episodes, still not ready
    expect(tr.assess(good, 5050).ready).toBe(false);
    const a = tr.assess(good, 5100);
    expect(a.ready).toBe(true);
    expect(a.stopReason).toBe('criteria_met');
  });
  it('stops at max episodes without claiming readiness, and supports patience', () => {
    const tr = new ReadinessTracker({ maxEpisodes: 100, targetSuccessRate: 1, minConsistency: 0, requiredPassingEvaluations: 1, patience: 0 });
    const bad = summarize([0], [1], [0], ['failure']);
    const a = tr.assess(bad, 100);
    expect(a).toMatchObject({ ready: false, shouldStop: true, stopReason: 'max_episodes' });
    const p = new ReadinessTracker({ maxEpisodes: 1e6, targetSuccessRate: 1, minConsistency: 0, requiredPassingEvaluations: 1, patience: 2 });
    p.assess(bad, 1);
    p.assess(bad, 2);
    expect(p.assess(bad, 3).stopReason).toBe('no_improvement');
  });
});

describe('ExperienceBuffer', () => {
  it('is bounded and tracks provenance', () => {
    const b = new ExperienceBuffer(3);
    for (let i = 0; i < 5; i++) b.add({ stateKey: `${i}`, actionId: 'a', reward: 0, nextStateKey: 'x', done: false, source: i % 2 ? 'human' : 'ai' });
    expect(b.size).toBe(3);
    expect(b.countBySource()).toEqual({ human: 1, ai: 2 });
  });
});
