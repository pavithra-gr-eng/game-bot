/**
 * Live check against the real installed SuperTux (Windows). Observation only: it never sends input.
 *
 *   npx tsx scripts/supertux/live-check.mts            # attach to a running SuperTux, or launch one into a level
 *
 * If SuperTux is not running it is started (title screen; SuperTux 0.7 exits when given a level file on Windows)
 * with a throwaway user dir and a throwaway database, so the user's config and learning data are untouched.
 * Play a level yourself while it runs to check level detection, hazards and learning.
 * Reports: continuous capture rate, level detection, Get Hint latency and delivery on the game window, automatic
 * hints over ~16 s, and whether the foreground window ever changed (focus must never be taken).
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectSuperTux, registryFromEnvironment, windowsBridge } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';

const G = 'supertux';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const install = detectSuperTux();
if (!install) { console.error('SuperTux is not installed.'); process.exit(1); }

const running = spawnSync('tasklist', ['/FI', 'IMAGENAME eq supertux2.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8' }).stdout.includes('supertux2.exe');
const work = mkdtempSync(join(tmpdir(), 'gaa-live-check-'));
let launched: ReturnType<typeof spawn> | null = null;
if (!running) {
  const userDir = join(work, 'userdir');
  mkdirSync(userDir, { recursive: true });
  writeFileSync(join(userDir, 'config'), '(supertux-config\n  (pause_on_focusloss #f)\n)\n');
  launched = spawn(install.exe, [], { cwd: resolve(install.exe, '..'), stdio: 'ignore', env: { ...process.env, SUPERTUX2_USER_DIR: userDir } });
  console.log('Launched SuperTux (throwaway user dir).');
  await sleep(6000);
}

const bridge = windowsBridge();
const fg0 = await bridge.foreground();
const fgSamples: number[] = [];
const fgTimer = setInterval(() => { bridge.foreground().then((f) => fgSamples.push(f)).catch(() => {}); }, 250);

const h = new GameAIHarness({ dataDir: join(work, 'data'), registry: registryFromEnvironment({ ...process.env, GAME_ADAPTERS: 'supertux' }) }).init().startBackground();
const report: Record<string, unknown> = { launchedByCheck: !!launched };
try {
  for (let i = 0; i < 40 && !h.observer.isObserving(G); i++) await sleep(250);
  report.observing = h.observer.isObserving(G);
  await sleep(Number(process.env.LIVE_CHECK_OBSERVE_MS ?? 10_000));
  const live = await h.liveStatus(G);
  report.capture = live.observation;
  report.level = live.level;
  report.window = live.window;
  report.rl = h.rlStatus(G);
  const frame = await h.frame(G);
  report.frame = frame ? { format: frame.format, width: (frame as { width?: number }).width, height: (frame as { height?: number }).height } : null;

  let t = Date.now();
  const hint = await h.hint(G, 'manual', undefined, 'live-check');
  report.getHint = { ms: Date.now() - t, text: hint.hint?.text, source: hint.hint?.source, delivered: hint.delivered };

  t = Date.now();
  h.setAutoHints(G, true, 5000);
  await sleep(16_000);
  report.autoHints = h.autoHints.status(G);
  h.setAutoHints(G, false);
  report.agents = (h.agents() as { requests?: unknown[] }).requests?.slice(0, 3);
  report.aiExperience = h.memory.experienceCounts(G).ai;
} finally {
  clearInterval(fgTimer);
  report.foreground = { before: fg0, changed: fgSamples.filter((f) => f !== fg0).length, samples: fgSamples.length };
  await h.shutdown();
  if (launched) launched.kill();
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}
