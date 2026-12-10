// Player mode: one command to play SuperTux with the floating AI assistant.
//   npm run play
// 1. Makes sure the background services run (starts the missing ones, hidden, logs in data/logs):
//    API + AI Brain (:4000), assistant UI (:3000), background human learning, Mastra Studio (:4111).
// 2. Opens SuperTux normally (your own settings; nothing is changed or sent to the game).
// 3. Opens the existing assistant chat (Get Hint, hints every 5 s) in a small window at the top-right,
//    kept on top of the game. The developer dashboard is not opened.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectSuperTux } from '@gaa/game-integration';

const root = resolve(import.meta.dirname, '..');
const logs = join(root, 'data', 'logs');
mkdirSync(logs, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const up = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };

function startHidden(name: string, script: string) {
  const out = openSync(join(logs, `${name}.log`), 'a');
  spawn('npm', ['run', script], { cwd: root, shell: true, detached: true, windowsHide: true, stdio: ['ignore', out, out] }).unref();
  console.log(`  started ${name} (log: data/logs/${name}.log)`);
}
async function waitFor(name: string, url: string, seconds: number) {
  for (let i = 0; i < seconds; i++) { if (await up(url)) return true; await sleep(1000); }
  console.log(`  ${name} is not answering yet (${url}); see data/logs/${name}.log`);
  return false;
}

console.log('Player mode: checking background services…');
if (!(await up('http://localhost:4000/api/health'))) startHidden('api', 'start:server');
if (!(await up('http://localhost:3000/companion'))) startHidden('assistant-ui', 'dev:web');
const learner = await fetch('http://localhost:4000/api/learner').then((r) => r.json()).catch(() => null);
if (!learner?.running) startHidden('learner', 'learner');
if (!(await up('http://localhost:4111/api/agents'))) startHidden('studio', 'studio');
await waitFor('api', 'http://localhost:4000/api/health', 60);
await waitFor('assistant-ui', 'http://localhost:3000/companion', 120);

// SuperTux pauses itself whenever its window loses focus (your config: pause_on_focusloss #t), so clicking or
// typing in the assistant would pause the game. Player mode starts SuperTux with its own user folder
// (SUPERTUX2_USER_DIR): your current config copied fresh each launch with only pause_on_focusloss set to #f, and
// directory junctions to your real profiles and add-ons, so saves and progress go to your own files. Your original
// config file is never written. (Options you change in-game during player mode stay in the player-mode copy.)
const install = detectSuperTux();
if (!install) { console.error('SuperTux is not installed (supertux2.exe not found).'); process.exit(1); }
const playerDir = join(root, 'data', 'supertux-player-userdir');
function preparePlayerUserDir() {
  mkdirSync(playerDir, { recursive: true });
  for (const name of readdirSync(install!.userDataDir)) {
    const src = join(install!.userDataDir, name);
    const dst = join(playerDir, name);
    if (name === 'config' || name.startsWith('console.')) continue;
    if (lstatSync(src).isDirectory()) { if (!existsSync(dst)) symlinkSync(src, dst, 'junction'); }
    else copyFileSync(src, dst);
  }
  const original = readFileSync(join(install!.userDataDir, 'config'), 'utf8');
  const config = /\(pause_on_focusloss #[tf]\)/.test(original)
    ? original.replace(/\(pause_on_focusloss #[tf]\)/, '(pause_on_focusloss #f)')
    : original.replace('(supertux-config', '(supertux-config\n  (pause_on_focusloss #f)');
  writeFileSync(join(playerDir, 'config'), config);
}
const pidFile = join(playerDir, '.player-mode-pid');
const runningPids = spawnSync('tasklist', ['/FI', 'IMAGENAME eq supertux2.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8' }).stdout
  .split(/\r?\n/).filter((l) => l.includes('supertux2.exe')).map((l) => Number(l.split('","')[1]));
const playerPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
if (runningPids.length === 0) {
  preparePlayerUserDir();
  const child = spawn(install.exe, [], { cwd: resolve(install.exe, '..'), detached: true, stdio: 'ignore', env: { ...process.env, SUPERTUX2_USER_DIR: playerDir } });
  child.unref();
  writeFileSync(pidFile, String(child.pid ?? 0));
  console.log('Opened SuperTux in player mode (it keeps running while you use the assistant).');
  await sleep(4000);
} else if (runningPids.includes(playerPid)) {
  console.log('SuperTux is already open in player mode.');
} else {
  console.log('SuperTux is already open, but not in player mode: it will pause whenever you click the assistant.');
  console.log('Close SuperTux and run npm run play again to fix that.');
}

// The assistant chat window: top-right, on top of the game.
const browser = [
  join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
].find((p) => existsSync(p));
const url = 'http://localhost:3000/companion?view=chat';
if (!browser) { console.log(`Open ${url} in a browser for the assistant.`); process.exit(0); }
const W = Number(process.env.ASSISTANT_WIDTH ?? 400);
const H = Number(process.env.ASSISTANT_HEIGHT ?? 640);
const area = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; "$($a.Right) $($a.Top)"'], { encoding: 'utf8' });
const [right, top] = (area.stdout || '1920 0').trim().split(/\s+/).map(Number);
const x = right - W - 10;
const y = top + 10;
const profile = join(root, 'data', 'assistant-window-profile');
mkdirSync(profile, { recursive: true });
spawn(browser, [`--app=${url}`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, `--window-position=${x},${y}`, '--no-first-run', '--no-default-browser-check'], { detached: true, stdio: 'ignore' }).unref();

// Keep it on top and at the top-right (SetWindowPos HWND_TOPMOST, no activation).
const exe = browser.split(/[\\/]/).pop()!.replace(/\.exe$/i, '');
const pin = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class W { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f); }
'@
for ($i = 0; $i -lt 80; $i++) {
  $p = Get-Process ${exe} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*Game AI*' -or $_.MainWindowTitle -like '*companion*' -or $_.MainWindowTitle -like '*localhost:3000*' } | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { [void][W]::SetWindowPos($p.MainWindowHandle, [IntPtr](-1), ${x}, ${y}, ${W}, ${H}, 0x0010); "pinned:" + $p.MainWindowTitle; exit 0 }
  Start-Sleep -Milliseconds 250
}
"not-found"`;
const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', pin], { encoding: 'utf8' });
console.log((r.stdout || '').includes('pinned:') ? 'Assistant open at the top-right, kept on top of the game.' : 'Assistant window opened (could not pin it on top).');
console.log('Have fun! Pick your level in the assistant so it knows where you are. Your play is learned from in the background.');
