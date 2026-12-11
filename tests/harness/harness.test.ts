import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GameAIHarness } from '@gaa/harness';
import { CORRIDOR_ID } from '../fixtures/corridor-adapter';
import { makeHarness } from '../fixtures/helpers';

const G = 'mock-platformer';

describe('GameAIHarness: observation-only assistant', () => {
  let h: GameAIHarness;
  beforeAll(() => { h = makeHarness({ withCorridor: true }); });
  afterAll(() => h.shutdown());

  it('registers games from the adapter registry and seeds knowledge from manifests', () => {
    expect(h.listGames().map((g) => g.gameId)).toEqual([G, CORRIDOR_ID]);
    expect(h.knowledge(G).length).toBeGreaterThan(5);
    expect(h.knowledge(CORRIDOR_ID).some((k) => /spike trap/i.test(k.title + k.content))).toBe(true);
    expect(h.knowledge(G).some((k) => /spike trap/i.test(k.title))).toBe(false);
  });

  it('starts with nothing learned: no fabricated progress', () => {
    const rl = h.rlStatus(G);
    expect(rl.state).toBe('idle');
    expect(rl.hazardsObserved).toBe(0);
    expect(rl.learned === null || rl.learned.humanTransitions === 0).toBe(true);
    expect(h.memory.experienceCounts(G)).toEqual({ human: 0, ai: 0 });
  });

  it('answers static questions from memory', async () => {
    const r = await h.chat(G, 'How do I start the game?');
    expect(r.source).toBe('memory');
    expect(r.uncertain).toBe(false);
    expect(r.plan?.agents.length).toBeGreaterThan(0);
  });

  it('states uncertainty when neither RL, memory nor an LLM can answer', async () => {
    const r = await h.chat(G, 'zzqx florbo wibble');
    expect(r.source).toBe('uncertain');
    expect(r.uncertain).toBe(true);
    expect(r.decisions.find((d) => d.source === 'llm')?.used).toBe(false);
  });

  it('does not answer from the RL policy before anything was learned', async () => {
    await h.startPlay(G);
    await h.menu(G, { type: 'start' });
    for (let i = 0; i < 6; i++) await h.playInput(G, { actionId: 'right' });
    const r = await h.chat(G, 'What should I do next?');
    expect(r.source).not.toBe('rl_policy');
    expect(r.decisions.find((d) => d.source === 'rl_policy')?.used).toBe(false);
  });

  it('never repeats a continuous hint subject while nothing changes, then stays silent; manual hints always answer', async () => {
    const seen = new Set<string>();
    let prev: string | undefined;
    let r = await h.hint(G, 'continuous');
    for (let i = 0; i < 20 && !r.unchanged; i++) {
      expect(seen.has(r.hint!.fingerprint)).toBe(false);
      seen.add(r.hint!.fingerprint);
      prev = r.hint!.fingerprint;
      r = await h.hint(G, 'continuous', prev);
    }
    expect(seen.size).toBeGreaterThan(0);
    expect(r.unchanged).toBe(true);
    const manual = await h.hint(G, 'manual');
    expect(manual.unchanged).toBeFalsy();
    expect(manual.hint?.text).toBeTruthy();
  });

  it('records human gameplay as human and only human, and reports it in the RL status', async () => {
    await h.playInput(G, { keys: ['ArrowRight', 'ArrowUp'] });
    await h.observer.idle();
    expect(h.rlStatus(G).state).not.toBe('idle');
    await h.stopPlay(G);
    await h.observer.idle();
    const counts = h.memory.experienceCounts(G);
    expect(counts.human).toBeGreaterThan(0);
    expect(counts.ai).toBe(0);
    const sources = h.memory.db.prepare('SELECT DISTINCT source FROM player_actions WHERE game_id=?').all(G) as Array<{ source: string }>;
    expect(sources.map((s) => s.source)).toEqual(['human']);
    expect(h.humanLearning(G).levels.some((l) => l.humanTransitions > 0)).toBe(true);
  });

  it('rejects bad input clearly', async () => {
    await expect(h.playInput(G, { actionId: 'teleport' })).rejects.toMatchObject({ status: 400 });
    expect(() => h.getManifest('no-such-game')).toThrow(/not found/i);
  });

  it('reports real agent activity for the requests it ran', () => {
    const a = h.agents() as { agents: Array<{ key: string }>; requests: unknown[] };
    expect(a.agents.map((x) => x.key)).toContain('hintAgent');
    expect(a.requests.length).toBeGreaterThan(0);
  });
});
