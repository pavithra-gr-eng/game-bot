import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../apps/server/src/app';
import { makeHarness } from '../fixtures/helpers';

const h = makeHarness();
const app = createApp(h);
afterAll(() => h.shutdown());

const GID = 'mock-platformer';
const G = `/api/games/${GID}`;
/** Response with JSON typed loosely: these tests assert on shape at runtime. */
type JsonResponse = Omit<Response, 'json'> & { json(): Promise<any> };
const get = async (p: string): Promise<JsonResponse> => app.request(p);
const post = async (p: string, body: unknown = {}): Promise<JsonResponse> =>
  app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('HTTP API', () => {
  it('reports health, status and the registered agents', async () => {
    expect((await get('/api/health')).status).toBe(200);
    const s = await (await get('/api/status')).json();
    expect(s.games[0].isMock).toBe(true);
    const a = await (await get('/api/agents')).json();
    expect(a.agents.map((x: any) => x.key)).toEqual(expect.arrayContaining(['perceptionAgent', 'hintAgent', 'rlLearningAgent']));
  });

  it('reports live-game status without launching anything', async () => {
    const r = await get(`${G}/live`);
    expect(r.status).toBe(200);
    const live = await r.json();
    expect(live.window.found).toBe(false); // the mock is simulated in-process; no window detection
    expect(live.mock).toBe(true);
    expect(live.autoHints.enabled).toBe(false);
    expect(await (await post(`${G}/level-context`, { levelId: 'no-such-level' })).status).toBe(400);
    expect((await post(`${G}/level-context`, { levelId: 'level-1' })).status).toBe(200);
  });

  it('maps errors to HTTP status codes', async () => {
    expect((await get('/api/games/nope/live')).status).toBe(404);
    expect((await post(`${G}/chat`, { message: '' })).status).toBe(400);
  });

  it('serves frames, chat, a manual hint and the RL status while the game is observed', async () => {
    await h.startPlay(GID);
    await h.menu(GID, { type: 'start' });
    await h.playInput(GID, { keys: ['ArrowRight'] });
    const { frame } = await (await get(`${G}/frame`)).json();
    expect(frame.format).toBe('text');
    const chat = await (await post(`${G}/chat`, { message: 'Which key should I press to jump?' })).json();
    expect(chat.source).toBe('memory');
    const hint = await (await post(`${G}/hints`, {})).json();
    expect(hint.hint.text.length).toBeGreaterThan(0);
    const rl = await (await get(`${G}/rl-status`)).json();
    expect(rl.state).not.toBe('idle');
    expect(typeof rl.hazardsObserved).toBe('number');
    await h.stopPlay(GID);
  });

  it('turns automatic hints on and off', async () => {
    const on = await (await post(`${G}/auto-hints`, { enabled: true, intervalMs: 5000 })).json();
    expect(on.enabled).toBe(true);
    expect(on.intervalMs).toBe(5000);
    const off = await (await post(`${G}/auto-hints`, { enabled: false })).json();
    expect(off.enabled).toBe(false);
  });
});
