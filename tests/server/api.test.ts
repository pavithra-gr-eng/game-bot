import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/server/src/app';
import { makeHarness } from '../fixtures/helpers';

const h = makeHarness();
const app = createApp(h);
afterAll(() => h.shutdown());

const G = '/api/games/mock-platformer';
/** Response with JSON typed loosely — these tests assert on shape at runtime. */
type JsonResponse = Omit<Response, 'json'> & { json(): Promise<any> };
const get = async (p: string): Promise<JsonResponse> => app.request(p);
const post = async (p: string, body: unknown = {}): Promise<JsonResponse> =>
  app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('HTTP API', () => {
  it('reports health and status without requiring Mastra Studio', async () => {
    expect((await get('/api/health')).status).toBe(200);
    const s = await (await get('/api/status')).json();
    expect(s.brain.studioConnected).toBe(false);
    expect(s.games[0].isMock).toBe(true);
  });

  it('lists games and serves the manifest', async () => {
    const games = await (await get('/api/games')).json();
    expect(games.map((g: any) => g.gameId)).toContain('mock-platformer');
    expect((await (await get(`${G}/manifest`)).json()).isMock).toBe(true);
  });

  it('reports live-game status without launching anything', async () => {
    const r = await get(`${G}/live`);
    expect(r.status).toBe(200);
    const live = await r.json();
    expect(live.window.found).toBe(false); // the mock is simulated in-process; no window detection
    expect(live.mock).toBe(true);
    expect(live.grant).toBeNull();
    expect(live.levelContext).toBeNull();
    expect(await (await post(`${G}/level-context`, { levelId: 'no-such-level' })).status).toBe(400);
    const lv = (await (await get(`${G}/manifest`)).json()).levels[0].id;
    await post(`${G}/level-context`, { levelId: lv });
    expect((await (await get(`${G}/live`)).json()).levelContext).toBe(lv);
  });

  it('maps errors to HTTP status codes', async () => {
    expect((await get('/api/games/nope/manifest')).status).toBe(404);
    expect((await post(`${G}/chat`, { message: '' })).status).toBe(400);
    expect((await post(`${G}/training/start`, { levelId: 'level-99' })).status).toBe(400);
  });

  it('runs a play session, answers chat and returns 409 when training during play', async () => {
    expect((await post(`${G}/play/start`)).status).toBe(200);
    await post(`${G}/play/menu`, { type: 'start' });
    const step = await (await post(`${G}/play/input`, { keys: ['ArrowRight'] })).json();
    expect(step.actionId).toBe('right');
    const { frame } = await (await get(`${G}/frame`)).json();
    expect(frame.format).toBe('text');
    const chat = await (await post(`${G}/chat`, { message: 'Which key should I press to jump?' })).json();
    expect(chat.source).toBe('memory');
    const hint = await (await post(`${G}/hints`, { mode: 'manual' })).json();
    expect(hint.hint.text.length).toBeGreaterThan(0);
    expect((await post(`${G}/training/start`, { levelId: 'level-1' })).status).toBe(409);
    expect((await post(`${G}/play/stop`)).status).toBe(200);
  });

  it('exposes training state, history and knowledge', async () => {
    const t = await (await get(`${G}/training`)).json();
    expect(t.levels).toHaveLength(3);
    expect((await (await get(`${G}/knowledge`)).json()).length).toBeGreaterThan(0);
    expect((await get(`${G}/history`)).status).toBe(200);
    expect((await get(`${G}/checkpoints`)).status).toBe(200);
    expect((await get('/api/observability/workflows')).status).toBe(200);
  });
});
