import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { conflict, createLogger, newId, type ActionSource, type FrameCapture, type GameEntity, type GameEvent, type GameManifest, type GameObservation, type InputBinding, type WindowInfo } from '@gaa/shared';
import { BaseAdapterSupport } from '../base-adapter';
import type { AdapterCapabilities, GameAdapter, GameAdapterFactory, HumanInputSample, LaunchOptions, LearningHints, MenuCommand, TrainingInstanceOptions } from '../../interfaces/game-adapter';
import { keyToVk } from '../../native/keys';
import { windowsBridge, WindowsBridge, type NativeWindow } from '../../native/windows-bridge';
import { downscaleRgb, encodePngRgb } from '../../perception/png';
import { actionForControls, controlDefinitions, readKeymap, type SuperTuxControl } from './controls';
import { SuperTuxTrainingInstance } from './instance';
import type { SuperTuxInstall } from './install';
import { BADGUYS, terrainObstacles, TILE } from './level';
import { buildManifest, SUPERTUX_GAME_ID, SuperTuxData } from './manifest';
import { SuperTuxPerception, type PerceivedScene } from './perception';

const log = createLogger('supertux.adapter');
/** Game seconds per decision (training instances and live AI control use the same interval). */
export const SUPERTUX_DECISION_SECONDS = 0.1;
/** Process ids of isolated training instances: never mistaken for the player's game window. */
const trainingInstances = new Set<SuperTuxTrainingInstance>();
const trainingPids = () => new Set([...trainingInstances].map((i) => i.processId).filter((p): p is number => p !== undefined));

export interface SuperTuxAdapterOptions {
  install: SuperTuxInstall;
  bridge?: WindowsBridge;
  /** Fallback directory for training instances when the Harness does not provide one. */
  workDir?: string;
  /** Only attach to the SuperTux window of this process (diagnostics / tests). */
  attachPid?: number;
}

/**
 * SuperTux adapter for the player's LIVE game.
 * - Observation only by default: window detection, background screenshots, screenshot perception, and
 *   polling of the human's keys while the SuperTux window has focus (readHumanInput).
 * - It never sends input to the live game unless the Harness granted control permission.
 * - AI training/evaluation run in separate, isolated SuperTux processes (createTrainingInstance).
 */
export class SuperTuxAdapter extends BaseAdapterSupport implements GameAdapter {
  readonly adapterId = 'supertux';
  readonly gameId = SUPERTUX_GAME_ID;
  private readonly bridge: WindowsBridge;
  private data?: SuperTuxData;
  private manifest?: GameManifest;
  private keymap?: Record<SuperTuxControl, string[]>;
  private perception?: SuperTuxPerception;
  private window?: NativeWindow;
  private controlGranted = false;
  private levelContext?: string;
  private tick = 0;
  private lastScene?: PerceivedScene;
  private live = new LiveEventTracker();
  private lastObservation?: GameObservation;
  private keysSinceRead?: Map<string, SuperTuxControl>;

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
      headlessSimulation: false, screenshot: true, windowDetection: true, keyboard: true, mouse: true, menuNavigation: true, levelSelection: true,
      structuredState: true, mock: false, isolation: 'separate-process', trainingExecution: ['frame-step', 'accelerated', 'realtime'],
      liveControl: true, humanInput: 'os-polling',
    };
  }

  getLearningHints(): LearningHints {
    return {
      unit: 1, maxStepsPerEpisode: 1500, decisionIntervalMs: SUPERTUX_DECISION_SECONDS * 1000,
      // Evaluating human learning needs real SuperTux episodes in an isolated process: keep it occasional.
      humanEvaluationInterval: 5, humanEvaluationEpisodes: 3,
    };
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────
  private async findWindow(): Promise<NativeWindow | undefined> {
    const wins = await this.bridge.listWindows({ title: 'SuperTux' });
    const exclude = trainingPids();
    return wins.find((w) => w.className === 'SDL_app' && !exclude.has(w.pid) && w.width > 0 && (this.o.attachPid === undefined || w.pid === this.o.attachPid));
  }

  /** Attach to the player's running SuperTux, or start it normally (their own profile) if it is not running. */
  async launch(options?: LaunchOptions): Promise<void> {
    this.ensureData();
    this.window = await this.findWindow();
    if (this.window) return;
    // Background learning only ever attaches to the player's own game; it never starts SuperTux.
    if (options?.attachOnly) throw conflict('SuperTux is not running (attach-only: the game is never started from here)');
    log.info("Starting the player's SuperTux", { exe: this.o.install.exe });
    const child = spawn(this.o.install.exe, [], { cwd: dirname(this.o.install.exe), detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    for (let i = 0; i < 60 && !this.window; i++) {
      await new Promise((r) => setTimeout(r, 250));
      this.window = await this.findWindow();
    }
    if (!this.window) throw conflict('SuperTux was started but its window did not appear');
  }

  async shutdown(): Promise<void> {
    // The player's game is theirs: it is never closed by the platform.
    this.window = undefined;
  }

  isRunning(): boolean {
    return !!this.window;
  }

  async detectWindow(): Promise<WindowInfo> {
    this.window = await this.findWindow();
    const w = this.window;
    return w ? { found: true, title: w.title, bounds: { x: w.x, y: w.y, width: w.width, height: w.height } } : { found: false };
  }

  // ── Perception ───────────────────────────────────────────────────────────
  async captureFrame(): Promise<FrameCapture> {
    const w = this.window ?? (await this.findWindow());
    if (!w) throw conflict('SuperTux is not running');
    const img = await this.bridge.capture(w.hwnd);
    const small = downscaleRgb(img.width, img.height, img.rgb, img.width > 960 ? 2 : 1);
    return { format: 'png', width: small.width, height: small.height, data: encodePngRgb(small.width, small.height, small.rgb).toString('base64'), tick: this.tick };
  }

  async observe(): Promise<GameObservation> {
    const data = this.ensureData();
    this.tick++;
    const base = { gameId: this.gameId, tick: this.tick, entities: [] as GameEntity[], events: [] as GameEvent[], done: false };
    if (!this.window || !(await this.bridge.isAlive(this.window.hwnd))) {
      this.window = await this.findWindow();
      if (!this.window) return (this.lastObservation = { ...base, screen: 'unknown' });
    }
    if (this.window.minimized) return (this.lastObservation = { ...base, screen: 'unknown' });
    if (!this.levelContext) return (this.lastObservation = { ...base, screen: 'unknown' });
    const img = await this.bridge.capture(this.window.hwnd);
    const scene = this.ensurePerception().perceive(img, this.levelContext);
    this.lastScene = scene;
    const model = data.model(this.levelContext);
    if (!scene.recognised) {
      // Not the level we expect on screen: menu, world map, pause menu or another level.
      return (this.lastObservation = { ...base, screen: 'unknown', levelId: this.levelContext });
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
      entities.push({ id: en.id, kind: BADGUYS[en.type]?.kind ?? 'enemy', type: en.type, position: { x: en.x / TILE, y: en.y / TILE }, behaviour: BADGUYS[en.type]?.behaviour, active: true });
    }
    if (scene.tux) entities.push(...terrainObstacles(model, { x: scene.tux.x, y: scene.tux.y, w: 32, h: scene.tux.big ? 62 : 32 }));
    // Keys held around this frame belong to the transition that ends here.
    const k = await this.sampleKeys();
    if (k.focused) this.keysSinceRead = new Map([...(this.keysSinceRead ?? []), ...k.held]);
    const obs = this.live.update(this.gameId, this.levelContext, this.tick, scene, model.goalX ?? (model.widthTiles - 3) * TILE, model.heightTiles * TILE, entities);
    this.lastObservation = obs;
    for (const e of obs.events) this.emit({ kind: 'game', event: e });
    return obs;
  }

  private ensurePerception(): SuperTuxPerception {
    this.perception ??= new SuperTuxPerception(this.ensureData());
    return this.perception;
  }

  /** Last raw perception result (for diagnostics / UI overlays). */
  get scene(): PerceivedScene | undefined { return this.lastScene; }

  // ── Control (permission-gated) ──────────────────────────────────────────
  private requireControl(what: string): NativeWindow {
    if (!this.controlGranted) throw conflict(`Refusing to ${what}: you have not granted permission to control your SuperTux game.`);
    if (!this.window) throw conflict('SuperTux is not running');
    return this.window;
  }

  private keysForControls(ids: string[]): number[] {
    const km = this.keymap ?? readKeymap(this.o.install.userDataDir).keymap;
    return ids.flatMap((id) => (km[id as SuperTuxControl] ?? []).slice(0, 1)).map((k) => keyToVk(k)).filter((v): v is number => v !== undefined);
  }

  async performAction(actionId: string, source: ActionSource): Promise<GameObservation> {
    this.assertSource(source);
    if (source === 'human') throw conflict('You play SuperTux in its own window; your inputs there are observed automatically.');
    const w = this.requireControl('send AI input');
    const action = this.getManifest().actions.find((a) => a.id === actionId);
    if (!action) throw conflict(`Unknown action ${actionId}`);
    const vks = this.keysForControls(action.controlIds);
    for (const vk of vks) await this.bridge.postKey(w.hwnd, vk, true);
    await new Promise((r) => setTimeout(r, SUPERTUX_DECISION_SECONDS * 1000));
    for (const vk of vks) await this.bridge.postKey(w.hwnd, vk, false);
    this.emit({ kind: 'action', actionId, source, tick: this.tick });
    return this.observe();
  }

  async sendInput(inputs: InputBinding[], source: ActionSource): Promise<void> {
    this.assertSource(source);
    const w = this.requireControl('send input');
    for (const i of inputs) {
      if (i.device === 'keyboard' && i.key) {
        const vk = keyToVk(i.key);
        if (vk === undefined) continue;
        if (i.kind !== 'release') await this.bridge.postKey(w.hwnd, vk, true);
        if (i.kind !== 'press' && i.kind !== 'hold') { await new Promise((r) => setTimeout(r, 60)); await this.bridge.postKey(w.hwnd, vk, false); }
      } else if (i.device === 'mouse' && i.position) {
        await this.bridge.postClick(w.hwnd, i.position.x, i.position.y, i.button === 'right');
      }
    }
    this.emitInput(inputs, source, this.tick);
  }

  async navigateMenu(command: MenuCommand, source: ActionSource): Promise<GameObservation> {
    this.assertSource(source);
    if (command.type === 'select_level') {
      // Choosing the level tells perception what to look for; the player enters it in the game window.
      this.setLevelContext(command.levelId);
      return this.observe();
    }
    if (!this.controlGranted) return this.observe(); // never press keys in the player's game without permission
    const key = command.type === 'pause' || command.type === 'resume' || command.type === 'main_menu' ? 'Escape' : 'Enter';
    await this.sendInput([{ device: 'keyboard', key, kind: 'click' }], source);
    return this.observe();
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

  setControlPermission(granted: boolean): void {
    this.controlGranted = granted;
    log.info(granted ? 'Live control permission granted' : 'Live control permission revoked');
  }

  setLevelContext(levelId: string | undefined): void {
    if (levelId && !this.ensureData().level(levelId)) throw conflict(`Unknown SuperTux level ${levelId}`);
    this.levelContext = levelId;
    this.live = new LiveEventTracker();
    this.perception?.resetTracking();
  }

  get currentLevel(): string | undefined { return this.levelContext; }

  // ── Isolated training ────────────────────────────────────────────────────
  createTrainingInstance(options: TrainingInstanceOptions = {}): GameAdapter {
    const data = this.ensureData();
    const inst = new SuperTuxTrainingInstance({
      install: this.o.install, data, manifest: this.getManifest(), capabilities: this.getCapabilities(),
      workDir: options.workDir ?? this.o.workDir ?? join(tmpdir(), 'gaa-supertux-instances'),
      instanceId: options.instanceId ?? newId('stx'), execution: options.execution ?? { mode: 'frame-step' },
      decisionSeconds: SUPERTUX_DECISION_SECONDS,
    });
    // Keep the instance's window out of live-game detection.
    trainingInstances.add(inst);
    const origShutdown = inst.shutdown.bind(inst);
    inst.shutdown = async () => { try { await origShutdown(); } finally { trainingInstances.delete(inst); } };
    return inst;
  }
}

/** Derives live-game events from successive perceived scenes (no game internals are available). */
class LiveEventTracker {
  collected = new Set<string>();
  private prevTux?: { x: number; y: number };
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
      this.prevTux = { x: tux.x, y: tux.y };
    }
    const playing = !!tux && !died && !complete && !this.dead;
    return {
      gameId, tick, levelId,
      screen: died || (this.dead && !playing) ? 'game_over' : complete ? 'level_complete' : tux ? 'playing' : 'unknown',
      player: tux ? {
        position: { x: tux.x / TILE, y: tux.y / TILE }, velocity: { x: 0, y: 0 }, onGround: !/jump|fall/.test(tux.action), facing: /left/.test(tux.action) ? 'left' : 'right',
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
export function supertuxFactory(install: SuperTuxInstall, opts: { workDir?: string } = {}): GameAdapterFactory {
  return {
    gameId: SUPERTUX_GAME_ID, adapterId: 'supertux', displayName: `SuperTux${install.version ? ` ${install.version}` : ''}`, isMock: false,
    create: () => new SuperTuxAdapter({ install, workDir: opts.workDir }),
  };
}

export { WindowsBridge };
