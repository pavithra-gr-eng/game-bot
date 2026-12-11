import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdapterRegistry, mockPlatformerFactory } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';
import {
  CORRIDOR_ID, corridorFactory, PASSIVE_ID, passiveFactory, type PassiveCorridorAdapter,
} from '../fixtures/corridor-adapter';
import { LLM_OFF } from '../fixtures/helpers';

const C = CORRIDOR_ID;
const L = 'room-1';
const EXPERT = ['step', 'step', 'step', 'hop', 'step', 'step'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function harness(dataDir?: string) {
  const registry = new AdapterRegistry();
  registry.register(mockPlatformerFactory);
  registry.register(corridorFactory);
  registry.register(passiveFactory);
  return new GameAIHarness(dataDir ? { dataDir, registry, llm: LLM_OFF } : { inMemory: true, registry, llm: LLM_OFF }).init();
}

async function playEpisode(h: GameAIHarness, gameId: string, actions: string[]) {
  await h.menu(gameId, { type: 'restart' });
  for (const a of actions) await h.playInput(gameId, { actionId: a });
  await h.observer.idle();
}

describe('Human gameplay learning: persistence and replay after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gaa-persist-'));
  // Best effort: Mastra's libsql client can keep its file open on Windows until the process exits.
  afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ } });

  it('restores the exact human-learned Q-table after a restart, including experience not yet checkpointed', async () => {
    const h1 = harness(dir);
    await h1.startPlay(C);
    await playEpisode(h1, C, EXPERT); // episode end -> working checkpoint
    await h1.menu(C, { type: 'restart' });
    await h1.playInput(C, { actionId: 'step' });
    await h1.playInput(C, { actionId: 'step' }); // mid-episode: flushed on stop
    await h1.stopPlay(C);
    const before = h1.policies.getAgent(C, L)!.q.serialize();
    const humanBefore = h1.memory.experienceCounts(C).human;
    await h1.shutdown();

    // Normal restart: working checkpoint + mark.
    const h2 = harness(dir);
    expect(h2.policies.getAgent(C, L)!.q.serialize()).toEqual(before);
    expect(h2.memory.experienceCounts(C).human).toBe(humanBefore);
    await h2.shutdown();

    // Crash before the working checkpoint was written: experiences after the snapshot's mark are replayed.
    const h3 = harness(dir);
    h3.memory.deleteWorkingCheckpoint(C, L);
    expect(h3.policies.getAgent(C, L)!.q.serialize()).toEqual(before);
    await h3.shutdown();
  });
});

describe('Passive observation of games played in their own window', () => {
  let h: GameAIHarness;
  beforeAll(() => { h = harness(); });
  afterAll(() => h.shutdown());
  const adapter = () => h.games.get(PASSIVE_ID).adapter as PassiveCorridorAdapter;
  async function drain() {
    for (let i = 0; i < 400 && adapter().pendingCount > 0; i++) await sleep(5);
    await sleep(30);
  }

  it('records only focused human input, never sends input, and refuses UI-driven actions', async () => {
    const obs = await h.startPlay(PASSIVE_ID);
    expect(obs).toBeTruthy();
    expect(h.observer.session(PASSIVE_ID)?.passive).toBe(true);
    await h.menu(PASSIVE_ID, { type: 'start' });

    adapter().humanPress('step', false);
    adapter().humanPress('step', false);
    await drain();
    expect(h.observer.session(PASSIVE_ID)?.passiveSteps).toBe(0);

    for (const a of EXPERT) adapter().humanPress(a, true);
    await drain();
    expect(h.observer.session(PASSIVE_ID)?.passiveSteps).toBe(EXPERT.length);
    await expect(h.playInput(PASSIVE_ID, { actionId: 'step' })).rejects.toMatchObject({ status: 409 });
    await h.stopPlay(PASSIVE_ID);

    expect(adapter().performActionCalls).toBe(0);
    expect(adapter().sendInputCalls).toBe(0);
    const counts = h.memory.experienceCounts(PASSIVE_ID);
    expect(counts.human).toBe(EXPERT.length);
    expect(counts.ai).toBe(0);
    const sources = h.memory.db.prepare('SELECT DISTINCT source FROM player_actions WHERE game_id=?').all(PASSIVE_ID) as Array<{ source: string }>;
    expect(sources.map((s) => s.source)).toEqual(['human']);
  });
});

describe('Continuous hints never cycle back to a recently shown hint (A -> B -> A)', () => {
  let h: GameAIHarness;
  beforeAll(() => { h = harness(); });
  afterAll(() => h.shutdown());
  const G = 'mock-platformer';

  it('suppresses the return to hint A within the repeat window, per session', async () => {
    await h.startPlay(G);
    await h.menu(G, { type: 'select_level', levelId: 'level-1' });
    const a = await h.hint(G, 'continuous', undefined, 's1');
    let b = a;
    for (let i = 0; i < 25 && b.hint?.fingerprint === a.hint?.fingerprint; i++) {
      await h.playInput(G, { actionId: 'right' });
      b = await h.hint(G, 'continuous', a.hint!.fingerprint, 's1');
    }
    expect(b.hint!.fingerprint).not.toBe(a.hint!.fingerprint);
    expect(b.unchanged).toBe(false);

    await h.menu(G, { type: 'restart' });
    // Back at the start, hint A's subject is in view again: it is not shown a second time.
    const back = await h.hint(G, 'continuous', b.hint!.fingerprint, 's1');
    if (!back.unchanged) expect(back.hint!.fingerprint).not.toBe(a.hint!.fingerprint);

    // Another chat session has not seen hint A: it is shown there.
    const other = await h.hint(G, 'continuous', undefined, 's2');
    expect(other.unchanged).toBe(false);
    // Manual hints are always answered.
    const manual = await h.hint(G, 'manual', undefined, 's1');
    expect(manual.unchanged).toBeFalsy();
    await h.stopPlay(G);
  });
});
