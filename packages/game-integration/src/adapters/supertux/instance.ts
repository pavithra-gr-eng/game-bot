import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError, badRequest, conflict, createLogger, type ActionSource, type FrameCapture, type GameManifest, type GameObservation, type InputBinding, type WindowInfo } from '@gaa/shared';
import { BaseAdapterSupport } from '../base-adapter';
import type { AdapterCapabilities, ExecutionMode, GameAdapter, MenuCommand } from '../../interfaces/game-adapter';
import { processAlive, waitFor, windowsBridge, type WindowsBridge } from '../../native/windows-bridge';
import { keyToVk } from '../../native/keys';
import { downscaleRgb, encodePngRgb } from '../../perception/png';
import { bridgeScript, inputFile } from './bridge-script';
import type { SuperTuxControl } from './controls';
import type { SuperTuxInstall } from './install';
import { instrumentLevel } from './level';
import type { SuperTuxData } from './manifest';
import { bool, children, child, head, parseSExpr, prop, setProp, num, writeSExpr, type SList } from './sexpr';
import { TelemetryTracker, telemetryFromSavegame, type Telemetry } from './telemetry';

export interface SuperTuxInstanceOptions {
  install: SuperTuxInstall;
  data: SuperTuxData;
  manifest: GameManifest;
  capabilities: AdapterCapabilities;
  /** Directory under which this instance creates its private SuperTux user directory. */
  workDir: string;
  instanceId: string;
  execution: { mode: ExecutionMode; speed?: number };
  /** Game seconds per decision. */
  decisionSeconds: number;
  geometry?: { width: number; height: number };
  bridge?: WindowsBridge;
}

/** Speeds (game speed while executing a decision / while waiting for the next one) per execution mode. */
export function speedsFor(mode: ExecutionMode, speed?: number): { speed: number; idleSpeed: number } {
  switch (mode) {
    case 'frame-step': return { speed: 1, idleSpeed: 0.05 };
    case 'accelerated': { const s = Math.min(4, Math.max(1, speed ?? 2)); return { speed: s, idleSpeed: s }; }
    case 'realtime': return { speed: 1, idleSpeed: 1 };
    default: throw badRequest(`SuperTux training does not support execution mode "${mode}"`);
  }
}

const log = createLogger('supertux.instance');
const SAVEGAME = join('profile1', 'world1.stsg');

/**
 * An ISOLATED SuperTux process for AI training and evaluation.
 *
 * - Its own user directory (config copy, save game, level copies) under the Harness data directory; the
 *   player's SuperTux profile, saves and level files are never touched.
 * - Launched without activation (it never takes keyboard focus). Keys (menu navigation only) are posted
 *   to this instance's own window handle, never as global input.
 * - Gameplay actions and state go through the Squirrel bridge in the level copy (file channel), so the
 *   player's live game can never receive AI input from here.
 * All actions on this instance are AI actions; human input is refused.
 */
export class SuperTuxTrainingInstance extends BaseAdapterSupport implements GameAdapter {
  readonly adapterId = 'supertux-training-instance';
  readonly gameId: string;
  private readonly dir: string;
  private readonly bridge: WindowsBridge;
  private readonly speeds: { speed: number; idleSpeed: number };
  private pid?: number;
  private hwnd?: number;
  private levelId?: string;
  private tracker?: TelemetryTracker;
  private seq = 0;
  private cmdSeq = 0;
  private life = 0;
  private last?: Telemetry;
  private lastObs?: GameObservation;
  private episodeOver = false;
  private launchedAt = 0;
  stats = { decisions: 0, episodes: 0, launches: 0, decisionMs: 0 };

  constructor(private readonly o: SuperTuxInstanceOptions) {
    super();
    this.gameId = o.manifest.gameId;
    this.dir = join(o.workDir, o.instanceId.replace(/[^a-zA-Z0-9_.-]/g, '_'));
    this.bridge = o.bridge ?? windowsBridge();
    this.speeds = speedsFor(o.execution.mode, o.execution.speed);
  }

  get userDir(): string { return this.dir; }
  get processId(): number | undefined { return this.pid; }

  getManifest(): GameManifest { return this.o.manifest; }
  getCapabilities(): AdapterCapabilities { return { ...this.o.capabilities, liveControl: false, humanInput: 'none' }; }

  async launch(): Promise<void> {
    // The process is started when a level is selected (one level per process, see navigateMenu).
  }

  isRunning(): boolean {
    return !!this.pid && processAlive(this.pid);
  }

  async detectWindow(): Promise<WindowInfo> {
    if (!this.hwnd || !this.isRunning()) return { found: false };
    const w = (await this.bridge.listWindows({ pid: this.pid })).find((x) => x.hwnd === this.hwnd);
    return w ? { found: true, title: `${w.title} (isolated training instance)`, bounds: { x: w.x, y: w.y, width: w.width, height: w.height } } : { found: false };
  }

  async observe(): Promise<GameObservation> {
    return this.lastObs ?? { gameId: this.gameId, tick: 0, screen: 'menu', entities: [], events: [], done: false };
  }

  async captureFrame(): Promise<FrameCapture> {
    if (!this.hwnd) throw conflict('The training instance has no window yet');
    const img = await this.bridge.capture(this.hwnd);
    const small = downscaleRgb(img.width, img.height, img.rgb, 2);
    return { format: 'png', width: small.width, height: small.height, data: encodePngRgb(small.width, small.height, small.rgb).toString('base64'), tick: this.lastObs?.tick ?? 0 };
  }

  /** Full-resolution capture (perception evaluation). */
  async captureRaw() {
    if (!this.hwnd) throw conflict('The training instance has no window yet');
    return this.bridge.capture(this.hwnd);
  }

  /** Latest raw telemetry (ground truth for perception accuracy measurements). */
  get telemetry(): Telemetry | undefined { return this.last; }

  async sendInput(_inputs: InputBinding[], _source: ActionSource): Promise<void> {
    throw badRequest('Raw input is not used by the training instance; actions go through the bridge');
  }

  async navigateMenu(command: MenuCommand, source: ActionSource): Promise<GameObservation> {
    this.assertSource(source);
    if (source !== 'ai') throw conflict('The isolated training instance only accepts AI actions');
    switch (command.type) {
      case 'select_level': return this.startEpisode(command.levelId);
      case 'start':
      case 'restart': return this.startEpisode(this.levelId ?? this.o.data.levels[0].id);
      case 'pause':
      case 'resume':
      case 'main_menu': return this.observe();
    }
  }

  async performAction(actionId: string, source: ActionSource): Promise<GameObservation> {
    this.assertSource(source);
    if (source !== 'ai') throw conflict('The isolated training instance only accepts AI actions');
    if (!this.tracker || !this.isRunning()) throw conflict('No level is running in the training instance');
    if (this.episodeOver) return this.lastObs!;
    const action = this.o.manifest.actions.find((a) => a.id === actionId);
    if (!action) throw badRequest(`Unknown action ${actionId}`);
    const t0 = Date.now();
    const seq = ++this.seq;
    this.writeInput({ seq, keys: action.controlIds });
    const timeout = Math.max(4000, (this.o.decisionSeconds / this.speeds.speed) * 1000 * 20);
    const t = await this.waitTelemetry((x) => x.life !== this.life || x.ack >= seq, timeout);
    if (!t) throw new AppError('SuperTux training instance stopped responding', 'INSTANCE_TIMEOUT', 504);
    const restarted = t.life !== this.life;
    if (restarted) {
      // The level restarted during the decision: Tux died (pit / enemy) and the game respawned him.
      this.life = t.life;
      const obs = this.tracker.observe(this.last ?? t, { died: true });
      this.pending = t;
      return this.finishStep(obs, t0);
    }
    const obs = this.tracker.observe(t);
    this.last = t;
    return this.finishStep(obs, t0);
  }

  /** Telemetry of a new life seen while finishing an episode (used as the next episode's start). */
  private pending?: Telemetry;

  private finishStep(obs: GameObservation, t0: number): GameObservation {
    this.stats.decisions++;
    this.stats.decisionMs += Date.now() - t0;
    if (obs.done) this.episodeOver = true;
    this.lastObs = obs;
    for (const e of obs.events) this.emit({ kind: 'game', event: e });
    this.emit({ kind: 'action', actionId: 'ai', source: 'ai', tick: obs.tick });
    return obs;
  }

  /** Start (or restart) an episode of a level from its beginning. */
  private async startEpisode(levelId: string): Promise<GameObservation> {
    const entry = this.o.data.level(levelId);
    if (!entry) throw badRequest(`Unknown SuperTux level ${levelId}`);
    if (this.levelId !== levelId || !this.isRunning()) {
      await this.shutdownProcess();
      try {
        await this.start(levelId);
      } catch (e) {
        // One retry with a fresh process (menu timing can occasionally miss on a cold start).
        log.warn('Training instance start failed; retrying once', { error: e instanceof Error ? e.message : String(e) });
        await this.shutdownProcess();
        await this.start(levelId);
      }
    } else {
      let t = this.pending;
      this.pending = undefined;
      if (!t || t.life === this.life && t.ack !== -1) {
        const dying = this.last?.action === 'gameover';
        if (!dying) this.command('kill');
        t = await this.waitTelemetry((x) => x.life > this.life && x.ack === -1, 20_000);
      }
      if (!t) throw new AppError('SuperTux training instance did not restart the level', 'INSTANCE_TIMEOUT', 504);
      this.life = t.life;
      this.last = t;
    }
    await this.ensureRunning();
    this.tracker!.reset();
    this.episodeOver = false;
    this.stats.episodes++;
    this.lastObs = this.tracker!.observe(this.last!);
    this.lastObs.events.unshift({ type: 'level_started', tick: this.lastObs.tick });
    return this.lastObs;
  }

  /**
   * The level intro screen ("level name / best statistics") holds the game before gameplay starts, while the
   * level script has already published its first record. Probe with an idle decision; if the script does not
   * acknowledge it, dismiss the intro by posting Enter to this instance's own window and probe again.
   */
  private async ensureRunning(): Promise<void> {
    const enter = keyToVk('Enter')!;
    for (let attempt = 0; attempt < 12; attempt++) {
      const seq = ++this.seq;
      this.writeInput({ seq, keys: [] });
      const t = await this.waitTelemetry((x) => x.life !== this.life || x.ack >= seq, attempt === 0 ? 700 : 1200);
      if (t && t.life === this.life) {
        this.last = t;
        return;
      }
      if (t && t.life !== this.life) {
        // Restarted meanwhile (e.g. died instantly); adopt the new life and probe again.
        this.life = t.life;
        this.last = t;
        continue;
      }
      if (this.hwnd) {
        await this.bridge.postKey(this.hwnd, enter, true);
        await sleep(60);
        await this.bridge.postKey(this.hwnd, enter, false);
      }
    }
    throw new AppError('The SuperTux training instance level did not start running', 'INSTANCE_START_FAILED', 500);
  }

  private badguyNames: string[] = [];

  private prepare(levelId: string): void {
    const entry = this.o.data.level(levelId)!;
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(join(this.dir, 'gaa'), { recursive: true });
    mkdirSync(join(this.dir, 'levels', 'world1'), { recursive: true });
    writeFileSync(join(this.dir, 'config'), isolatedConfig(this.o.install.userDataDir, this.o.geometry ?? { width: 800, height: 480 }));
    // Level copy with the bridge (stable badguy names, no checkpoints, no end sequence).
    const src = readFileSync(join(this.o.data.dataDir, entry.relPath), 'utf8');
    const lvl = instrumentLevel(src, bridgeScript, { removeCheckpoints: true, removeEndSequence: true });
    writeFileSync(join(this.dir, entry.relPath), lvl.text);
    this.badguyNames = lvl.badguyNames;
    // World map copy: no auto-playing intro, spawn on the target level's dot (Enter starts it).
    writeFileSync(join(this.dir, entry.worldmap), patchWorldmap(readFileSync(join(this.o.data.dataDir, entry.worldmap), 'utf8'), entry.file));
    this.seq = 0;
    this.cmdSeq = 0;
    this.writeInput({ seq: 0, keys: [] });
  }

  private async start(levelId: string): Promise<void> {
    const model = this.o.data.model(levelId);
    this.prepare(levelId);
    const g = this.o.geometry ?? { width: 800, height: 480 };
    const args = `--window --geometry ${g.width}x${g.height} --disable-sound --disable-music`;
    this.launchedAt = Date.now();
    this.pid = await this.bridge.launch(this.o.install.exe, args, this.dir, { SUPERTUX2_USER_DIR: this.dir });
    this.stats.launches++;
    log.info('Isolated SuperTux instance launched', { pid: this.pid, levelId, dir: this.dir, mode: this.o.execution.mode });
    const win = await waitFor(async () => (await this.bridge.listWindows({ pid: this.pid })).find((w) => w.width > 0), 30_000, 200);
    if (!win) {
      await this.shutdownProcess();
      throw new AppError('The SuperTux training instance did not open a window', 'INSTANCE_START_FAILED', 500);
    }
    this.hwnd = win.hwnd;
    // Title → Start Game → world → world map (spawned on the level) → Enter starts the level.
    // Keys are posted to this instance's window only; the level script's first telemetry ends the sequence.
    const enter = keyToVk('Enter')!;
    let t: Telemetry | undefined;
    for (let i = 0; i < 30 && !t; i++) {
      await this.bridge.postKey(this.hwnd, enter, true);
      await sleep(60);
      await this.bridge.postKey(this.hwnd, enter, false);
      t = await this.waitTelemetry((x) => x.ack === -1, 1500);
    }
    if (!t) {
      const shot = await this.debugShot('startup-failure');
      await this.shutdownProcess();
      throw new AppError(`The SuperTux training instance did not reach the level${shot ? ` (screenshot: ${shot})` : ''}`, 'INSTANCE_START_FAILED', 500);
    }
    this.levelId = levelId;
    this.life = t.life;
    this.last = t;
    this.pending = undefined;
    this.tracker = new TelemetryTracker(this.gameId, levelId, { ...model, badguyNames: this.badguyNames });
    log.info('Training instance in level', { levelId, startupMs: Date.now() - this.launchedAt });
  }

  /** Save a screenshot of this instance next to its directory (diagnostics only). */
  private async debugShot(name: string): Promise<string | undefined> {
    if (!this.hwnd) return undefined;
    try {
      const img = await this.bridge.capture(this.hwnd);
      const file = `${this.dir}-${name}.png`;
      writeFileSync(file, encodePngRgb(img.width, img.height, img.rgb));
      return file;
    } catch {
      return undefined;
    }
  }

  private writeInput(p: { seq: number; keys: readonly string[]; cmd?: string }): void {
    const file = join(this.dir, 'gaa', 'in.nut');
    const tmp = `${file}.tmp`;
    const text = inputFile({ seq: p.seq, keys: p.keys as SuperTuxControl[], dt: this.o.decisionSeconds, ...this.speeds, cmd: p.cmd, cmdSeq: this.cmdSeq });
    writeFileSync(tmp, text);
    // The game re-reads this file every frame; on Windows it may be open at the moment we replace it.
    for (let i = 0; i < 40; i++) {
      try { renameSync(tmp, file); return; } catch { blockMs(1); }
    }
    writeFileSync(file, text);
  }

  private command(cmd: 'kill'): void {
    this.cmdSeq++;
    this.writeInput({ seq: this.seq, keys: [], cmd });
  }

  private async waitTelemetry(pred: (t: Telemetry) => boolean, timeoutMs: number): Promise<Telemetry | undefined> {
    const file = join(this.dir, SAVEGAME);
    const end = Date.now() + timeoutMs;
    let lastRaw = '';
    while (Date.now() < end) {
      if (this.pid && !processAlive(this.pid)) throw new AppError('The SuperTux training instance exited', 'INSTANCE_EXITED', 500);
      if (existsSync(file)) {
        let raw = '';
        try { raw = readFileSync(file, 'utf8'); } catch { /* being written */ }
        if (raw && raw !== lastRaw) {
          lastRaw = raw;
          const t = telemetryFromSavegame(raw);
          if (t && pred(t)) return t;
        }
      }
      await sleep(3);
    }
    return undefined;
  }

  private async shutdownProcess(): Promise<void> {
    const pid = this.pid;
    this.pid = undefined;
    this.hwnd = undefined;
    this.tracker = undefined;
    this.levelId = undefined;
    if (pid && processAlive(pid)) {
      try { process.kill(pid); } catch { /* already gone */ }
      await waitFor(async () => !processAlive(pid), 5000, 50);
    }
  }

  async shutdown(): Promise<void> {
    await this.shutdownProcess();
    try { rmSync(this.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); } catch (err) { log.warn("Could not remove the instance directory", { dir: this.dir, error: String(err) }); }
    log.info('Training instance shut down', { stats: this.stats });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const blocker = new Int32Array(new SharedArrayBuffer(4));
const blockMs = (ms: number) => Atomics.wait(blocker, 0, 0, ms);

/** Copy of the player's config for an isolated instance: no pause on focus loss, no transitions, no sound. */
export function isolatedConfig(playerUserDir: string | undefined, geometry: { width: number; height: number }): string {
  let root: SList | undefined;
  if (playerUserDir) {
    try {
      root = parseSExpr(readFileSync(join(playerUserDir, 'config'), 'utf8')).find((e) => e.t === 'list' && head(e) === 'supertux-config') as SList | undefined;
    } catch { /* fall back to a minimal config */ }
  }
  root ??= parseSExpr('(supertux-config)')[0] as SList;
  setProp(root, 'pause_on_focusloss', bool(false));
  setProp(root, 'transitions_enabled', bool(false));
  setProp(root, 'confirmation_dialog', bool(false));
  setProp(root, 'show_fps', bool(false));
  setProp(root, 'developer', bool(false));
  setProp(root, 'do_release_check', bool(false));
  setProp(root, 'disable_network', bool(true));
  setProp(root, 'custom_title_levels', bool(false));
  const video = child(root, 'video');
  if (video) {
    setProp(video, 'fullscreen', bool(false));
    setProp(video, 'window_width', num(geometry.width));
    setProp(video, 'window_height', num(geometry.height));
    setProp(video, 'window_resizable', bool(false));
    setProp(video, 'magnification', num(1));
    setProp(video, 'vsync', num(0));
  }
  const audio = child(root, 'audio');
  if (audio) {
    setProp(audio, 'sound_enabled', bool(false));
    setProp(audio, 'music_enabled', bool(false));
  }
  return writeSExpr([root]);
}

/** World map copy: disable auto-play dots and put the spawn point on the target level. */
export function patchWorldmap(src: string, levelFile: string): string {
  const wm = parseSExpr(src);
  const root = wm.find((e) => e.t === 'list') as SList;
  const sector = children(root, 'sector')[0];
  let target: SList | undefined;
  for (const o of sector.items) {
    if (o.t !== 'list' || head(o) !== 'level') continue;
    if (prop(o, 'auto-play') === true) setProp(o, 'auto-play', bool(false));
    if (prop(o, 'level') === levelFile) target = o;
  }
  if (!target) throw new Error(`Level ${levelFile} is not on the world map`);
  for (const sp of children(sector, 'worldmap-spawnpoint')) {
    if (prop(sp, 'name') === 'main') {
      setProp(sp, 'x', num(Number(prop(target, 'x'))));
      setProp(sp, 'y', num(Number(prop(target, 'y'))));
    }
  }
  return writeSExpr(wm);
}
