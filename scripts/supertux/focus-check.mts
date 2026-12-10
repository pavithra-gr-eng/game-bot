// Focus check: does SuperTux keep running while the assistant window has focus?
// Two separate test copies of SuperTux (own temp user folders, small window; the player's game is not touched)
// start straight into a level from the command line, so no key is ever sent. Focus is moved to the assistant
// window (window activation only), then the test game's frames are compared over time:
// changing frames = running, identical frames = paused.
//   A: the player-mode config written by `npm run play` (pause_on_focusloss #f)
//   B: control, the same config with the player's original setting (pause_on_focusloss #t)
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectSuperTux, windowsBridge } from '@gaa/game-integration';

const root = resolve(import.meta.dirname, '../..');
const install = detectSuperTux()!;
const bridge = windowsBridge();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const playerConfig = readFileSync(join(root, 'data', 'supertux-player-userdir', 'config'), 'utf8');
const level = join(install.dataDir, 'levels', 'world1', 'welcome_antarctica.stl');
const activate = (target: string | number) => spawnSync('powershell.exe', ['-NoProfile', '-Command', `$w = New-Object -ComObject WScript.Shell; $w.AppActivate(${typeof target === 'number' ? target : `'${target}'`})`], { encoding: 'utf8' }).stdout.trim();

async function run(label: string, config: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gaa-focus-'));
  // Same config, but a small window so the test does not cover the screen (does not affect pausing).
  writeFileSync(join(dir, 'config'), config.replace(/\(fullscreen #t\)/, '(fullscreen #f)').replace(/\(window_width \d+\)/, '(window_width 640)').replace(/\(window_height \d+\)/, '(window_height 400)'));
  const child = spawn(install.exe, [level], { cwd: resolve(install.exe, '..'), env: { ...process.env, SUPERTUX2_USER_DIR: dir }, stdio: 'ignore' });
  try {
    let win;
    for (let i = 0; i < 60 && !win; i++) { await sleep(250); win = (await bridge.listWindows({ pid: child.pid })).find((w) => w.className === 'SDL_app' && w.width > 100); }
    if (!win) return console.log(`${label}: window did not appear`);
    await sleep(5000); // level loads; title card fades
    activate(child.pid!); // the game has focus first...
    await sleep(1200);
    const fg1 = await bridge.foreground();
    activate('Game AI Harness'); // ...then the assistant takes it
    await sleep(1500);
    const fg2 = await bridge.foreground();
    const frames = [];
    for (let i = 0; i < 4; i++) { frames.push(await bridge.capture(win.hwnd, { scale: 0.5 })); await sleep(500); }
    let changed = 0;
    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1]!.rgb, b = frames[i]!.rgb;
      let diff = 0;
      for (let k = 0; k < a.length; k += 3) if (Math.abs(a[k]! - b[k]!) + Math.abs(a[k + 1]! - b[k + 1]!) + Math.abs(a[k + 2]! - b[k + 2]!) > 30) diff++;
      changed += diff / (a.length / 3);
    }
    const pct = (changed / (frames.length - 1)) * 100;
    console.log(`${label}: game focused first=${fg1 === win.hwnd}; assistant focused during capture=${fg2 !== win.hwnd}; pixels changing between frames: ${pct.toFixed(2)}% -> ${pct > 0.2 ? 'RUNNING' : 'PAUSED (frozen)'}`);
  } finally {
    child.kill();
    await sleep(800);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  }
}

try {
  await run('A player-mode config (pause_on_focusloss #f)', playerConfig);
  await run('B original setting   (pause_on_focusloss #t)', playerConfig.replace('(pause_on_focusloss #f)', '(pause_on_focusloss #t)'));
} finally {
  bridge.close();
}
