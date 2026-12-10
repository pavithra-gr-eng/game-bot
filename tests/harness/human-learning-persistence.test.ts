import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AdapterRegistry } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';
import { createApp } from '../../apps/server/src/app';
import { PASSIVE_ID, passiveFactory, type PassiveCorridorAdapter } from '../fixtures/corridor-adapter';
import { LLM_OFF } from '../fixtures/helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'gaa-human-'));

function harness() {
  const registry = new AdapterRegistry();
  registry.register(passiveFactory);
  return new GameAIHarness({ dataDir: dir, registry, llm: LLM_OFF, humanLearningEvaluation: false }).init();
}

describe('Human gameplay learning is recorded in detail and survives a server restart', () => {
  afterAll(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows may still hold the db file; the temp dir is harmless */ } });

  it('stores focused key presses, positions, events and transitions, and the /learning API reports them after a restart', async () => {
    const h1 = harness();
    const adapter = h1.games.get(PASSIVE_ID).adapter as PassiveCorridorAdapter;
    await h1.startPlay(PASSIVE_ID);
    await h1.menu(PASSIVE_ID, { type: 'start' });
    for (let i = 0; i < 4; i++) adapter.humanPress('step', true); // walks into the spike: a death
    adapter.humanPress('step', false); // not focused: must not be recorded
    for (let i = 0; i < 400 && adapter.pendingCount > 0; i++) await sleep(5);
    await sleep(40);
    await h1.observer.idle();
    const live = h1.humanLearning(PASSIVE_ID);
    expect(live.activeSession).toBeTruthy();
    await h1.shutdown(); // ends the session; transitions are already saved

    const h2 = harness();
    const app = createApp(h2);
    const res = await app.request(`/api/games/${PASSIVE_ID}/learning`);
    expect(res.status).toBe(200);
    const d: any = await res.json();
    expect(d.autoEvaluation).toBe(false);
    expect(d.experiences.human).toBe(4);
    expect(d.experiences.ai).toBe(0);
    expect(d.recentActions).toHaveLength(4);
    expect(d.recentActions.every((a: any) => a.keys === 'd' && typeof a.x === 'number')).toBe(true);
    expect(d.sessions).toHaveLength(1);
    expect(d.sessions[0].steps).toBe(4);
    expect(d.levels.find((l: any) => l.levelId === 'room-1')?.humanTransitions).toBe(4);
    await h2.shutdown();
  });
});
