/**
 * Validate a simulator-trained SuperTux policy against the REAL game, in an isolated test instance.
 *
 *   npx tsx scripts/supertux/isolated/validate-level.mts --level welcome_antarctica [--perception] [--keep-frames]
 *
 * 1. Simulator prediction: the level's best policy runs greedily in the simulator from the real spawn; each step's
 *    action and Tux position is recorded.
 * 2. Real run: a separate SuperTux process (own --userdir under data/isolated-test, never focused, off-screen) plays
 *    the level from a TEST-ONLY copy of the level file placed in the test user dir (it overrides the installed file
 *    for that process only; the installation is untouched). The copy's init script replays the same actions through
 *    SuperTux's scripting controller at exact game-time steps (240 ms) and records Tux's true position, velocity and
 *    power-up every 60 ms (4 frames) into the TEST profile's save. Completion is read from that save (the game marks the level
 *    solved). No key is sent to the level (only menu keys to reach it, posted to the test window).
 * 3. Comparison: real ground truth vs the simulator's prediction (divergence, deaths, power-ups, completion), and —
 *    with --perception — the screen perception on captured frames vs the ground truth.
 * Written to data/reports/real-validation-<level>.json (kind 'real-isolated-test'), apart from simulator reports and
 * from human gameplay. Nothing is written to the learning database.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GameMemoryStore } from '@gaa/ai-brain';
import { decodePng, detectSuperTux, SUPERTUX_ACTIONS, SuperTuxData, SuperTuxLevelSim, SuperTuxPerception } from '@gaa/game-integration';
import { ActionSpace, ObservationStateEncoder, restoreAgent, type PolicyCheckpoint } from '@gaa/reinforcement-learning';
import { offscreen, prepareTestUserdir, ROOT, setTestPids, supertuxPids, TEST_DIR, TEST_USERDIR, TestDriver, userDataFingerprint, VK } from './driver.mts';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const levelId = arg('level') ?? 'welcome_antarctica';
const STEP_MS = 240, TILE = 32; // 16 logic frames of 0.015 s (the simulator's decision step)
const install = detectSuperTux()!;
const data = new SuperTuxData(install.dataDir);
const level = data.levels.find((l) => l.id === levelId);
if (!level) { console.error(`Unknown level ${levelId}`); process.exit(1); }
const model = data.model(levelId);
const world = 'world1';

// ── 1. Simulator prediction ───────────────────────────────────────────────
const memory = new GameMemoryStore(join(ROOT, 'data', 'game-ai.db'));
const ckpt = memory.bestCheckpoint('supertux', levelId);
if (!ckpt) { console.error('No trained policy for this level.'); process.exit(1); }
const encoder = new ObservationStateEncoder({ unit: 1, runSpeed: 8.5, positionTiles: { x: 2, y: 3 } });
const trainable = SUPERTUX_ACTIONS.filter((a) => a.trainable !== false);
const agent = restoreAgent(memory.getCheckpointPayload<PolicyCheckpoint>(ckpt.id)!, { actions: new ActionSpace(trainable), encoder: { id: encoder.id, version: encoder.version } });
const sim = new SuperTuxLevelSim(levelId, model, { randomStartProb: 0 });
// --route: replay the simulator's planned route (tests the simulator itself) instead of the policy.
const useRoute = process.argv.includes('--route');
let route: string[] | undefined;
if (useRoute) {
  const planner = new SuperTuxLevelSim(levelId, model, { randomStartProb: 0 });
  for (const seed of [7, 11, 23, 31]) {
    const r = await planner.planRoute(trainable.map((a) => a.id), { beamWidth: 150, seed });
    if (r.success) { route = r.actions; break; }
  }
  if (!route) { console.error('The simulator found no route through this level.'); process.exit(1); }
}
let obs = await sim.reset({ seed: 5 }); // seed 5: starts exactly at the spawn (no evaluation offset)
const pred: Array<{ step: number; action: string; x: number; y: number; events: string[] }> = [{ step: 0, action: 'idle', ...sim.position, events: [] }];
let simOutcome: string | undefined;
for (let i = 0; i < (route?.length ?? sim.maxSteps) && !simOutcome; i++) {
  const action = route ? route[i] : agent.selectAction(encoder.encode(obs), false).actionId;
  const r = await sim.step(action);
  obs = r.observation; simOutcome = r.outcome;
  pred.push({ step: i + 1, action, ...sim.position, events: obs.events.map((e) => (e.type === 'player_died' ? `died:${(e as { cause?: string }).cause}` : e.type)) });
}
const goalX = model.goalX ?? (model.widthTiles - 3) * TILE;
const progressAt = (x: number) => Math.max(0, Math.min(1, (x - model.spawn.x) / Math.max(1, goalX - model.spawn.x)));
console.log(`Simulator prediction: ${simOutcome ?? 'timeout'} after ${pred.length - 1} steps (${((pred.length - 1) * STEP_MS / 1000).toFixed(1)} s), policy ${ckpt.id}.`);

// ── 2. Real run (isolated instance, test-only level copy) ──────────────────
const BIT: Record<string, number> = { right: 1, left: 2, jump: 4, action: 8, down: 16 };
const mask = (a: string) => (/right/.test(a) ? 1 : 0) | (/left/.test(a) ? 2 : 0) | (/jump/.test(a) ? 4 : 0) | (/^run/.test(a) ? 8 : 0) | (a === 'duck' ? 16 : 0);
const actionsStr = pred.slice(1).map((p) => String.fromCharCode(65 + mask(p.action))).join('');
const script = [
  'if (!("gaa_log" in state)) state.gaa_log <- "";',
  // After a death the level restarts and this script runs again: record it and stop (one attempt per test).
  'if ("gaa_started" in state) { state.gaa_log += "R" + Tux.get_x() + "," + Tux.get_y() + ";"; save_state(); }',
  'else {',
  ' state.gaa_started <- true;',
  ' Tux.use_scripting_controller(true);',
  ' wait(0.01);', // Tux takes input from the second frame of the level (measured)
  ` local A = "${actionsStr}";`,
  ' for (local i = 0; i < A.len(); i++) {',
  '  local m = A[i] - 65;',
  ...Object.entries(BIT).map(([k, b]) => `  Tux.do_scripting_controller("${k}", (m & ${b}) != 0);`),
  '  for (local k = 0; k < 4; k++) {', // 4 × 4 frames of 0.015 s = exactly 240 ms (wait() rounds up to whole frames)
  '   state.gaa_log += i + "." + k + "," + Tux.get_x() + "," + Tux.get_y() + "," + Tux.get_velocity_x() + "," + Tux.get_velocity_y() + "," + Tux.get_bonus() + ";";',
  '   wait(0.055);', // 4 frames
  '  }',
  '  if (i % 8 == 7) save_state();',
  ' }',
  ...Object.keys(BIT).map((k) => ` Tux.do_scripting_controller("${k}", false);`),
  ' state.gaa_log += "E" + Tux.get_x() + "," + Tux.get_y() + ";";',
  ' save_state();',
  '}',
].join(' ');
prepareTestUserdir();
const levelCopy = join(TEST_USERDIR, 'levels', world, `${levelId}.stl`);
rmSync(join(TEST_USERDIR, 'levels'), { recursive: true, force: true });
mkdirSync(dirname(levelCopy), { recursive: true });
const original = readFileSync(join(install.dataDir, 'levels', world, `${levelId}.stl`), 'utf8');
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
// The test script goes into the first sector (where the level starts), after that sector's own init-script if any.
const firstSector = original.indexOf('(sector');
const secondSector = original.indexOf('(sector', firstSector + 1);
const own = /\(init-script "((?:[^"\\]|\\.)*)"\)/.exec(original.slice(firstSector, secondSector > 0 ? secondSector : undefined));
const patched = own
  ? original.slice(0, firstSector) + original.slice(firstSector).replace(own[0], `(init-script "${own[1]} ${esc(script)}")`)
  : original.replace(/\(sector(\r?\n)(\s*)\(name "([^"]+)"\)/, (m, nl, ind) => `${m}${nl}${ind}(init-script "${esc(script)}")`);
writeFileSync(levelCopy, patched);

const wm = readFileSync(join(install.dataDir, 'levels', world, 'worldmap.stwm'), 'utf8');
const dot = new RegExp(`\\(level "${levelId}\\.stl"\\)[\\s\\S]*?\\(x (\\d+)\\)\\s*\\(y (\\d+)\\)`).exec(wm);
if (!dot) { console.error('Level not found on the world map.'); process.exit(1); }
const profile = join(TEST_USERDIR, 'profile1');
rmSync(profile, { recursive: true, force: true }); mkdirSync(profile, { recursive: true });
const savePath = join(profile, `${world}.stsg`);
writeFileSync(savePath, `(supertux-savegame
  (version 2)
  (save
    (title "Isolated test")
    (save-version 2)
    (tux (num_players 1) (bonus "none") (item-pocket "none") (coins 100) (tuxdolls 0) (worldmap-sprite "/images/worldmap/common/tux.sprite") (last-worldmap "") (title-level ""))
    (state
      ("worlds"
        ("/levels/${world}/worldmap.stwm"
          ("main"
            ("levels" ("intro.stl" (perfect #t) (solved #t)))
            ("sprite-changes")
            ("tilemaps")
            ("tux" (back "west") (x ${dot[1]}) (y ${dot[2]}))
          )
          (sector "main")
        )
      )
    )
  )
)
`);

const frames = join(TEST_DIR, 'runs', `${levelId}-scripted`);
rmSync(frames, { recursive: true, force: true }); mkdirSync(frames, { recursive: true });
const userPids = supertuxPids();
const fp0 = userDataFingerprint();
const d = new TestDriver();
const pos = offscreen();
const { pid } = await d.launch(install.exe, `--userdir "${TEST_USERDIR}" --disable-sound --disable-music -w -g 1280x720`, dirname(install.exe), pos.x, pos.y);
setTestPids([pid]);
const run: Record<string, unknown> = { testPid: pid };
const tap = async (vk: number) => { await d.keys([vk]); await sleep(80); await d.keys([], [vk]); await sleep(250); };
const brightness = async () => {
  const p = join(frames, '_probe.png');
  await d.capture(p);
  const img = decodePng(readFileSync(p));
  let s = 0, n = 0;
  for (let i = 0; i < img.data.length; i += 4 * 97) { s += img.data[i] + img.data[i + 1] + img.data[i + 2]; n++; }
  return s / n / 3;
};
try {
  for (let i = 0; i < 60 && !(await d.info()).hwnd; i++) await sleep(250);
  await sleep(4500);
  await tap(VK.enter); await tap(VK.right); await tap(VK.enter); // first-run dialogs: "No" to internet, "No" to update checks
  await sleep(800);
  await tap(VK.enter); // Start Game → world map (Tux on the level's dot)
  await sleep(2500);
  await tap(VK.enter); // enter the level → intro screen
  let started = false;
  for (let i = 0; i < 80 && !started; i++) {
    await sleep(150);
    if ((await brightness()) > 40) started = true;
    else if (i % 10 === 9) await tap(VK.enter);
  }
  if (!started) throw new Error('the level did not start in the test instance');
  // The level's script drives Tux now; frames are only captured (the schedule is a single no-op key-up at the end).
  const durationMs = (pred.length - 1) * STEP_MS + 12_000;
  await d.run([[durationMs, VK.escape, 'u']], process.argv.includes('--perception') ? 400 : 2000, frames);
  for (;;) { await sleep(1000); if ((await d.runStatus()).done) break; }
} catch (e) {
  run.error = String(e);
} finally {
  run.safety = await d.safety();
  await d.kill(); setTestPids([]);
}
await sleep(500);
const fp1 = userDataFingerprint();
const sf = run.safety as Awaited<ReturnType<TestDriver['safety']>> | undefined;
const safety = {
  userProcessesStillRunning: userPids.every((p) => supertuxPids().includes(p)),
  userSavesAndSettingsUnchanged: Object.keys({ ...fp0, ...fp1 }).every((k) => fp0[k] === fp1[k]),
  testNeverForeground: sf?.foregroundOwnedByTest === 0,
  postedKeysNotPhysical: sf?.physicalKeyDownWhilePosting === 0,
};

// ── 3. Ground truth from the test save ─────────────────────────────────────
const saveText = existsSync(savePath) ? readFileSync(savePath, 'utf8') : '';
const completed = new RegExp(`"${levelId}\\.stl"\\s*\\(perfect #[tf]\\)\\s*\\(solved #t\\)`).test(saveText);
const logText = /\(gaa_log "([^"]*)"\)/.exec(saveText)?.[1] ?? '';
type Sample = { step: number; sub: number; x: number; y: number; vx: number; vy: number; bonus: string };
const samples: Sample[] = [];
const restarts: Array<{ x: number; y: number; afterStep: number }> = [];
let ended: { x: number; y: number } | undefined;
for (const rec of logText.split(';').filter(Boolean)) {
  if (rec[0] === 'R') { const [x, y] = rec.slice(1).split(',').map(Number); restarts.push({ x, y, afterStep: samples.at(-1)?.step ?? 0 }); continue; }
  if (rec[0] === 'E') { const [x, y] = rec.slice(1).split(',').map(Number); ended = { x, y }; continue; }
  const [si, x, y, vx, vy, bonus] = rec.split(',');
  const [step, sub] = si.split('.').map(Number);
  samples.push({ step, sub, x: Number(x), y: Number(y), vx: Number(vx), vy: Number(vy), bonus });
}
// Real position at the START of step i (before its action) vs the simulator's position after step i-1 (= pred[i]).
const cmp = samples.filter((q) => q.sub === 0 && pred[q.step]).map((q) => ({
  step: q.step, real: { x: Math.round(q.x), y: Math.round(q.y), vx: Math.round(q.vx), vy: Math.round(q.vy) }, pred: { x: Math.round(pred[q.step].x), y: Math.round(pred[q.step].y) },
  dx: Math.round(q.x - pred[q.step].x), dy: Math.round(q.y - pred[q.step].y), bonus: q.bonus, nextAction: pred[q.step + 1]?.action,
}));
const firstDiv = cmp.find((c) => Math.abs(c.dx) > 32 || Math.abs(c.dy) > 32);
const bonusChanges = samples.filter((q, i) => i > 0 && q.bonus !== samples[i - 1].bonus).map((q) => ({ step: q.step, bonus: q.bonus, atTile: { x: Math.floor(q.x / TILE), y: Math.floor(q.y / TILE) } }));
const realFurthest = Math.max(0, ...samples.map((q) => progressAt(q.x)));
const predDeath = pred.find((p) => p.events.some((e) => e.startsWith('died')));
const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : null);
const early = cmp.filter((c) => !firstDiv || c.step < firstDiv.step);

// ── 4. Perception vs ground truth (optional) ───────────────────────────────
let perceptionCheck: Record<string, unknown> | undefined;
const files = readdirSync(frames).filter((f) => /^\d+\.png$/.test(f)).sort();
if (process.argv.includes('--perception') && samples.length) {
  const perception = new SuperTuxPerception(data);
  const rows: Array<{ ms: number; px: number; py: number; inliers: number }> = [];
  let recognised = 0;
  for (const f of files) {
    const img = decodePng(readFileSync(join(frames, f)));
    const rgb = new Uint8Array(img.width * img.height * 3);
    for (let i = 0, j = 0; i < img.data.length; i += 4, j += 3) { rgb[j] = img.data[i]; rgb[j + 1] = img.data[i + 1]; rgb[j + 2] = img.data[i + 2]; }
    const sc = perception.perceive({ width: img.width, height: img.height, rgb }, levelId);
    if (sc.camera) recognised++;
    if (sc.tux && !sc.tux.coasted && sc.camera) rows.push({ ms: Number(f.slice(0, -4)), px: sc.tux.x, py: sc.tux.y, inliers: sc.camera.inliers });
  }
  // Frame time vs game time: the offset that best matches the perceived positions with the logged trajectory.
  const lastStep = samples.at(-1)!;
  const truthAt = (gameMs: number) => samples[Math.max(0, Math.min(samples.length - 1, Math.round(gameMs / 60)))];
  let best = { off: 0, err: Infinity };
  for (let off = -3000; off <= 3000; off += 50) {
    const e = median(rows.filter((r) => r.ms + off <= (lastStep.step + 1) * STEP_MS).map((r) => Math.hypot(r.px - truthAt(r.ms + off).x, r.py - truthAt(r.ms + off).y)));
    if (e !== null && e < best.err) best = { off, err: e };
  }
  const inRun = rows.filter((r) => r.ms + best.off >= 0 && r.ms + best.off <= (lastStep.step + 1) * STEP_MS);
  const errs = inRun.map((r) => { const t = truthAt(r.ms + best.off); return Math.hypot(r.px - t.x, r.py - t.y); });
  perceptionCheck = {
    framesCaptured: files.length, framesRecognised: recognised, framesWithTuxFound: rows.length, comparedFrames: errs.length, timeOffsetMs: best.off,
    medianErrorPx: median(errs) === null ? null : Math.round(median(errs)!), within16px: Math.round((errs.filter((e) => e <= 16).length / Math.max(1, errs.length)) * 100) / 100,
    within32px: Math.round((errs.filter((e) => e <= 32).length / Math.max(1, errs.length)) * 100) / 100,
    meanCameraInliers: Math.round((rows.reduce((a, r) => a + r.inliers, 0) / Math.max(1, rows.length)) * 100) / 100,
  };
}

const report = {
  kind: 'real-isolated-test', levelId, name: level.name, testedAt: new Date().toISOString(),
  method: (useRoute ? 'the simulator\'s planned route' : 'the simulator policy\'s actions') + ' replayed open-loop in a separate SuperTux process through the game\'s scripting controller (exact 240 ms game-time steps); Tux\'s true position logged by the test level script',
  policyCheckpoint: ckpt.id,
  simulator: { outcome: simOutcome ?? 'timeout', seconds: (pred.length - 1) * STEP_MS / 1000, death: predDeath ? { step: predDeath.step, cause: predDeath.events.find((e) => e.startsWith('died')), atTile: Math.round(predDeath.x / TILE) } : null },
  realGame: {
    completed, furthestProgress: Math.round(realFurthest * 100) / 100, samplesLogged: samples.length,
    deaths: restarts.length, deathAfterStep: restarts[0]?.afterStep ?? null,
    deathTile: restarts[0] ? (() => { const q = samples.filter((z) => z.step <= restarts[0].afterStep).at(-1); return q ? { x: Math.floor(q.x / TILE), y: Math.floor(q.y / TILE) } : null; })() : null,
    powerUps: bonusChanges, endPosition: ended ?? null, ...run,
  },
  comparison: {
    firstDivergence: firstDiv ?? null,
    medianAbsDxBeforeDivergence: median(early.map((c) => Math.abs(c.dx))), medianAbsDyBeforeDivergence: median(early.map((c) => Math.abs(c.dy))),
    stepsCompared: cmp.length,
  },
  perceptionCheck, safety,
  trajectory: cmp,
};
mkdirSync(join(ROOT, 'data', 'reports'), { recursive: true });
writeFileSync(join(ROOT, 'data', 'reports', `real-validation-${levelId}${useRoute ? '-route' : ''}.json`), JSON.stringify(report, null, 2));
if (!process.argv.includes('--keep-frames')) rmSync(frames, { recursive: true, force: true });
const { trajectory, ...summary } = report;
console.log(JSON.stringify(summary, null, 2));
