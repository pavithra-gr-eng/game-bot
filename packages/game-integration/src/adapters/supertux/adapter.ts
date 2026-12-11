import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { conflict, createLogger, type ActionSource, type FrameCapture, type GameEntity, type GameEvent, type GameManifest, type GameObservation, type InputBinding, type WindowInfo } from '@gaa/shared';
import { BaseAdapterSupport } from '../base-adapter';
import type { AdapterCapabilities, GameAdapter, GameAdapterFactory, HumanInputSample, LaunchOptions, LearningHints, MenuCommand } from '../../interfaces/game-adapter';
import { keyToVk } from '../../native/keys';
import { windowsBridge, WindowsBridge, type NativeWindow, type RgbImage } from '../../native/windows-bridge';
import { downscaleRgb, encodePngRgb } from '../../perception/png';
import { actionForControls, controlDefinitions, readKeymap, type SuperTuxControl } from './controls';
import type { SuperTuxInstall } from './install';
import { BADGUYS, terrainObstacles, terrainProfile, TILE, UNSTOMPABLE } from './level';
import { buildManifest, SUPERTUX_GAME_ID, SuperTuxData } from './manifest';
import type { PerceivedScene } from './perception';
import { PerceptionHost } from './perception-host';
import { readSavegame, savegameUserDirs } from './savegame';

const log = createLogger('supertux.adapter');
/** Observation interval while the player plays (one screenshot + perception per tick; slower ticks are skipped). */
export const SUPERTUX_OBSERVE_MS = 150;
/** A captured screenshot is reused for this long (the game view and perception share one capture). */
const CAPTURE_REUSE_MS = 100;
/** While no level is recognised, look for which level is on screen at most this often. */
const IDENTIFY_EVERY_MS = 2500;

/**
 * Process ids of isolated automated SuperTux test instances (data/isolated-test/test-pids.json, found from the working
 * directory upwards, or GAA_ISOLATED_TEST_PIDS_FILE). Their windows are never attached to or learned from as human play.
 */
export function isolatedTestPids(): Set<number> {
  const files = process.env.GAA_ISOLATED_TEST_PIDS_FILE ? [process.env.GAA_ISOLATED_TEST_PIDS_FILE] : [];
  for (let d = process.cwd(), i = 0; i < 6; i++, d = dirname(d)) files.push(join(d, 'data', 'isolated-test', 'test-pids.json'));
  const out = new Set<number>();
  for (const f of files) {
    try { for (const p of JSON.parse(readFileSync(f, 'utf8')).pids ?? []) out.add(Number(p)); } catch { /* none */ }
  }
  return out;
}

export interface SuperTuxAdapterOptions {
  install: SuperTuxInstall;
  bridge?: WindowsBridge;
  /** Only attach to the SuperTux window of this process (diagnostics / tests). */
  attachPid?: number;
}

/**
 * SuperTux adapter for the player's own game. OBSERVATION ONLY:
 * - finds the player's SuperTux window (it never starts, closes, focuses or reconfigures the game);
 * - captures it in the background (PrintWindow) and perceives Tux, enemies, hazards, coins and progress;
 * - recognises which level is on screen by itself (the player can still name it);
 * - reads which game keys the player holds, only while the SuperTux window has focus;
 * - shows hint messages in a click-through overlay on top of the window, which never takes focus.
 * It has no way to send keys or clicks to the game: AI agents cannot play.
 */
export class SuperTuxAdapter extends BaseAdapterSupport implements GameAdapter {
  readonly adapterId = 'supertux';
  readonly gameId = SUPERTUX_GAME_ID;
  private readonly bridge: WindowsBridge;
  private data?: SuperTuxData;
  private manifest?: GameManifest;
  private keymap?: Record<SuperTuxControl, string[]>;
  private perception?: PerceptionHost;
  private window?: NativeWindow;
  private levelContext?: string;
  /** True when the level context came from on-screen recognition (not the player's choice). */
  private levelDetected = false;
  /** Earliest time of the next search for the level on screen (backs off by the last search's duration). */
  private nextIdentifyAt = 0;
  private identifyInflight?: Promise<void>;
  /** Savegame-based level detection (read only): when it was last checked, and the save time last applied. */
  private savegameCheckedAt = 0;
  private savegameAppliedAt = 0;
  private savegameLevel?: string;
  /** Levels SuperTux marked solved at the last read, and completion evidence not yet collected by the observer. */
  private savegameSolved?: Set<string>;
  private completionQueue: GameEvent[] = [];
  private tick = 0;
  private lastScene?: PerceivedScene;
  private live = new LiveEventTracker();
  private lastObservation?: GameObservation;
  private keysSinceRead?: Map<string, SuperTuxControl>;
  private lastCapture?: { at: number; hwnd: number; img: RgbImage };
  private captureInflight?: Promise<RgbImage>;
  /** Screenshots taken (for the observed frame rate). */
  frames = 0;

  constructor(private readonly o: SuperTuxAdapterOptions) {
    super();
    this.bridge = o.bridge ?? windowsBridge();
  }

  private ensureData(): SuperTuxData {
    if (!this.data) {
      this.data = new SuperTuxData(this.o.install.dataDir);
      const km = readKeymap(this.o.install.userDataDir);
      this.keymap = km.keymap;
      this.manifest = buildManifest(this.data, controlDefinitions(km.keymap), { version: this.o.install.version, keymapSource: km.source === 'player-config' ? "the player's SuperTux key map" : 'SuperTux defaults' });
    }
    return this.data;
  }

  getManifest(): GameManifest {
    this.ensureData();
    return this.manifest!;
  }

  getCapabilities(): AdapterCapabilities {
    return {
      headlessSimulation: false, screenshot: true, windowDetection: true, keyboard: false, mouse: false, menuNavigation: false, levelSelection: false,
      structuredState: true, mock: false, isolation: 'none', trainingExecution: [], liveControl: false, humanInput: 'os-polling', overlay: WindowsBridge.isSupported(),
    };
  }

  getLearningHints(): LearningHints {
    // Walking tops out at ~7.2 tiles/s, running at 10 tiles/s.
    return { unit: 1, runSpeed: 8.5, positionTiles: { x: 2, y: 3 }, maxStepsPerEpisode: 1500, decisionIntervalMs: SUPERTUX_OBSERVE_MS };
  }

  // ── Lifecycle (attach only) ─────────────────────────────────────────────
  private async findWindow(): Promise<NativeWindow | undefined> {
    const wins = await this.bridge.listWindows({ title: 'SuperTux' });
    // Isolated automated test instances (scripts/supertux/isolated) are never the player's game: never observe them.
    const test = isolatedTestPids();
    return wins.find((w) => w.className === 'SDL_app' && w.width > 0 && !test.has(w.pid) && (this.o.attachPid === undefined || w.pid === this.o.attachPid));
  }

  /** Attach to the player's running SuperTux. The game is never started from here: the player starts it. */
  async launch(_options?: LaunchOptions): Promise<void> {
    this.ensureData();
    this.window = await this.findWindow();
    if (!this.window) throw conflict('SuperTux is not running. Start SuperTux yourself; the assistant attaches to it automatically.');
  }

  async shutdown(): Promise<void> {
    // The player's game is theirs: it is never closed by the platform.
    this.window = undefined;
    this.perception?.close();
    this.perception = undefined;
    await this.bridge.hideOverlay().catch(() => undefined);
  }

  isRunning(): boolean {
    return !!this.window;
  }

  async detectWindow(): Promise<WindowInfo> {
    this.window = await this.findWindow();
    const w = this.window;
    return w ? { found: true, title: w.title, bounds: { x: w.x, y: w.y, width: w.width, height: w.height }, minimized: w.minimized, focused: w.foreground } : { found: false };
  }

  // ── Perception ───────────────────────────────────────────────────────────
  /** One background capture of the game window, shared by perception and the game view. */
  private async capture(): Promise<RgbImage> {
    const w = this.window ?? (await this.findWindow());
    if (!w) throw conflict('SuperTux is not running');
    const c = this.lastCapture;
    if (c && c.hwnd === w.hwnd && Date.now() - c.at < CAPTURE_REUSE_MS) return c.img;
    if (this.captureInflight) return this.captureInflight;
    this.captureInflight = this.bridge.capture(w.hwnd)
      .then((img) => { this.lastCapture = { at: Date.now(), hwnd: w.hwnd, img }; this.frames++; return img; })
      .finally(() => { this.captureInflight = undefined; });
    return this.captureInflight;
  }

  async captureFrame(): Promise<FrameCapture> {
    const img = await this.capture();
    const small = downscaleRgb(img.width, img.height, img.rgb, img.width > 960 ? 2 : 1);
    return { format: 'png', width: small.width, height: small.height, data: encodePngRgb(small.width, small.height, small.rgb).toString('base64'), tick: this.tick };
  }

  async observe(): Promise<GameObservation> {
    const data = this.ensureData();
    this.tick++;
    const base = { gameId: this.gameId, tick: this.tick, entities: [] as GameEntity[], events: [] as GameEvent[], done: false };
    if (!this.window || !(await this.bridge.isAlive(this.window.hwnd))) {
      this.window = await this.findWindow();
      if (!this.window) return (this.lastObservation = { ...base, screen: 'unknown', note: 'SuperTux is not running' });
    }
    if (this.window.minimized) return (this.lastObservation = { ...base, screen: 'unknown', note: 'SuperTux is minimized' });
    const img = await this.capture();
    this.checkSavegame();
    const perception = this.ensurePerception();
    let scene = this.levelContext ? await perception.perceive(img, this.levelContext) : undefined;
    if (!scene?.recognised && !this.savegameLevel && !this.identifyInflight && Date.now() >= this.nextIdentifyAt) {
      // Not the level we expected (or none yet): find out which level is on screen. This search is slow (seconds),
      // so it runs in the background on the perception thread; observations continue meanwhile and pick up the
      // level once it is found. It backs off so menus and the world map do not keep a CPU core busy.
      const t0 = Date.now();
      const playable = this.getManifest().levels.map((l) => l.id);
      const expected = this.levelContext;
      this.identifyInflight = perception.identifyLevel(img, playable, expected)
        .then((found) => {
          if (found && found.levelId !== this.levelContext && this.levelContext === expected) {
            log.info('Recognised the level on screen', { levelId: found.levelId, inliers: Number(found.camera.inliers.toFixed(2)), ms: Date.now() - t0 });
            this.applyLevel(found.levelId, true);
          }
        })
        .catch((e) => log.warn('Level identification failed', { error: String(e) }))
        .finally(() => { this.identifyInflight = undefined; this.nextIdentifyAt = Date.now() + Math.max(IDENTIFY_EVERY_MS, Date.now() - t0); });
    }
    if (!scene || !this.levelContext) return (this.lastObservation = { ...base, screen: 'unknown', note: 'No SuperTux level on screen (menu, world map or cutscene)' });
    this.lastScene = scene;
    const model = data.model(this.levelContext);
    if (!scene.recognised) {
      return (this.lastObservation = { ...base, screen: 'unknown', levelId: this.levelContext, note: 'The level is not recognised on screen (menu, world map, pause menu or another level)' });
    }
    const entities: GameEntity[] = [];
    const cam = scene.camera!;
    const viewL = cam.x - 15 * TILE, viewR = cam.x + img.width / cam.scale + 15 * TILE;
    const missing = new Set(scene.coinsMissing);
    for (const e of model.entities) {
      if (BADGUYS[e.type] && e.kind !== 'hazard') continue;
      if (e.type === 'coin' && (missing.has(e.id) || this.live.collected.has(e.id))) continue;
      if (e.kind !== 'gap' && (e.px.x < viewL || e.px.x > viewR)) continue;
      const { px: _px, ...rest } = e;
      entities.push(rest);
    }
    for (const en of scene.enemies) {
      entities.push({ id: en.id, kind: BADGUYS[en.type]?.kind ?? 'enemy', type: en.type, position: { x: en.x / TILE, y: en.y / TILE }, behaviour: BADGUYS[en.type]?.behaviour, active: true, stompable: !UNSTOMPABLE.has(en.type) });
    }
    if (scene.tux) entities.push(...terrainObstacles(model, { x: scene.tux.x, y: scene.tux.y, w: 32, h: scene.tux.big ? 62 : 32 }));
    // Keys held around this frame belong to the transition that ends here.
    const k = await this.sampleKeys();
    if (k.focused) this.keysSinceRead = new Map([...(this.keysSinceRead ?? []), ...k.held]);
    const obs = this.live.update(this.gameId, this.levelContext, this.tick, scene, model.goalX ?? (model.widthTiles - 3) * TILE, model.heightTiles * TILE, entities);
    if (scene.tux && obs.screen === 'playing') obs.terrain = terrainProfile(model, { x: scene.tux.x, y: scene.tux.y, w: 32, h: scene.tux.big ? 62 : 32 });
    this.lastObservation = obs;
    for (const e of obs.events) this.emit({ kind: 'game', event: e });
    return obs;
  }

  /**
   * SuperTux saves Tux's world-map position when the player enters a level: a newer save names the level being
   * played. Checked about once a second; only reads the player's savegame.
   */
  private checkSavegame(): void {
    if (Date.now() - this.savegameCheckedAt < 1000) return;
    this.savegameCheckedAt = Date.now();
    const known = new Set(this.getManifest().levels.map((l) => l.id));
    const save = readSavegame(this.ensureData().dataDir, savegameUserDirs(this.o.install.userDataDir), known);
    if (!save) return;
    // Completion evidence: a level SuperTux newly marks as solved. Levels already solved at the first read are
    // reported as backfill (the observer records them only if no completion was recorded for that level yet).
    const solved = new Set(save.solved);
    const backfill = !this.savegameSolved;
    for (const id of solved) {
      if (this.savegameSolved?.has(id)) continue;
      this.completionQueue.push({ type: 'level_complete', tick: this.tick, cause: 'savegame', data: { source: 'savegame', levelId: id, savedAt: new Date(save.savedAt).toISOString(), backfill } });
      if (!backfill) log.info('Level solved (from the SuperTux savegame)', { levelId: id });
    }
    this.savegameSolved = solved;
    if (!save.levelId) return;
    this.savegameLevel = save.levelId;
    if (save.savedAt <= this.savegameAppliedAt) return;
    this.savegameAppliedAt = save.savedAt;
    if (save.levelId !== this.levelContext) {
      log.info('Level entered (from the SuperTux savegame)', { levelId: save.levelId });
      this.applyLevel(save.levelId, true);
    }
  }

  /** Completion evidence from the savegame since the last call (evidence only: never an RL reward). */
  completionEvidence(): GameEvent[] {
    const q = this.completionQueue;
    this.completionQueue = [];
    return q;
  }

  private ensurePerception(): PerceptionHost {
    this.perception ??= new PerceptionHost(this.ensureData());
    return this.perception;
  }

  /** Last raw perception result (for diagnostics). */
  get scene(): PerceivedScene | undefined { return this.lastScene; }

  // ── No control: the player plays ────────────────────────────────────────
  async performAction(_actionId: string, source: ActionSource): Promise<GameObservation> {
    this.assertSource(source);
    throw conflict('The assistant never plays SuperTux: you play it in its own window and your play is observed.');
  }

  async sendInput(_inputs: InputBinding[], source: ActionSource): Promise<void> {
    this.assertSource(source);
    throw conflict('The assistant never sends input to SuperTux.');
  }

  async navigateMenu(command: MenuCommand, source: ActionSource): Promise<GameObservation> {
    this.assertSource(source);
    if (command.type === 'select_level') { this.setLevelContext(command.levelId); return this.observe(); }
    throw conflict('The assistant never presses keys in SuperTux.');
  }

  // ── Hints on top of the game window ──────────────────────────────────────
  /** Show a message at the top of the game window in a click-through overlay that never takes focus. */
  async showMessage(text: string, durationMs = 4500): Promise<boolean> {
    const w = this.window ?? (await this.findWindow());
    if (!w || w.minimized) return false;
    // Position from the live window rectangle (the window may have moved since it was found).
    const fresh = (await this.bridge.listWindows({ pid: w.pid })).find((x) => x.hwnd === w.hwnd) ?? w;
    return this.bridge.showOverlay({ text, x: fresh.x, y: fresh.y, width: fresh.width, durationMs });
  }

  // ── Human input observation ──────────────────────────────────────────────
  /** Keys of the game's controls currently held by the player, only while the SuperTux window has focus. */
  private async sampleKeys(): Promise<{ focused: boolean; held: Map<string, SuperTuxControl> }> {
    const held = new Map<string, SuperTuxControl>();
    if (!this.window) return { focused: false, held };
    const focused = (await this.bridge.foreground()) === this.window.hwnd;
    if (!focused) return { focused, held };
    const km = this.keymap ?? readKeymap(this.o.install.userDataDir).keymap;
    const byVk = new Map<number, { control: SuperTuxControl; key: string }>();
    for (const c of ['left', 'right', 'up', 'down', 'jump', 'action'] as SuperTuxControl[]) for (const k of km[c]) { const vk = keyToVk(k); if (vk !== undefined) byVk.set(vk, { control: c, key: k }); }
    for (const vk of await this.bridge.keysDown([...byVk.keys()])) { const m = byVk.get(vk)!; held.set(m.key, m.control); }
    return { focused, held };
  }

  /**
   * The player's input since the previous read. Keys are sampled after each perception pass and again now, and the
   * union labels the transition (a perception pass takes a few hundred ms, so one sample alone misses short presses).
   */
  async readHumanInput(): Promise<HumanInputSample | null> {
    if (!this.window) return null;
    const now = await this.sampleKeys();
    const held = new Map([...(this.keysSinceRead ?? []), ...now.held]);
    this.keysSinceRead = undefined;
    if (!now.focused) return { actionId: 'idle', keys: [], focused: false, at: Date.now() };
    return { actionId: actionForControls(new Set(held.values())), keys: [...held.keys()], focused: true, at: Date.now() };
  }

  /** The player names the level they are playing (overrides on-screen recognition until another level is seen). */
  setLevelContext(levelId: string | undefined): void {
    this.applyLevel(levelId, false);
  }

  private applyLevel(levelId: string | undefined, detected: boolean): void {
    if (levelId && !this.ensureData().level(levelId)) throw conflict(`Unknown SuperTux level ${levelId}`);
    if (levelId === this.levelContext) { this.levelDetected = detected; return; }
    this.levelContext = levelId;
    this.levelDetected = detected;
    this.live = new LiveEventTracker();
    this.perception?.resetTracking();
  }

  get currentLevel(): string | undefined { return this.levelContext; }
  get currentLevelDetected(): boolean { return this.levelDetected; }
}

/** Derives live-game events from successive perceived scenes (no game internals are available). */
class LiveEventTracker {
  collected = new Set<string>();
  private velocity = { x: 0, y: 0 };
  private prevTux?: { x: number; y: number; at: number };
  private dead = false;

  update(gameId: string, levelId: string, tick: number, scene: PerceivedScene, goalX: number, bottom: number, entities: GameEntity[]): GameObservation {
    const events: GameEvent[] = [];
    const tux = scene.tux;
    for (const id of scene.coinsMissing) {
      if (this.collected.has(id)) continue;
      // Only count coins that vanished close to Tux (not ones hidden behind other sprites).
      const coin = /^coin_(\d+)_(\d+)$/.exec(id);
      if (tux && coin && Math.abs(Number(coin[1]) * TILE - tux.x) < 64 && Math.abs(Number(coin[2]) * TILE - tux.y) < 96) {
        this.collected.add(id);
        events.push({ type: 'coin_collected', tick, entityKind: 'collectible', entityType: 'coin', entityId: id });
      }
    }
    let died = false;
    let complete = false;
    if (tux) {
      if (this.prevTux && tux.x < this.prevTux.x - 6 * TILE) {
        // Tux jumped far back: the level restarted (after a death) at its start or a checkpoint.
        events.push({ type: 'level_started', tick });
        this.dead = false;
      }
      died = !this.dead && (tux.action === 'gameover' || tux.y > bottom - TILE);
      // Completion only after Tux was seen approaching the goal (a single far-off detection is not enough).
      complete = !died && tux.x >= goalX && !!this.prevTux && this.prevTux.x > goalX - 20 * TILE;
      if (died) { this.dead = true; events.push({ type: 'player_died', tick, cause: tux.y > bottom - TILE ? 'fell into a pit' : 'unknown', entityKind: tux.y > bottom - TILE ? 'gap' : undefined }); }
      if (complete) events.push({ type: 'level_complete', tick });
      if (this.prevTux && tux.x > this.prevTux.x + 1) events.push({ type: 'progress', tick, value: (tux.x - this.prevTux.x) / TILE });
      // Velocity (tiles/s) estimated from Tux's movement since the previous frame (perception cannot measure it).
      const dt = this.prevTux ? (Date.now() - this.prevTux.at) / 1000 : 0;
      this.velocity = this.prevTux && dt > 0.05 && dt < 3 ? { x: (tux.x - this.prevTux.x) / TILE / dt, y: (tux.y - this.prevTux.y) / TILE / dt } : { x: 0, y: 0 };
      this.prevTux = { x: tux.x, y: tux.y, at: Date.now() };
    }
    const playing = !!tux && !died && !complete && !this.dead;
    return {
      gameId, tick, levelId,
      screen: died || (this.dead && !playing) ? 'game_over' : complete ? 'level_complete' : tux ? 'playing' : 'unknown',
      player: tux ? {
        position: { x: tux.x / TILE, y: tux.y / TILE }, velocity: this.velocity, onGround: !/jump|fall/.test(tux.action), facing: /left/.test(tux.action) ? 'left' : 'right',
        powered: tux.big, alive: !died,
      } : undefined,
      entities,
      progress: tux ? Math.max(0, Math.min(1, tux.x / goalX)) : undefined,
      events,
      done: died || complete,
      outcome: died ? 'failure' : complete ? 'success' : undefined,
    };
  }
}


/** Factory for the registry. */
export function supertuxFactory(install: SuperTuxInstall): GameAdapterFactory {
  return {
    gameId: SUPERTUX_GAME_ID, adapterId: 'supertux', displayName: `SuperTux${install.version ? ` ${install.version}` : ''}`, isMock: false,
    create: () => new SuperTuxAdapter({ install }),
  };
}

export { WindowsBridge };
