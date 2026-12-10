import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GameAIHarness } from '@gaa/harness';
import { CORRIDOR_ID } from '../fixtures/corridor-adapter';
import { FAST_TRAINING, makeHarness } from '../fixtures/helpers';

const G = 'mock-platformer';

describe('GameAIHarness — untrained behaviour', () => {
  let h: GameAIHarness;
  beforeAll(() => { h = makeHarness({ withCorridor: true }); });
  afterAll(() => h.shutdown());

  it('registers games from the adapter registry and seeds knowledge from manifests', () => {
    expect(h.listGames().map((g) => g.gameId)).toEqual([G, CORRIDOR_ID]);
    expect(h.knowledge(G).length).toBeGreaterThan(5);
    expect(h.knowledge(CORRIDOR_ID).some((k) => /spike trap/i.test(k.title + k.content))).toBe(true);
    expect(h.knowledge(G).some((k) => /spike trap/i.test(k.title))).toBe(false);
  });

  it('starts every level as not trained — no fabricated progress', () => {
    const levels = h.trainingOverview(G).levels;
    expect(levels.every((l) => l.status === 'not_trained' && l.states === 0 && l.aiTransitions === 0)).toBe(true);
    expect(h.listCheckpoints(G)).toHaveLength(0);
    expect(h.listEvaluations(G)).toHaveLength(0);
  });

  it('answers static questions from memory', async () => {
    const r = await h.chat(G, 'How do I start the game?');
    expect(r.source).toBe('memory');
    expect(r.uncertain).toBe(false);
  });

  it('states uncertainty when neither RL, memory nor an LLM can answer', async () => {
    const r = await h.chat(G, 'zzqx florbo wibble');
    expect(r.source).toBe('uncertain');
    expect(r.uncertain).toBe(true);
    expect(r.decisions.find((d) => d.source === 'llm')?.used).toBe(false);
  });

  it('does not answer from the RL policy before it is trained', async () => {
    await h.startPlay(G);
    await h.menu(G, { type: 'start' });
    for (let i = 0; i < 6; i++) await h.playInput(G, { actionId: 'right' });
    const r = await h.chat(G, 'What should I do next?');
    expect(r.source).not.toBe('rl_policy');
    expect(r.decisions.find((d) => d.source === 'rl_policy')?.used).toBe(false);
  });

  it('records human gameplay as human and only human', async () => {
    await h.playInput(G, { keys: ['ArrowRight', 'ArrowUp'] });
    await h.observer.idle();
    await h.stopPlay(G);
    await h.observer.idle();
    const hist = h.gameplayHistory(G);
    expect(hist.sessions.length).toBeGreaterThan(0);
    const counts = h.memory.experienceCounts(G);
    expect(counts.human).toBeGreaterThan(0);
    expect(counts.ai).toBe(0);
    const sources = h.memory.db.prepare('SELECT DISTINCT source FROM player_actions WHERE game_id=?').all(G) as Array<{ source: string }>;
    expect(sources.map((s) => s.source)).toEqual(['human']);
  });

  it('keeps observation and training modes mutually exclusive', async () => {
    await h.startPlay(G);
    await expect(h.startTraining(G, { levelId: 'level-1' })).rejects.toMatchObject({ status: 409 });
    await h.stopPlay(G);
  });

  it('rejects bad input clearly', async () => {
    await expect(h.playInput(G, { actionId: 'teleport' })).rejects.toMatchObject({ status: 400 });
    expect(() => h.getManifest('no-such-game')).toThrow(/not found/i);
    await expect(h.startTraining(G, { levelId: 'level-99' })).rejects.toMatchObject({ status: 400 });
  });

  it('produces a full-game guide organised by level', async () => {
    const full = await h.fullHints(G);
    expect(full.isMock).toBe(true);
    expect(full.levels.map((l) => l.levelId)).toEqual(['level-1', 'level-2', 'level-3']);
    expect(full.controls.length).toBeGreaterThan(0);
  });
});

describe('GameAIHarness — training, readiness and RL answers', () => {
  let h: GameAIHarness;
  beforeAll(() => { h = makeHarness({ withCorridor: true }); });
  afterAll(() => h.shutdown());

  it('trains level 1 until evaluation says it is ready, recording AI data as AI', async () => {
    await h.startTraining(G, { levelId: 'level-1', config: FAST_TRAINING });
    expect(h.trainingOverview(G).mode).toBe('training');
    // Human play is refused while the AI is training.
    await expect(h.startPlay(G)).rejects.toMatchObject({ status: 409 });
    await h.training.waitFor(G);

    const l1 = h.trainingOverview(G).levels.find((l) => l.levelId === 'level-1')!;
    expect(l1.status).toBe('trained_checkpoint_available');
    expect(l1.bestCheckpointId).toBeTruthy();
    const run = h.listRuns(G, 'level-1')[0];
    expect(run.readyForUse).toBe(true);
    expect(run.aiTransitions).toBeGreaterThan(0);
    const evals = h.listEvaluations(G, 'level-1');
    expect(evals.some((e) => e.passed)).toBe(true);
    expect(h.memory.experienceCounts(G).human).toBe(0);
    expect(h.memory.experienceCounts(G).ai).toBeGreaterThan(0);
    // Other levels and other games are untouched.
    expect(h.trainingOverview(G).levels.find((l) => l.levelId === 'level-2')!.status).toBe('not_trained');
    expect(h.memory.memoryCounts(CORRIDOR_ID).checkpoints).toBe(0);
  });

  it('answers situational questions from the trained RL policy', async () => {
    await h.startPlay(G);
    await h.menu(G, { type: 'select_level', levelId: 'level-1' });
    for (let i = 0; i < 8; i++) await h.playInput(G, { actionId: 'right' });
    const r = await h.chat(G, 'What should I do next?');
    expect(r.source).toBe('rl_policy');
    expect(r.recommendedAction?.actionId).toBeTruthy();
    expect(r.confidence).toBeGreaterThan(0);
  });

  it('deduplicates continuous hints when the situation has not changed', async () => {
    const a = await h.hint(G, 'continuous');
    const b = await h.hint(G, 'continuous', a.hint!.fingerprint);
    expect(b.unchanged).toBe(true);
    const manual = await h.hint(G, 'manual');
    expect(manual.unchanged).toBeFalsy();
    await h.stopPlay(G);
    await h.observer.idle();
  });

  it('resumes from the best checkpoint as "continuing learning" and can be stopped', async () => {
    const best = h.trainingOverview(G).levels.find((l) => l.levelId === 'level-1')!.bestCheckpointId;
    const started = await h.startTraining(G, { levelId: 'level-1', config: { ...FAST_TRAINING, maxEpisodes: 100_000 } });
    expect(JSON.stringify(started)).toContain(best!);
    expect(h.trainingOverview(G).levels.find((l) => l.levelId === 'level-1')!.status).toBe('continuing_learning');
    await h.stopTraining(G);
    await h.training.waitFor(G);
    const run = h.listRuns(G, 'level-1')[0];
    expect(run.resumedFromCheckpointId).toBe(best);
    expect(run.status).toBe('stopped');
    expect(h.trainingOverview(G).mode).toBe('idle');
    expect(h.trainingOverview(G).levels.find((l) => l.levelId === 'level-1')!.status).toBe('trained_checkpoint_available');
  });

  it('trains a structurally different game through the same harness', async () => {
    await h.startTraining(CORRIDOR_ID, { levelId: 'room-1', config: { ...FAST_TRAINING, evaluationInterval: 20 } });
    await h.training.waitFor(CORRIDOR_ID);
    const room = h.trainingOverview(CORRIDOR_ID).levels[0];
    expect(room.status).toBe('trained_checkpoint_available');
    expect(h.listCheckpoints(CORRIDOR_ID).every((c) => c.gameId === CORRIDOR_ID)).toBe(true);
  });
});
