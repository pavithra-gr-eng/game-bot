/**
 * Physics calibration in the isolated test instance: a fixed control sequence (walk, run, release, turn, jumps) is
 * played by the game's scripting controller in a TEST-ONLY copy of Welcome to Antarctica without enemies, and Tux's
 * position and velocity are recorded every frame (64 per second). The same sequence is then run in the simulator and
 * the two trajectories are compared per segment. Output: data/isolated-test/calibration.json
 *
 *   npx tsx scripts/supertux/isolated/calibrate.mts            # real run + comparison
 *   npx tsx scripts/supertux/isolated/calibrate.mts --compare  # compare again with the saved real data (after sim changes)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectSuperTux, SuperTuxData, SuperTuxLevelSim } from '@gaa/game-integration';
import { BADGUYS } from '../../../packages/game-integration/src/adapters/supertux/level';
import { runScriptedLevel, TEST_DIR } from './driver.mts';

const install = detectSuperTux()!;
const data = new SuperTuxData(install.dataDir);
const LEVEL = 'welcome_antarctica';
const OUT = join(TEST_DIR, 'calibration.json');
// [control mask, frames]; mask bits: 1 right, 2 left, 4 jump, 8 action (run).
const SEGMENTS: Array<[string, number, number]> = [
  ['walk right', 1, 64], ['run right', 9, 48], ['release', 0, 48], ['walk right', 1, 40],
  ['jump tap', 4, 1], ['fall', 0, 79], ['jump hold', 4, 45], ['fall', 0, 50],
  ['walk left from rest', 2, 40], ['release', 0, 30],
  ['walking jump right', 5, 40], ['walk right', 1, 10], ['release', 0, 40],
  ['walk left', 2, 30], ['walking jump left', 6, 40], ['release', 0, 40],
  ['run right', 9, 40], ['turn left (skid)', 2, 30], ['release', 0, 30],
  ['run right', 9, 30], ['running jump right', 13, 40], ['run right', 9, 15], ['release', 0, 60],
];
type F = { x: number; y: number; vx: number; vy: number };

let real: F[];
if (process.argv.includes('--compare') && existsSync(OUT)) {
  real = JSON.parse(readFileSync(OUT, 'utf8')).real;
} else {
  const script = [
    'state.gaa_cal <- "";',
    'Tux.use_scripting_controller(true);',
    `local S = [${SEGMENTS.map(([, m, n]) => `[${m},${n}]`).join(',')}];`,
    'local f = 0;',
    'foreach (seg in S) {',
    ' local m = seg[0];',
    ' Tux.do_scripting_controller("right", (m & 1) != 0); Tux.do_scripting_controller("left", (m & 2) != 0);',
    ' Tux.do_scripting_controller("jump", (m & 4) != 0); Tux.do_scripting_controller("action", (m & 8) != 0);',
    ' for (local k = 0; k < seg[1]; k++) {',
    '  state.gaa_cal += Tux.get_x() + "," + Tux.get_y() + "," + Tux.get_velocity_x() + "," + Tux.get_velocity_y() + ";";',
    '  wait(0.01);', // one frame
    '  f++; if (f % 64 == 0) save_state();',
    ' }',
    '}',
    'Tux.do_scripting_controller("right", false); Tux.do_scripting_controller("left", false); Tux.do_scripting_controller("jump", false); Tux.do_scripting_controller("action", false);',
    'state.gaa_cal += "END;"; save_state();',
  ].join(' ');
  const frames = SEGMENTS.reduce((a, s) => a + s[2], 0);
  const r = await runScriptedLevel({ exe: install.exe, dataDir: install.dataDir, levelId: LEVEL, script, durationMs: Math.ceil(frames / 64 * 1000) + 6000, removeBadguys: Object.keys(BADGUYS) });
  const log = /\(gaa_cal "([^"]*)"\)/.exec(r.saveText)?.[1] ?? '';
  real = log.split(';').filter((s) => s && s !== 'END').map((s) => { const [x, y, vx, vy] = s.split(',').map(Number); return { x, y, vx, vy }; });
  console.log(`Real calibration: ${real.length}/${frames} frames logged${log.includes('END') ? '' : ' (incomplete)'}${r.error ? `, error ${r.error}` : ''}; safety ${JSON.stringify(r.safety)}`);
  writeFileSync(OUT, JSON.stringify({ level: LEVEL, segments: SEGMENTS, real, safety: r.safety }, null, 0));
}

// Same sequence in the simulator (one frame per step).
const sim = new SuperTuxLevelSim(LEVEL, data.model(LEVEL), { randomStartProb: 0, stepMs: 1000 / 64, noEnemies: true } as any);
await sim.reset({ seed: 5 });
const simF: F[] = [];
const names = ['idle', 'right', 'left', '', 'jump', 'right_jump', 'left_jump', '', '', 'run_right', '', '', '', 'run_right_jump'];
for (const [, m, n] of SEGMENTS) for (let k = 0; k < n; k++) { const p = sim.position as F; simF.push({ x: p.x, y: p.y, vx: (sim as any).vx, vy: (sim as any).vy }); await sim.step(names[m]); }

let f = 0;
const rows: string[] = [];
for (const [name, , n] of SEGMENTS) {
  const a = f, b = Math.min(f + n, real.length) - 1;
  if (b < a) break;
  const r0 = real[a], r1 = real[b], s0 = simF[a], s1 = simF[b];
  const peak = (arr: F[]) => Math.min(...arr.slice(a, b + 1).map((p) => p.y));
  rows.push(`${name.padEnd(20)} ${String(n).padStart(3)}f  real dx ${(r1.x - r0.x).toFixed(0).padStart(5)} vx ${r0.vx.toFixed(0).padStart(5)}→${r1.vx.toFixed(0).padStart(5)} rise ${(r0.y - peak(real)).toFixed(0).padStart(4)} | sim dx ${(s1.x - s0.x).toFixed(0).padStart(5)} vx ${s0.vx.toFixed(0).padStart(5)}→${s1.vx.toFixed(0).padStart(5)} rise ${(s0.y - peak(simF)).toFixed(0).padStart(4)} | pos err ${(s1.x - r1.x).toFixed(0).padStart(5)},${(s1.y - r1.y).toFixed(0).padStart(4)}`);
  f += n;
}
console.log(rows.join('\n'));
const n = Math.min(real.length, simF.length);
const err = Array.from({ length: n }, (_, i) => Math.hypot(simF[i].x - real[i].x, simF[i].y - real[i].y)).sort((p, q) => p - q);
console.log(`Per-frame position error over ${n} frames: median ${err[Math.floor(n / 2)]?.toFixed(1)} px, 90% ${err[Math.floor(n * 0.9)]?.toFixed(1)} px, max ${err[n - 1]?.toFixed(1)} px`);
