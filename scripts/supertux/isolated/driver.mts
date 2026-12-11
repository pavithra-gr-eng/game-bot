/**
 * Client for the isolated SuperTux test driver (test-driver.ps1) plus the safety guards shared by the isolated
 * test scripts. The test instance is a SEPARATE SuperTux process with its own user dir under data/isolated-test;
 * the driver only targets that process's window. The user's game, settings and saves are never touched.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { decodePng } from '@gaa/game-integration';

export const ROOT = resolve(import.meta.dirname, '..', '..', '..');
export const TEST_DIR = join(ROOT, 'data', 'isolated-test');
export const TEST_USERDIR = join(TEST_DIR, 'userdir');
/** Process ids of running test instances: the live assistant ignores these windows (never observed as human play). */
export const TEST_PIDS_FILE = join(TEST_DIR, 'test-pids.json');

/** Virtual keys. */
export const VK = { left: 0x25, up: 0x26, right: 0x27, down: 0x28, space: 0x20, ctrl: 0x11, enter: 0x0d, escape: 0x1b };

export class TestDriver {
  private p: ChildProcessWithoutNullStreams;
  private next = 1;
  private waiters = new Map<number, (m: any) => void>();
  readonly ready: Promise<void>;
  constructor() {
    this.p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'test-driver.ps1')], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      // SuperTux on Windows opens its log (console.out/err) in the user dir BEFORE reading --userdir: the environment
      // variable makes even that log go to the test user dir, never into the user's SuperTux folder.
      env: { ...process.env, SUPERTUX2_USER_DIR: TEST_USERDIR },
    });
    let err = '';
    this.p.stderr.on('data', (d) => { err += String(d); });
    this.ready = new Promise((res, rej) => {
      createInterface({ input: this.p.stdout }).on('line', (line) => {
        let m: any; try { m = JSON.parse(line); } catch { return; }
        if (m.id === 0) { res(); return; }
        this.waiters.get(m.id)?.(m); this.waiters.delete(m.id);
      });
      this.p.on('exit', (c) => rej(new Error(`test driver exited ${c} ${err}`)));
    });
  }
  async call<T = any>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.ready;
    const id = this.next++;
    return new Promise<T>((res, rej) => {
      this.waiters.set(id, (m) => (m.ok ? res(m.result) : rej(new Error(m.error))));
      this.p.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
    });
  }
  launch(exe: string, args: string, cwd: string, x: number, y: number) { mkdirSync(TEST_DIR, { recursive: true }); return this.call<{ pid: number }>('launch', { exe, args, cwd, x, y, logDir: TEST_DIR }); }
  info() { return this.call<{ pid: number; alive: boolean; hwnd: number; x: number; y: number; width: number; height: number }>('info'); }
  safety() { return this.call<{ samples: number; foregroundOwnedByTest: number; firstOwnedAt: string; asyncKeyChecks: number; physicalKeyDownWhilePosting: number; foregroundWindows: Record<string, number> }>('safety'); }
  keys(down: number[], up: number[] = []) { return this.call('keys', { down, up }); }
  capture(path: string) { return this.call('capture', { path }); }
  run(schedule: Array<[number, number, 'd' | 'u']>, captureMs: number, outDir: string) {
    return this.call<{ events: number; durationMs: number }>('run', { schedule: schedule.map((e) => e.join(':')).join(';'), captureMs, outDir });
  }
  runStatus() { return this.call<{ done: boolean; sent: number; log: string }>('runStatus'); }
  async kill() { try { await this.call('kill'); } finally { this.p.stdin.end(); } }
}

/** Minimal config for the test user dir: windowed 1280x720 (scale 1), no sound, keeps running without focus. */
export function prepareTestUserdir(): void {
  mkdirSync(TEST_USERDIR, { recursive: true });
  writeFileSync(join(TEST_USERDIR, 'config'), [
    '(supertux-config',
    '  (pause_on_focusloss #f)',
    '  (sound_enabled #f)',
    '  (music_enabled #f)',
    '  (confirmation_dialog #f)',
    '  (do_release_check #f)',
    '  (disable_network #t)',
    '  (transitions_enabled #f)',
    '  (video (fullscreen #f) (window_width 1280) (window_height 720) (window_resizable #f) (vsync 1) (magnification 0))',
    ')', ''].join('\n'));
}

export function setTestPids(pids: number[]): void {
  mkdirSync(TEST_DIR, { recursive: true });
  writeFileSync(TEST_PIDS_FILE, JSON.stringify({ pids, note: 'Isolated automated SuperTux test instances; never observed as human play.' }));
}

/** The user's SuperTux processes (everything except our test instance). */
export function supertuxPids(): number[] {
  return spawnSync('tasklist', ['/FI', 'IMAGENAME eq supertux2.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8' }).stdout
    .split(/\r?\n/).filter((l) => l.includes('supertux2.exe')).map((l) => Number(l.split('","')[1]));
}

/** Fingerprint (path → size + sha1) of every file under the user's SuperTux data folders. */
export function userDataFingerprint(): Record<string, string> {
  const roots = [join(process.env.APPDATA ?? '', 'SuperTux', 'supertux2'), join(ROOT, 'data', 'supertux-player-userdir')];
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const n of readdirSync(d)) {
      const p = join(d, n); const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else if (!/console\.(out|err)$/.test(n)) out[p] = `${s.size}:${createHash('sha1').update(readFileSync(p)).digest('hex').slice(0, 12)}`;
    }
  };
  roots.forEach(walk);
  return out;
}

/** Off-screen spot (left of the whole virtual desktop). */
export function offscreen(): { x: number; y: number } {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -A System.Windows.Forms; $v=[System.Windows.Forms.SystemInformation]::VirtualScreen; "$($v.Left),$($v.Top)"'], { encoding: 'utf8' }).stdout.trim().split(',').map(Number);
  return { x: r[0] - 1400, y: r[1] };
}

/**
 * Play a TEST-ONLY copy of a level in the isolated instance: the copy (placed in the test user dir, which overrides
 * the installed file for that process only) gets `script` appended to its first sector's init-script, optionally with
 * all badguys removed. The test profile's minimal save puts small Tux on the level's world-map dot; menu keys are
 * posted to the test window to enter the level; then nothing is sent while the level script runs for durationMs.
 * Returns the test save's text (the script stores its records in `state`) plus safety checks.
 */
export async function runScriptedLevel(o: {
  exe: string; dataDir: string; levelId: string; world?: string; script: string; durationMs: number;
  removeBadguys?: string[]; framesDir?: string; captureMs?: number;
}): Promise<{ saveText: string; completed: boolean; error?: string; safety: Record<string, boolean>; raw: unknown }> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const world = o.world ?? 'world1';
  prepareTestUserdir();
  rmSync(join(TEST_USERDIR, 'levels'), { recursive: true, force: true });
  const levelCopy = join(TEST_USERDIR, 'levels', world, `${o.levelId}.stl`);
  mkdirSync(dirname(levelCopy), { recursive: true });
  let text = readFileSync(join(o.dataDir, 'levels', world, `${o.levelId}.stl`), 'utf8');
  if (o.removeBadguys?.length) text = removeObjects(text, new Set(o.removeBadguys));
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const first = text.indexOf('(sector'), second = text.indexOf('(sector', first + 1);
  const own = /\(init-script "((?:[^"\\]|\\.)*)"\)/.exec(text.slice(first, second > 0 ? second : undefined));
  text = own
    ? text.slice(0, first) + text.slice(first).replace(own[0], `(init-script "${own[1]} ${esc(o.script)}")`)
    : text.replace(/\(sector(\r?\n)(\s*)\(name "([^"]+)"\)/, (m, nl, ind) => `${m}${nl}${ind}(init-script "${esc(o.script)}")`);
  writeFileSync(levelCopy, text);
  const wm = readFileSync(join(o.dataDir, 'levels', world, 'worldmap.stwm'), 'utf8');
  const dot = new RegExp(`\\(level "${o.levelId}\\.stl"\\)[\\s\\S]*?\\(x (\\d+)\\)\\s*\\(y (\\d+)\\)`).exec(wm);
  if (!dot) throw new Error(`${o.levelId} is not on the ${world} world map`);
  const profile = join(TEST_USERDIR, 'profile1');
  rmSync(profile, { recursive: true, force: true }); mkdirSync(profile, { recursive: true });
  const savePath = join(profile, `${world}.stsg`);
  writeFileSync(savePath, `(supertux-savegame (version 2) (save (title "Isolated test") (save-version 2)
  (tux (num_players 1) (bonus "none") (item-pocket "none") (coins 100) (tuxdolls 0) (worldmap-sprite "/images/worldmap/common/tux.sprite") (last-worldmap "") (title-level ""))
  (state ("worlds" ("/levels/${world}/worldmap.stwm" ("main" ("levels" ("intro.stl" (perfect #t) (solved #t))) ("sprite-changes") ("tilemaps") ("tux" (back "west") (x ${dot[1]}) (y ${dot[2]}))) (sector "main"))))))
`);
  const frames = o.framesDir ?? join(TEST_DIR, 'runs', `${o.levelId}-tmp`);
  rmSync(frames, { recursive: true, force: true }); mkdirSync(frames, { recursive: true });
  const userPids = supertuxPids();
  const fp0 = userDataFingerprint();
  const d = new TestDriver();
  const pos = offscreen();
  const { pid } = await d.launch(o.exe, `--userdir "${TEST_USERDIR}" --disable-sound --disable-music -w -g 1280x720`, dirname(o.exe), pos.x, pos.y);
  setTestPids([pid]);
  const tap = async (vk: number) => { await d.keys([vk]); await sleep(80); await d.keys([], [vk]); await sleep(250); };
  const bright = async () => {
    const p = join(frames, '_probe.png');
    await d.capture(p);
    const img = decodePng(readFileSync(p));
    let s = 0, n = 0;
    for (let i = 0; i < img.data.length; i += 4 * 97) { s += img.data[i] + img.data[i + 1] + img.data[i + 2]; n++; }
    return s / n / 3;
  };
  let error: string | undefined;
  let raw: unknown;
  try {
    for (let i = 0; i < 60 && !(await d.info()).hwnd; i++) await sleep(250);
    await sleep(4500);
    await tap(VK.enter); await tap(VK.right); await tap(VK.enter); // first-run dialogs: "No" (internet), "No" (update checks)
    await sleep(800);
    await tap(VK.enter); // Start Game → world map
    await sleep(2500);
    await tap(VK.enter); // the level → intro screen
    let started = false;
    for (let i = 0; i < 80 && !started; i++) {
      await sleep(150);
      if ((await bright()) > 40) started = true;
      else if (i % 10 === 9) await tap(VK.enter);
    }
    if (!started) throw new Error('the level did not start in the test instance');
    await d.run([[o.durationMs, VK.escape, 'u']], o.captureMs ?? 2000, frames);
    for (;;) { await sleep(1000); if ((await d.runStatus()).done) break; }
  } catch (e) {
    error = String(e);
  } finally {
    raw = await d.safety();
    await d.kill(); setTestPids([]);
  }
  await sleep(500);
  const fp1 = userDataFingerprint();
  const sf = raw as Awaited<ReturnType<TestDriver['safety']>>;
  const saveText = existsSync(savePath) ? readFileSync(savePath, 'utf8') : '';
  return {
    saveText, error, raw,
    completed: new RegExp(`"${o.levelId}\\.stl"\\s*\\(perfect #[tf]\\)\\s*\\(solved #t\\)`).test(saveText),
    safety: {
      userProcessesStillRunning: userPids.every((p) => supertuxPids().includes(p)),
      userSavesAndSettingsUnchanged: Object.keys({ ...fp0, ...fp1 }).every((k) => fp0[k] === fp1[k]),
      testNeverForeground: sf?.foregroundOwnedByTest === 0,
      postedKeysNotPhysical: sf?.physicalKeyDownWhilePosting === 0,
    },
  };
}

/** Remove top-level sector objects of the given types (balanced-parenthesis scan; strings respected). */
export function removeObjects(text: string, types: Set<string>): string {
  let out = '', i = 0;
  while (i < text.length) {
    const m = /\(\s*([a-z_][a-z0-9_-]*)/y;
    m.lastIndex = i;
    const hit = text[i] === '(' ? m.exec(text) : null;
    if (hit && types.has(hit[1])) {
      let depth = 0, j = i, inStr = false;
      for (; j < text.length; j++) {
        const c = text[j];
        if (inStr) { if (c === '\\') j++; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true; else if (c === '(') depth++; else if (c === ')' && --depth === 0) break;
      }
      i = j + 1;
      continue;
    }
    out += text[i++];
  }
  return out;
}
