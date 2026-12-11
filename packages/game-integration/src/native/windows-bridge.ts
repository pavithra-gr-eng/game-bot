import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AppError } from '@gaa/shared';

/**
 * Thin client for the Windows native bridge (windows-bridge.ps1): a long-running PowerShell helper with
 * window discovery, background window capture (PrintWindow), keyboard-state polling (GetAsyncKeyState, used to
 * OBSERVE the human) and a click-through hint overlay that never takes focus. It cannot send input to any window.
 * Generic: nothing here knows about any particular game.
 */
export interface NativeWindow {
  hwnd: number;
  pid: number;
  title: string;
  className: string;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  foreground: boolean;
}

export interface RgbImage {
  width: number;
  height: number;
  /** Packed RGB, 3 bytes per pixel, row-major. */
  rgb: Buffer;
}

/** The PowerShell helper next to this file; GAA_WINDOWS_BRIDGE_SCRIPT overrides it when this module is bundled elsewhere (Mastra Studio). */
function scriptPath(): string {
  return process.env.GAA_WINDOWS_BRIDGE_SCRIPT || fileURLToPath(new URL('./windows-bridge.ps1', import.meta.url));
}

export class WindowsBridge {
  private proc?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private nextId = 1;
  private waiters = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  static isSupported(): boolean {
    return process.platform === 'win32' && existsSync(scriptPath());
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    if (!WindowsBridge.isSupported()) throw new AppError('The native window bridge is only available on Windows', 'NATIVE_UNSUPPORTED', 501);
    this.ready = new Promise<void>((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath()], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.proc = p;
      const rl = createInterface({ input: p.stdout });
      const startTimer = setTimeout(() => reject(new Error('Native bridge did not start within 30 s')), 30_000);
      let err = '';
      p.stderr.on('data', (d) => { err = (err + String(d)).slice(-2000); });
      rl.on('line', (line) => {
        let m: any;
        try { m = JSON.parse(line); } catch { return; }
        if (m.id === 0 && m.ready) { clearTimeout(startTimer); resolve(); return; }
        const w = this.waiters.get(m.id);
        if (!w) return;
        this.waiters.delete(m.id);
        clearTimeout(w.timer);
        if (m.ok) w.resolve(m.result);
        else w.reject(new Error(String(m.error ?? 'native bridge error')));
      });
      p.on('exit', (code) => {
        clearTimeout(startTimer);
        reject(new Error(`Native bridge exited (${code}) ${err}`));
        for (const w of this.waiters.values()) { clearTimeout(w.timer); w.reject(new Error(`Native bridge exited (${code}) ${err.trim()}`)); }
        this.waiters.clear();
        this.proc = undefined;
        this.ready = undefined;
      });
    });
    // Never keep the Node process alive just for the bridge.
    this.ready.then(() => { this.proc?.unref(); (this.proc?.stdout as any)?.unref?.(); (this.proc?.stderr as any)?.unref?.(); (this.proc?.stdin as any)?.unref?.(); }).catch(() => undefined);
    return this.ready;
  }

  async call<T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    await this.start();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`Native bridge command ${cmd} timed out`)); }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
    });
  }

  listWindows(filter: { pid?: number; title?: string } = {}): Promise<NativeWindow[]> {
    return this.call<NativeWindow[]>('list', { pid: filter.pid ?? 0, title: filter.title ?? '' });
  }
  isAlive(hwnd: number): Promise<boolean> { return this.call<boolean>('alive', { hwnd }); }
  foreground(): Promise<number> { return this.call<number>('foreground'); }
  /** Keep one of the assistant's own windows (the floating chat) on top at this place; never used on the game. */
  pinTopmost(hwnd: number, r: { x: number; y: number; w: number; h: number }): Promise<boolean> { return this.call<boolean>('pin', { hwnd, ...r }); }
  workArea(): Promise<{ x: number; y: number; width: number; height: number }> { return this.call('workArea'); }

  /** Capture a window's client area (also when it is in the background, not when minimized). */
  async capture(hwnd: number, opts: { scale?: number; pngPath?: string } = {}): Promise<RgbImage> {
    const r = await this.call<{ width: number; height: number; rgb: string }>('capture', { hwnd, scale: opts.scale ?? 1, png: opts.pngPath ?? '' }, 20_000);
    return { width: r.width, height: r.height, rgb: Buffer.from(r.rgb, 'base64') };
  }

  /** Which of these virtual keys are physically held right now (observing the human; sends nothing). */
  keysDown(vks: number[]): Promise<number[]> { return this.call<number[]>('keysDown', { vks }); }
  /**
   * Show `text` centred at the top of the screen rectangle (x, y, width) for durationMs, in a topmost overlay that is
   * click-through and never activated: the game keeps keyboard focus and receives no input.
   */
  showOverlay(o: { text: string; x: number; y: number; width: number; durationMs: number }): Promise<boolean> {
    return this.call<boolean>('overlay', { text: o.text, x: o.x, y: o.y, width: o.width, ms: o.durationMs });
  }
  hideOverlay(): Promise<boolean> { return this.call<boolean>('overlayHide'); }

  close(): void {
    if (this.proc) {
      try { this.proc.stdin.end(); } catch { /* ignore */ }
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    this.proc = undefined;
    this.ready = undefined;
  }
}

let shared: WindowsBridge | undefined;
/** Process-wide bridge (one PowerShell helper serves every adapter). */
export function windowsBridge(): WindowsBridge {
  shared ??= new WindowsBridge();
  return shared;
}
process.once('exit', () => shared?.close());

/** Wait until `fn` returns a truthy value or the timeout elapses. */
export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs: number, everyMs = 100): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return undefined;
}

/** Whether a process id is still running. */
export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}
