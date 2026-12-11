/**
 * Proves that the isolated SuperTux test instance does not interfere with the user's game:
 * - the user's SuperTux processes keep running, their windows do not move or resize;
 * - the user's SuperTux config/saves (APPDATA and the player-mode copy) are byte-identical before and after;
 * - the test process never owns the foreground window (it never takes focus) — sampled every 5 ms;
 * - posting keys to the test window never shows up as a physically held key (the human-play observer's input);
 * - the test window is found only through its own process id, and the live assistant ignores it (test-pids.json).
 *
 *   npx tsx scripts/supertux/isolated/safety-proof.mts [--level <levelfile>] [--seconds 10]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { detectSuperTux, windowsBridge } from '@gaa/game-integration';
import { offscreen, prepareTestUserdir, setTestPids, supertuxPids, TEST_DIR, TEST_USERDIR, TestDriver, userDataFingerprint, VK } from './driver.mts';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const install = detectSuperTux()!;
const bridge = windowsBridge();
const out = join(TEST_DIR, 'safety-proof');
mkdirSync(out, { recursive: true });

const userPids = supertuxPids();
const userWins = (await bridge.listWindows({ title: 'SuperTux' })).filter((w) => w.className === 'SDL_app');
const fp0 = userDataFingerprint();
const fg0 = await bridge.foreground();
console.log(`User SuperTux processes: ${userPids.join(', ') || 'none'}; windows: ${userWins.map((w) => `${w.pid}@${w.x},${w.y} ${w.width}x${w.height}`).join('; ') || 'none'}; ${Object.keys(fp0).length} user data files fingerprinted.`);

prepareTestUserdir();
const d = new TestDriver();
const pos = offscreen();
const level = arg('level');
const args = `--userdir "${TEST_USERDIR}" --disable-sound --disable-music -w -g 1280x720${level ? ` "${level}"` : ''}`;
const { pid } = await d.launch(install.exe, args, dirname(install.exe), pos.x, pos.y);
setTestPids([pid]);
console.log(`Test instance pid ${pid} (user dir ${TEST_USERDIR}), parked at ${pos.x},${pos.y}.`);

const result: Record<string, unknown> = { testPid: pid, args };
try {
  let info = await d.info();
  for (let i = 0; i < 60 && !info.hwnd && info.alive; i++) { await sleep(250); info = await d.info(); }
  result.window = info;
  if (!info.alive) throw new Error('test instance exited on its own (see data/isolated-test/userdir/console.err)');
  const secs = Number(arg('seconds') ?? 10);
  for (let t = 0; t < secs; t++) {
    await sleep(1000);
    if (t === 2 || t === secs - 1) await d.capture(join(out, `frame-${t}s.png`)).catch((e) => console.log('capture failed', String(e)));
    if (t >= 3 && t < 6) { await d.keys([VK.right]); await sleep(300); await d.keys([], [VK.right]); } // posted, never physical
  }
  // The live assistant's window lookup must skip the test window.
  const { isolatedTestPids } = await import('@gaa/game-integration');
  result.liveAssistantIgnoresTestPid = isolatedTestPids().has(pid);
  result.testWindowFinal = await d.info();
} catch (e) {
  result.error = String(e);
} finally {
  result.safety = await d.safety();
  await d.kill();
  setTestPids([]);
}

await sleep(500);
const fp1 = userDataFingerprint();
const changed = [...new Set([...Object.keys(fp0), ...Object.keys(fp1)])].filter((k) => fp0[k] !== fp1[k]);
const userWins1 = (await bridge.listWindows({ title: 'SuperTux' })).filter((w) => w.className === 'SDL_app');
const s = result.safety as Awaited<ReturnType<TestDriver['safety']>>;
const checks = {
  userProcessesStillRunning: userPids.every((p) => supertuxPids().includes(p)),
  userWindowsUnmoved: userWins.every((w) => userWins1.some((v) => v.hwnd === w.hwnd && v.x === w.x && v.y === w.y && v.width === w.width && v.height === w.height)),
  userDataUnchanged: changed.length === 0,
  testNeverForeground: s.foregroundOwnedByTest === 0,
  postedKeysNotPhysical: s.physicalKeyDownWhilePosting === 0,
  liveAssistantIgnoresTest: result.liveAssistantIgnoresTestPid === true,
  testInstanceStopped: !supertuxPids().includes(pid),
};
Object.assign(result, { checks, changedUserFiles: changed, foregroundBefore: fg0, foregroundAfter: await bridge.foreground() });
writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log(Object.values(checks).every(Boolean) ? 'SAFETY: PASS' : 'SAFETY: FAIL');
bridge.close();
