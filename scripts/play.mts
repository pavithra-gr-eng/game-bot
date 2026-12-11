// Player mode: one command to play SuperTux with the AI assistant.
//   npm run play
// 1. Makes sure the background services run (starts the missing ones, hidden, logs in data/logs):
//    API + Harness (:4000, it also observes your game and learns from your play), the web page (:3000) and
//    Mastra Studio (:4111).
// 2. Opens SuperTux in player mode (see below; nothing is ever sent to the game).
// 3. Opens the player page (Active Agents, chat, game view, RL status). Hints appear on top of the game window.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectSuperTux, windowsBridge } from '@gaa/game-integration';

const root = resolve(import.meta.dirname, '..');
const logs = join(root, 'data', 'logs');
mkdirSync(logs, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const up = async (url: string) => { try { return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok; } catch { return false; } };

function startHidden(name: string, script: string) {
  // A hidden console that the service and all its child processes share, so no console window ever pops up.
  const log = join(logs, `${name}.log`);
  const ps = `Start-Process -WindowStyle Hidden -WorkingDirectory '${root}' -FilePath cmd.exe -ArgumentList '/c npm run ${script} >> "${log}" 2>&1'`;
  spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
  console.log(`  started ${name} (log: data/logs/${name}.log)`);
}
async function waitFor(name: string, url: string, seconds: number) {
  for (let i = 0; i < seconds; i++) { if (await up(url)) return true; await sleep(1000); }
  console.log(`  ${name} is not answering yet (${url}); see data/logs/${name}.log`);
  return false;
}

console.log('Player mode: checking background services…');
if (!(await up('http://localhost:4000/api/health'))) startHidden('api', 'start:server');
if (!(await up('http://localhost:3000/'))) startHidden('web', 'dev:web');
if (process.env.PLAY_STUDIO !== '0' && !(await up('http://localhost:4111/api/agents'))) startHidden('studio', 'studio');
await waitFor('api', 'http://localhost:4000/api/health', 60);
await waitFor('web', 'http://localhost:3000/', 120);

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
  if (!install!.userDataDir) {
    // SuperTux was never started with your own profile: player mode starts from its defaults (only the focus setting differs).
    if (!existsSync(join(playerDir, 'config'))) writeFileSync(join(playerDir, 'config'), '(supertux-config\n  (pause_on_focusloss #f)\n)\n');
    else writeFileSync(join(playerDir, 'config'), readFileSync(join(playerDir, 'config'), 'utf8').replace(/\(pause_on_focusloss #[tf]\)/, '(pause_on_focusloss #f)'));
    return;
  }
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

// The player page: Active Agents, chat, game view and RL status (hints themselves appear on the game window).
const browser = [
  join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
].find((p) => existsSync(p));
const url = 'http://localhost:3000/';
if (!browser) { console.log(`Open ${url} in a browser for the assistant.`); process.exit(0); }
const profile = join(root, 'data', 'assistant-window-profile');
mkdirSync(profile, { recursive: true });
if (process.env.PLAY_MAIN_WINDOW !== '0') spawn(browser, [`--app=${url}`, `--user-data-dir=${profile}`, '--window-size=1280,860', '--no-first-run', '--no-default-browser-check'], { detached: true, stdio: 'ignore' }).unref();

// Floating chat: a small window kept on top beside the SuperTux window (it never touches the game window).
const bridge = windowsBridge();
const game = (await bridge.listWindows({ title: 'SuperTux' }).catch(() => [])).find((w) => w.className === 'SDL_app' && w.width > 0);
const area = await bridge.workArea().catch(() => ({ x: 0, y: 0, width: 1920, height: 1080 }));
const W = 320;
const H = game ? Math.min(game.height, area.height) : Math.min(720, area.height);
const X = game && game.x + game.width + W <= area.x + area.width ? game.x + game.width : area.x + area.width - W;
const Y = game ? Math.max(area.y, game.y) : area.y;
spawn(browser, [`--app=${url}chat`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, `--window-position=${X},${Y}`, '--no-first-run', '--no-default-browser-check'], { detached: true, stdio: 'ignore' }).unref();
let chatWin;
for (let i = 0; i < 40 && !chatWin; i++) {
  await sleep(250);
  chatWin = (await bridge.listWindows({ title: 'SuperTux Buddy Chat' }).catch(() => []))[0];
}
// Edge may still move its new window while the page loads: pin it a few times.
if (chatWin) for (const wait of [0, 800, 2000, 4000]) { await sleep(wait); await bridge.pinTopmost(chatWin.hwnd, { x: X, y: Y, w: W, h: H }).catch(() => false); }
console.log(`Assistant page opened (${url}) and the floating chat is beside the game. Have fun!`);

// Developer page: Mastra Studio (agents, workflows, runs, Knowledge). It can take a while to bundle on first start.
if (process.env.PLAY_STUDIO !== '0') {
  const studioUrl = 'http://localhost:4111/';
  let studioUp = false;
  for (let i = 0; i < 90 && !(studioUp = await up(`${studioUrl}api/agents`)); i++) await sleep(1000);
  if (studioUp) {
    spawn(browser, [`--app=${studioUrl}`, `--user-data-dir=${profile}`, '--window-size=1280,860', '--no-first-run', '--no-default-browser-check'], { detached: true, stdio: 'ignore' }).unref();
    console.log(`Developer page opened: Mastra Studio (${studioUrl}).`);
  } else console.log(`Mastra Studio is still starting; open ${studioUrl} when it is ready (log: data/logs/studio.log).`);
}
process.exit(0);
