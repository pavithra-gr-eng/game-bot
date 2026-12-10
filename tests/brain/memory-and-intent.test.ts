import { describe, expect, it } from 'vitest';
import { classifyIntent, GameMemoryStore, sourcePlanFor } from '@gaa/ai-brain';
import { MOCK_MANIFEST } from '@gaa/game-integration';
import { CORRIDOR_MANIFEST } from '../fixtures/corridor-adapter';

function store() {
  const m = new GameMemoryStore(':memory:');
  m.registerGame(MOCK_MANIFEST, 'mock');
  m.registerGame(CORRIDOR_MANIFEST, 'corridor');
  return m;
}

describe('GameMemoryStore (persistent memory)', () => {
  it('isolates knowledge per game', () => {
    const m = store();
    m.upsertKnowledge('mock-platformer', { category: 'object', key: 'pit', title: 'Pit', content: 'Jump over pits', source: 'adapter', confidence: 1 });
    m.upsertKnowledge('corridor-puzzle', { category: 'object', key: 'trap', title: 'Trap', content: 'Hop over traps', source: 'adapter', confidence: 1 });
    expect(m.listKnowledge('mock-platformer').map((k) => k.key)).toEqual(['pit']);
    expect(m.searchKnowledge('corridor-puzzle', 'how do I get over the pit').every((k) => k.gameId === 'corridor-puzzle')).toBe(true);
    expect(m.searchKnowledge('corridor-puzzle', 'how do I get over the pit').map((k) => k.key)).not.toContain('pit');
    expect(m.searchKnowledge('mock-platformer', 'how do I get over the pit')[0].key).toBe('pit');
  });

  it('upserts knowledge by (game, category, key) instead of duplicating', () => {
    const m = store();
    m.upsertKnowledge('mock-platformer', { category: 'control', key: 'jump', title: 'Jump', content: 'v1', source: 'adapter', confidence: 1 });
    m.upsertKnowledge('mock-platformer', { category: 'control', key: 'jump', title: 'Jump', content: 'v2', source: 'adapter', confidence: 1 });
    const all = m.listKnowledge('mock-platformer', { category: 'control' });
    expect(all).toHaveLength(1);
    expect(all[0].content).toBe('v2');
  });

  it('keeps human and AI experience separate and computes outcome stats', () => {
    const m = store();
    const e = (source: 'human' | 'ai', outcome?: string) => ({ gameId: 'mock-platformer', levelId: 'level-1', stateKey: 's', actionId: 'right', reward: -50, nextStateKey: 't', done: true, outcome, source });
    m.recordExperiences([e('human', 'death'), e('ai', 'death'), e('ai', 'complete')] as any);
    expect(m.experienceCounts('mock-platformer')).toEqual({ human: 1, ai: 2 });
    expect(m.experienceCounts('corridor-puzzle')).toEqual({ human: 0, ai: 0 });
    expect(m.listExperiences('mock-platformer', 'level-1', { source: 'human' })).toHaveLength(1);
    expect(m.experienceOutcomeStats('mock-platformer', 'level-1', 's', 'right')).toMatchObject({ samples: 3, deaths: 2, completions: 1 });
  });

  it('tracks one best checkpoint per level', () => {
    const m = store();
    const cp = (episode: number) => m.saveCheckpoint({ gameId: 'mock-platformer', levelId: 'level-1', episode, states: 10, successRate: 0.5, meanReward: 1, consistency: 0.5, trained: false, source: 'ai_training', payload: { episode } });
    const a = cp(50);
    const b = cp(100);
    m.markBestCheckpoint('mock-platformer', 'level-1', a.id);
    expect(m.bestCheckpoint('mock-platformer', 'level-1')!.id).toBe(a.id);
    m.markBestCheckpoint('mock-platformer', 'level-1', b.id);
    expect(m.bestCheckpoint('mock-platformer', 'level-1')!.id).toBe(b.id);
    expect(m.listCheckpoints('mock-platformer').filter((c) => c.isBest)).toHaveLength(1);
    expect(m.getCheckpointPayload<{ episode: number }>(b.id)).toEqual({ episode: 100 });
    expect(m.bestCheckpoint('corridor-puzzle', 'level-1')).toBeUndefined();
  });

  it('marks runs left "running" by a crash as stopped on recovery', () => {
    const m = store();
    const r = m.createTrainingRun({ gameId: 'mock-platformer', levelId: 'level-1', config: {} as any, startEpisode: 0 });
    m.updateTrainingRun(r.id, { status: 'running' });
    expect(m.recoverInterruptedRuns()).toBe(1);
    expect(m.getTrainingRun(r.id)!.status).not.toBe('running');
  });
});

describe('Intent classification (Super Agent routing)', () => {
  it.each([
    ['How do I start the game?', 'how_to_start'],
    ['Which key should I press to jump?', 'controls'],
    ['How do I defeat this enemy?', 'enemy'],
    ['How do I cross this gap?', 'obstacle'],
    ['What should I do next?', 'next_step'],
    ['Is the AI trained for this level?', 'training_status'],
    ['I keep dying here', 'stuck'],
    ['What is the objective of this level?', 'level_info'],
    ['hello there', 'general'],
  ])('%s → %s', (q, intent) => {
    expect(classifyIntent(q)).toBe(intent);
  });

  it('consults the RL policy first for situational questions, never for static facts', () => {
    expect(sourcePlanFor('next_step')[0]).toBe('rl_policy');
    expect(sourcePlanFor('how_to_start')).not.toContain('rl_policy');
    for (const i of ['next_step', 'how_to_start', 'enemy'] as const) expect(sourcePlanFor(i).at(-1)).toBe('llm');
  });
});
