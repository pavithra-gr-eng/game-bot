// Player assistant window: a small always-on-top desktop window beside the game.
// It is the smallest desktop shell possible without new dependencies: Microsoft Edge (or Chrome) in app mode
// (no tabs or address bar, its own profile) showing the API server's /assistant page, then pinned on top with
// the Win32 SetWindowPos(HWND_TOPMOST) call. It never touches the game window and sends no input to it.
// Usage: npm run assistant   (env: ASSISTANT_URL, default http://localhost:4000/assistant)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const url = process.env.ASSISTANT_URL ?? 'http://localhost:4000/assistant';
const width = Number(process.env.ASSISTANT_WIDTH ?? 420);
const height = Number(process.env.ASSISTANT_HEIGHT ?? 760);

try {
  const r = await fetch(new URL('/api/health', url));
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
} catch (e) {
  console.error(`The assistant server is not reachable at ${url} (${e.message}). Start it first: npm run start:server`);
  process.exit(1);
}

const candidates = [
  join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
];
const browser = candidates.find((p) => existsSync(p));
if (!browser) { console.error('Microsoft Edge or Google Chrome is needed for the assistant window. Or open ' + url + ' in any browser.'); process.exit(1); }

// Right edge of the primary screen.
const screen = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; "$($a.Width) $($a.Height)"'], { encoding: 'utf8' });
const [sw, sh] = (screen.stdout || '1920 1040').trim().split(/\s+/).map(Number);
const profile = join(root, 'data', 'assistant-window-profile');
mkdirSync(profile, { recursive: true });
spawn(browser, [
  `--app=${url}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
  `--window-position=${Math.max(0, sw - width - 8)},${Math.max(0, Math.round((sh - height) / 2))}`,
  '--no-first-run', '--no-default-browser-check', '--disable-features=Translate',
], { detached: true, stdio: 'ignore' }).unref();

// Pin it on top (it stays a normal window: it can be moved, resized, minimised and closed).
const pin = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class W { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f); }
'@
$name = [IO.Path]::GetFileNameWithoutExtension('${browser.replace(/'/g, "''")}')
for ($i = 0; $i -lt 60; $i++) {
  $p = Get-Process $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*assistant*' -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if ($p) { [void][W]::SetWindowPos($p.MainWindowHandle, [IntPtr](-1), 0, 0, 0, 0, 0x0013); "pinned:" + $p.MainWindowTitle; exit 0 }
  Start-Sleep -Milliseconds 250
}
"not-found"; exit 1`;
const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', pin], { encoding: 'utf8' });
const out = (r.stdout || '').trim();
if (out.startsWith('pinned:')) console.log(`Assistant window open and kept on top (${out.slice(7)}). Close it any time; your game is not affected.`);
else console.log('Assistant window opened, but it could not be pinned on top. It works as a normal window.');
