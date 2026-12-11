/**
 * Live verification while the player plays their own SuperTux (observation only: no input is ever sent).
 *
 *   npx tsx scripts/supertux/live-verify.mts [--seconds 150]
 *
 * - Tux detection: the player's window is captured and perceived continuously (detection rate, positions).
 * - Focus / pause: the foreground window is sampled every 250 ms; while another window (chat) is focused, the game
 *   must keep running (consecutive frames keep changing; SuperTux's pause menu would freeze them).
 * - RL recording: the API's learning counters for the level before and after (human transitions, deaths,
 *   episodes, hazards, progress).
 * Result: data/reports/live-verify-<time>.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectSuperTux, isolatedTestPids, SuperTuxData, SuperTuxPerception, windowsBridge } from '@gaa/game-integration';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const seconds = Number(arg('seconds') ?? 150);
const API = 'http://localhost:4000/api/games/supertux';
const get = async (p: string): Promise<any> => { for (let i = 0; ; i++) { try { return await (await fetch(API + p)).json(); } catch (e) { if (i >= 3) throw e; await new Promise((r) => setTimeout(r, 500)); } } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const root = resolve(import.meta.dirname, '..', '..');
const data = new SuperTuxData(detectSuperTux()!.dataDir);
const perception = new SuperTuxPerception(data);
const bridge = windowsBridge();

const wins = (await bridge.listWindows({ title: 'SuperTux' })).filter((w) => w.className === 'SDL_app' && !isolatedTestPids().has(w.pid));
if (!wins.length) { console.error('SuperTux window not found.'); process.exit(1); }
const win = wins[0];
const learning0 = await get('/learning');
const status0 = await get('/rl-status');
console.log(`Watching SuperTux (pid ${win.pid}, ${win.width}x${win.height}) for ${seconds} s. Play now; click the chat and ask for hints too.`);

const end = Date.now() + seconds * 1000;
const focus = { samples: 0, gameFocused: 0, otherFocused: 0 };
const frames: Array<{ at: number; level?: string; recognised: boolean; tux?: { x: number; y: number }; coasted?: boolean; focused: boolean; changed?: number }> = [];
let prev: Uint8Array | undefined;
const focusLoop = (async () => {
  while (Date.now() < end) {
    const fg = await bridge.foreground();
    focus.samples++;
    if (fg === win.hwnd) focus.gameFocused++; else focus.otherFocused++;
    await sleep(250);
  }
})();
while (Date.now() < end) {
  const live = await get('/live');
  const levelId: string | undefined = live.level?.detected ? live.level.id : undefined;
  const img = await bridge.capture(win.hwnd);
  const focused = (await bridge.foreground()) === win.hwnd;
  // Fraction of sampled pixels that changed since the previous capture (a paused game is frozen).
  let changed: number | undefined;
  if (prev && prev.length === img.rgb.length) { let c = 0, n = 0; for (let i = 0; i < img.rgb.length; i += 3 * 211) { n++; if (Math.abs(img.rgb[i] - prev[i]) + Math.abs(img.rgb[i + 1] - prev[i + 1]) > 24) c++; } changed = c / n; }
  prev = img.rgb;
  const sc = levelId ? perception.perceive({ width: img.width, height: img.height, rgb: img.rgb }, levelId) : undefined;
  frames.push({ at: Date.now(), level: levelId, recognised: !!sc?.recognised, tux: sc?.tux ? { x: Math.round(sc.tux.x), y: Math.round(sc.tux.y) } : undefined, coasted: sc?.tux?.coasted, focused, changed });
  const f = frames.at(-1)!;
  process.stdout.write(`\r${Math.max(0, Math.round((end - Date.now()) / 1000))}s left | level ${levelId ?? '-'} | tux ${f.tux ? `${f.tux.x},${f.tux.y}${f.coasted ? ' (coast)' : ''}` : 'not found'} | ${focused ? 'game focused' : 'OTHER window focused'} | changed ${changed?.toFixed(2) ?? '-'}      `);
}
await focusLoop;
const learning1 = await get('/learning');
const status1 = await get('/rl-status');
const lv = (l: any, id: string) => l.levels.find((x: any) => x.levelId === id) ?? {};
const levelIds = [...new Set(frames.map((f) => f.level).filter(Boolean))] as string[];
const inLevel = frames.filter((f) => f.level);
const unfocused = inLevel.filter((f) => !f.focused && f.changed !== undefined);
const report = {
  kind: 'live-verify (real game, human play, observation only)', at: new Date().toISOString(), seconds, window: { pid: win.pid, width: win.width, height: win.height },
  tuxDetection: {
    framesPerceived: inLevel.length, recognised: inLevel.filter((f) => f.recognised).length,
    tuxFound: inLevel.filter((f) => f.tux && !f.coasted).length, tuxCoasted: inLevel.filter((f) => f.coasted).length,
    rate: Math.round((inLevel.filter((f) => f.tux && !f.coasted).length / Math.max(1, inLevel.length)) * 100) / 100,
    distinctPositions: new Set(inLevel.filter((f) => f.tux).map((f) => `${Math.round(f.tux!.x / 32)},${Math.round(f.tux!.y / 32)}`)).size,
  },
  focus: { ...focus, framesWhileOtherWindowFocused: unfocused.length, ofThoseStillChanging: unfocused.filter((f) => (f.changed ?? 0) > 0.002).length },
  rl: {
    levels: levelIds,
    before: Object.fromEntries(levelIds.map((id) => [id, { humanTransitions: lv(learning0, id).humanTransitions, states: lv(learning0, id).states }])),
    after: Object.fromEntries(levelIds.map((id) => [id, { humanTransitions: lv(learning1, id).humanTransitions, states: lv(learning1, id).states }])),
    humanExperiencesTotal: { before: learning0.experiences?.human, after: learning1.experiences?.human },
    statusBefore: { level: status0.level?.id, episode: status0.episode, deathsRecorded: status0.deathsRecorded, hazardsObserved: status0.hazardsObserved, bestProgress: status0.bestProgress, completions: status0.completions?.total },
    statusAfter: { level: status1.level?.id, episode: status1.episode, deathsRecorded: status1.deathsRecorded, deathsThisSession: status1.deathsThisSession, hazardsObserved: status1.hazardsObserved, hazardTypes: status1.hazardTypes, bestProgress: status1.bestProgress, completions: status1.completions?.total, state: status1.state, statusText: status1.status },
  },
};
mkdirSync(join(root, 'data', 'reports'), { recursive: true });
const out = join(root, 'data', 'reports', `live-verify-${Date.now()}.json`);
writeFileSync(out, JSON.stringify(report, null, 2));
console.log('\n' + JSON.stringify(report, null, 2));
bridge.close();
process.exit(0);
