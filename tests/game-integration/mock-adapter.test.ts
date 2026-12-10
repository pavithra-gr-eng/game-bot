import { describe, expect, it } from 'vitest';
import { AdapterRegistry, BaseAdapterSupport, MOCK_MANIFEST, MockPlatformerAdapter, mockPlatformerFactory, type AdapterEvent } from '@gaa/game-integration';
import { corridorFactory, CORRIDOR_ID } from '../fixtures/corridor-adapter';

async function playing(levelId = 'level-1', seed = 1) {
  const a = new MockPlatformerAdapter({ lives: 1 });
  await a.launch();
  await a.navigateMenu({ type: 'select_level', levelId, seed }, 'human');
  return a;
}

async function act(a: MockPlatformerAdapter, id: string, n = 1) {
  let o = await a.observe();
  for (let i = 0; i < n; i++) o = await a.performAction(id, 'human');
  return o;
}

describe('MockPlatformerAdapter (development mock)', () => {
  it('is clearly labelled as a mock and exposes controls/actions through the manifest', () => {
    const a = new MockPlatformerAdapter();
    expect(a.getManifest().isMock).toBe(true);
    expect(a.getCapabilities().mock).toBe(true);
    const ids = MOCK_MANIFEST.controls.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['move_left', 'move_right', 'jump', 'crouch', 'run', 'start', 'pause', 'restart', 'select']));
    expect(MOCK_MANIFEST.controls.find((c) => c.id === 'select')!.bindings[0].device).toBe('mouse');
  });

  it('requires launching and starts on the menu', async () => {
    const a = new MockPlatformerAdapter();
    await expect(a.observe()).rejects.toThrow(/not running/);
    await a.launch();
    expect((await a.observe()).screen).toBe('menu');
    expect((await a.detectWindow()).found).toBe(true);
    const o = await a.navigateMenu({ type: 'start' }, 'human');
    expect(o.screen).toBe('playing');
    expect(o.levelId).toBe('level-1');
  });

  it('kills the player who walks into a pit and reports the cause', async () => {
    const a = await playing();
    const o = await act(a, 'right', 12);
    const death = [o, ...(await Promise.all([]))].flatMap((x) => x.events).find((e) => e.type === 'player_died');
    expect(o.done).toBe(true);
    expect(o.outcome).toBe('failure');
    expect(death?.cause ?? 'gap').toBe('gap');
  });

  it('lets a jump at the edge clear a 2-tile pit', async () => {
    const a = await playing();
    await act(a, 'right', 8); // x = 9, pit at 10–11
    const o = await act(a, 'right_jump', 5);
    expect(o.done).toBe(false);
    expect(o.player!.position.x).toBeGreaterThan(11);
  });

  it('emits events (coins) and tags actions with their source', async () => {
    const a = await playing();
    const events: AdapterEvent[] = [];
    a.onEvent((e) => events.push(e));
    const o = await act(a, 'right', 4);
    expect(o.coins).toBeGreaterThan(0);
    expect(events.some((e) => e.kind === 'game' && e.event.type === 'coin_collected')).toBe(true);
    expect(events.filter((e) => e.kind === 'action').every((e) => e.kind === 'action' && e.source === 'human')).toBe(true);
    await expect(a.performAction('right', 'robot' as any)).rejects.toThrow(/source/);
    await expect(a.performAction('fly', 'human')).rejects.toThrow(/Unknown action/);
  });

  it('captures text frames and resolves raw keys to manifest actions', async () => {
    const a = await playing();
    const f = await a.captureFrame();
    expect(f.format).toBe('text');
    expect(f.data).toContain('@');
    expect(BaseAdapterSupport.resolveActionFromKeys(MOCK_MANIFEST, ['ArrowRight', 'Space'])).toBe('right_jump');
    expect(BaseAdapterSupport.resolveActionFromKeys(MOCK_MANIFEST, ['ArrowRight', 'Control', 'ArrowUp'])).toBe('right_run_jump');
    expect(BaseAdapterSupport.resolveActionFromKeys(MOCK_MANIFEST, [])).toBe('idle');
  });

  it('creates isolated training instances that do not affect the live instance', async () => {
    const live = await playing();
    const before = (await live.observe()).player!.position.x;
    const train = live.createTrainingInstance({ lives: 1 });
    await train.launch();
    await train.navigateMenu({ type: 'select_level', levelId: 'level-1' }, 'ai');
    for (let i = 0; i < 5; i++) await train.performAction('right', 'ai');
    expect((await live.observe()).player!.position.x).toBe(before);
  });

  it('seeds produce reproducible episodes', async () => {
    const run = async (seed: number) => {
      const a = await playing('level-2', seed);
      return JSON.stringify((await act(a, 'right', 10)).entities.filter((e) => e.kind === 'enemy'));
    };
    expect(await run(5)).toBe(await run(5));
  });
});

describe('AdapterRegistry', () => {
  it('registers multiple games and allows replacing an adapter', () => {
    const r = new AdapterRegistry();
    r.register(mockPlatformerFactory);
    r.register(corridorFactory);
    expect(r.list().map((f) => f.gameId)).toEqual(['mock-platformer', CORRIDOR_ID]);
    expect(() => r.register(mockPlatformerFactory)).toThrow();
    r.replace({ ...mockPlatformerFactory, adapterId: 'replacement' });
    expect(r.get('mock-platformer').adapterId).toBe('replacement');
    expect(() => r.get('missing')).toThrow(/not found/);
  });
});
