import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdapterRegistry, mockPlatformerFactory } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';
import { createApp } from '../../apps/server/src/app';
import {
  CORRIDOR_ID, corridorFactory, LIVE_ONLY_ID, liveOnlyFactory, PASSIVE_ID, passiveFactory,
  type LiveOnlyCorridorAdapter, type PassiveCorridorAdapter,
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
  registry.register(liveOnlyFactory);
  registry.register(passiveFactory);
  return new GameAIHarness(dataDir ? { dataDir, registry, llm: LLM_OFF } : { inMemory: true, registry, llm: LLM_OFF }).init();
}

async function playEpisode(h: GameAIHarness, gameId: string, actions: string[]) {
  await h.menu(gameId, { type: 'restart' });
  for (const a of actions) await h.playInput(gameId, { actionId: a });
  await h.observer.idle();
}

describe('Human gameplay learning: readiness, checkpoint growth', () => {
  let h: GameAIHarness;
  beforeAll(() => { h = harness(); });
  afterAll(() => h.shutdown());

  it('reaches "trained" from expert human play alone, via the same readiness criteria as AI training', async () => {
    await h.startPlay(C);
    const crit = h.training.defaultConfig(C).requiredPassingEvaluations;
    for (let i = 0; i < crit; i++) {
      await playEpisode(h, C, EXPERT);
      const r = h.observer.lastLearning as any;
      expect(r.evaluation).toBeDefined();
      expect(r.evaluation.passed).toBe(true);
      expect(r.evaluation.consecutivePasses).toBe(i + 1);
      expect(r.evaluation.ready).toBe(i + 1 >= crit);
    }
    await h.stopPlay(C);
    const lvl = h.trainingOverview(C).levels[0];
    expect(lvl.status).toBe('trained_checkpoint_available');
    expect(lvl.reason).toMatch(/human gameplay/i);
    const trained = h.listCheckpoints(C).filter((c) => c.trained);
    expect(trained).toHaveLength(1);
    expect(trained[0].source).toBe('human_gameplay');
    // Human evaluations are real evaluation records under the level's human-evaluation run.
    expect(h.memory.listEvaluations(C, { runId: `human:${L}`, limit: 50 })).toHaveLength(crit);
    expect(h.memory.experienceCounts(C).ai).toBe(0);
  });

  it('keeps checkpoint growth bounded: one rolling working checkpoint, snapshots only on improvement', async () => {
    await h.startPlay(C);
    for (let i = 0; i < 15; i++) await playEpisode(h, C, i % 3 === 0 ? ['step', 'hop'] /* dies on the trap */ : EXPERT);
    await h.stopPlay(C);
    const all = h.memory.listCheckpoints(C, L, 500, true);
    expect(all.filter((c) => c.kind === 'working').length).toBeLessThanOrEqual(1);
    expect(all.length).toBeLessThanOrEqual(4);
    // Bad episodes did not revoke the trained status.
    expect(h.trainingOverview(C).levels[0].status).toBe('trained_checkpoint_available');
  });
});

describe('Human gameplay learning: persistence and replay after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gaa-persist-'));
  // Best effort: Mastra's libsql client can keep its file open on Windows until the process exits.
  afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ } });

  it('restores the exact human-learned Q-table after a restart, including experience not yet checkpointed', async () => {
    const h1 = harness(dir);
    await h1.startPlay(C);
    await playEpisode(h1, C, EXPERT); // episode end -> evaluated snapshot / working checkpoint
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

describe('Isolation and explicit permission for live-game control', () => {
  let h: GameAIHarness;
  let app: ReturnType<typeof createApp>;
  beforeAll(() => { h = harness(); app = createApp(h); });
  afterAll(() => h.shutdown());
  const live = () => h.games.get(LIVE_ONLY_ID).adapter as LiveOnlyCorridorAdapter;

  it('refuses to train a game that has no isolated instance', async () => {
    await expect(h.startTraining(LIVE_ONLY_ID, { levelId: L })).rejects.toMatchObject({ status: 409 });
    await expect(h.startTraining(LIVE_ONLY_ID, { levelId: L, allowLiveControl: true })).rejects.toMatchObject({ status: 409 });
    expect(live().aiActions).toBe(0);
  });

  it('requires an explicit confirmed grant through the API, and only for games that support live control', async () => {
    let r = await app.request(`/api/games/${LIVE_ONLY_ID}/control-permission`, { method: 'POST', body: JSON.stringify({}), headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(400);
    r = await app.request(`/api/games/mock-platformer/control-permission`, { method: 'POST', body: JSON.stringify({ confirm: true }), headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(400);
    r = await app.request(`/api/games/${LIVE_ONLY_ID}/control-permission`, { method: 'POST', body: JSON.stringify({ confirm: true, ttlMs: 60_000 }), headers: { 'content-type': 'application/json' } });
    expect(r.status).toBe(200);
    expect(live().granted).toBe(true);
    const st: any = await (await app.request(`/api/games/${LIVE_ONLY_ID}/control-permission`)).json();
    expect(st.grant).toBeTruthy();
    expect(st.isolation).toBe('none');
  });

  it('a grant alone is not enough: training must also opt in with allowLiveControl', async () => {
    await expect(h.startTraining(LIVE_ONLY_ID, { levelId: L })).rejects.toMatchObject({ status: 409 });
    await h.startTraining(LIVE_ONLY_ID, { levelId: L, allowLiveControl: true, config: { maxEpisodes: 30, evaluationInterval: 10, evaluationEpisodes: 3 } });
    await h.training.waitFor(LIVE_ONLY_ID);
    expect(live().aiActions).toBeGreaterThan(0);
    expect(h.memory.experienceCounts(LIVE_ONLY_ID).human).toBe(0);
  });

  it('revoking the grant is propagated to the adapter, which then refuses AI input', async () => {
    const r = await app.request(`/api/games/${LIVE_ONLY_ID}/control-permission`, { method: 'DELETE' });
    expect(await r.json()).toEqual({ revoked: true });
    expect(live().granted).toBe(false);
    await expect(live().performAction('step', 'ai')).rejects.toMatchObject({ status: 409 });
  });

  it('validates the requested execution mode against the adapter', async () => {
    await expect(h.startTraining(C, { levelId: L, config: { executionMode: 'accelerated' } })).rejects.toMatchObject({ status: 400 });
    expect(h.training.defaultConfig(C).executionMode).toBe('headless');
  });

  it('does not evaluate human learning on the live game (no isolated instance)', async () => {
    await h.startPlay(LIVE_ONLY_ID);
    await playEpisode(h, LIVE_ONLY_ID, EXPERT);
    await h.stopPlay(LIVE_ONLY_ID);
    const r = h.observer.lastLearning as any;
    expect(r.evaluation).toBeUndefined();
    expect(String(r.evaluationNote)).toMatch(/no isolated instance/i);
    expect(live().aiActions).toBeGreaterThan(0); // unchanged by human play; only training (with grant) acted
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
    const back = await h.hint(G, 'continuous', b.hint!.fingerprint, 's1');
    expect(back.hint!.fingerprint).toBe(a.hint!.fingerprint);
    expect(back.unchanged).toBe(true);
    expect(back.suppressedRepeat).toBe(true);

    // Another chat session has not seen hint A: it is shown there.
    const other = await h.hint(G, 'continuous', undefined, 's2');
    expect(other.unchanged).toBe(false);
    // Manual hints are always answered.
    const manual = await h.hint(G, 'manual', undefined, 's1');
    expect(manual.unchanged).toBeFalsy();
    await h.stopPlay(G);
  });
});
