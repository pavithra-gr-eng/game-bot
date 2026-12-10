import { describe, expect, it } from 'vitest';
import { MOCK_MANIFEST } from '@gaa/game-integration';
import {
  ActionSpace,
  DEFAULT_STOPPING_CRITERIA,
  evaluatePolicy,
  ObservationStateEncoder,
  QLearningAgent,
  RewardFunction,
  runTrainingSession,
} from '@gaa/reinforcement-learning';
import type { GameObservation } from '@gaa/shared';
import { mockEnv } from '../fixtures/helpers';

const base = (over: Partial<GameObservation> = {}): GameObservation => ({
  gameId: 'g', tick: 1, screen: 'playing', levelId: 'l',
  player: { position: { x: 5, y: 6 }, velocity: { x: 0, y: 0 }, onGround: true, facing: 'right', alive: true },
  entities: [], events: [], done: false, ...over,
});

describe('ObservationStateEncoder', () => {
  const enc = new ObservationStateEncoder();
  it('encodes threats, gaps and obstacles relative to the player with distance buckets', () => {
    const s = enc.encode(base({
      entities: [
        { id: 'e', kind: 'enemy', type: 'w', position: { x: 6, y: 6 } },
        { id: 'g', kind: 'gap', type: 'pit', position: { x: 9, y: 7 }, size: { w: 2, h: 1 } },
      ],
    }));
    expect(s.features.threatAhead).toBe('near');
    expect(s.features.gapAhead).toBe('far');
    expect(s.features.obstacleAhead).toBe('none');
    expect(s.key).toContain('threatAhead=near');
    expect(s.vector.length).toBe(Object.keys(s.features).length);
  });
  it('is deterministic and position-independent (generalises across the level)', () => {
    const a = enc.encode(base({ entities: [{ id: 'e', kind: 'enemy', type: 'w', position: { x: 6, y: 6 } }] }));
    const b = enc.encode(base({
      player: { position: { x: 20, y: 6 }, velocity: { x: 0, y: 0 }, onGround: true, facing: 'right', alive: true },
      entities: [{ id: 'e', kind: 'enemy', type: 'w', position: { x: 21, y: 6 } }],
    }));
    expect(a.key).toBe(b.key);
  });
  it('encodes non-gameplay screens separately', () => {
    expect(enc.encode(base({ screen: 'menu', player: undefined })).key).toContain('screen=menu');
  });
});

describe('RewardFunction', () => {
  it('rewards progress and events, penalises death and time', () => {
    const rf = new RewardFunction();
    const prev = base();
    const next = base({ player: { ...prev.player!, position: { x: 7, y: 6 } }, events: [{ type: 'coin_collected', tick: 2 }] });
    const r = rf.compute(prev, next);
    expect(r.parts.progress).toBe(2);
    expect(r.parts.coin).toBe(2);
    expect(r.parts.step).toBeLessThan(0);
    const dead = rf.compute(prev, base({ player: { ...prev.player!, alive: false }, events: [{ type: 'player_died', tick: 2 }] }));
    expect(dead.total).toBeLessThan(-40);
  });
  it('accepts per-game overrides', () => {
    expect(new RewardFunction({ levelComplete: 7 }).compute(base(), base({ events: [{ type: 'level_complete', tick: 1 }] })).parts.levelComplete).toBe(7);
  });
});

describe('Q-learning on the mock platformer (real learning)', () => {
  it('improves from an untrained policy to one that clears level 1 under greedy evaluation', async () => {
    const enc = new ObservationStateEncoder();
    const rf = new RewardFunction();
    const reward = (p: GameObservation | undefined, n: GameObservation) => rf.compute(p, n).total;
    const agent = new QLearningAgent(new ActionSpace(MOCK_MANIFEST.actions));
    const before = await evaluatePolicy({ env: mockEnv(), agent, encoder: enc, reward, episodes: 10, maxSteps: 160, progressOf: (o) => o.progress });
    const result = await runTrainingSession({
      env: mockEnv(), evalEnv: mockEnv(), agent, encoder: enc, reward, levelId: 'level-1', maxStepsPerEpisode: 160,
      evaluationInterval: 50, evaluationEpisodes: 10, criteria: { ...DEFAULT_STOPPING_CRITERIA, maxEpisodes: 3000, requiredPassingEvaluations: 2 },
      progressOf: (o) => o.progress,
    });
    // An untrained policy breaks ties randomly and only clears the level by luck.
    expect(before.successRate).toBeLessThan(0.5);
    expect(result.lastEvaluation!.successRate).toBeGreaterThan(before.successRate);
    expect(result.ready).toBe(true);
    expect(result.stopReason).toBe('criteria_met');
    expect(result.lastEvaluation!.successRate).toBeGreaterThanOrEqual(0.9);
    expect(agent.q.size()).toBeGreaterThan(10);
  });

  it('does not claim readiness when the episode budget runs out first', async () => {
    const enc = new ObservationStateEncoder();
    const rf = new RewardFunction();
    const agent = new QLearningAgent(new ActionSpace(MOCK_MANIFEST.actions));
    const r = await runTrainingSession({
      env: mockEnv('level-3'), agent, encoder: enc, reward: (p, n) => rf.compute(p, n).total, levelId: 'level-3',
      maxStepsPerEpisode: 160, evaluationInterval: 20, evaluationEpisodes: 5, criteria: { ...DEFAULT_STOPPING_CRITERIA, maxEpisodes: 40 },
    });
    expect(r.episodesCompleted).toBe(40);
    expect(r.ready).toBe(false);
    expect(r.stopReason).toBe('max_episodes');
  });

  it('can be aborted', async () => {
    const enc = new ObservationStateEncoder();
    const rf = new RewardFunction();
    const ctrl = new AbortController();
    const agent = new QLearningAgent(new ActionSpace(MOCK_MANIFEST.actions));
    const r = await runTrainingSession({
      env: mockEnv(), agent, encoder: enc, reward: (p, n) => rf.compute(p, n).total, maxStepsPerEpisode: 160, evaluationInterval: 1000,
      evaluationEpisodes: 1, criteria: DEFAULT_STOPPING_CRITERIA, signal: ctrl.signal,
      onEpisode: (ep) => { if (ep === 5) ctrl.abort(); },
    });
    expect(r.stopReason).toBe('aborted');
    expect(r.episodesCompleted).toBe(5);
  });
});
