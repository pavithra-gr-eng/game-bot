/**
 * TEST FIXTURE — a second, structurally different game ("corridor puzzle") implementing the
 * standard GameAdapter contract. Used to prove the Harness/Brain are game-agnostic and that
 * knowledge and learning data are isolated per game.
 */
import { BaseAdapterSupport, type AdapterCapabilities, type GameAdapter, type GameAdapterFactory, type MenuCommand } from '@gaa/game-integration';
import { conflict, type ActionSource, type FrameCapture, type GameManifest, type GameObservation, type InputBinding, type WindowInfo } from '@gaa/shared';
import type { HumanInputSample } from '@gaa/game-integration';

export const CORRIDOR_ID = 'corridor-puzzle';
const LENGTH = 8;
const SPIKE = 4;

export const CORRIDOR_MANIFEST: GameManifest = {
  gameId: CORRIDOR_ID,
  name: 'Corridor Puzzle (test fixture)',
  genre: 'puzzle',
  isMock: true,
  description: 'Walk to the exit; hop over the spike trap.',
  howToStart: 'Press S to start the corridor.',
  controls: [
    { id: 'step', label: 'Step', meaning: 'Move one cell forward', category: 'movement', bindings: [{ device: 'keyboard', key: 'd' }] },
    { id: 'hop', label: 'Hop', meaning: 'Hop two cells forward', category: 'action', bindings: [{ device: 'keyboard', key: 'h' }] },
    { id: 'begin', label: 'Begin', meaning: 'Start the corridor', category: 'menu', bindings: [{ device: 'keyboard', key: 's' }] },
  ],
  actions: [
    { id: 'step', label: 'Step', controlIds: ['step'], description: 'one cell', trainable: true },
    { id: 'hop', label: 'Hop', controlIds: ['hop'], description: 'two cells', trainable: true },
  ],
  levels: [{ id: 'room-1', name: 'Room 1', index: 1, objective: 'Reach the exit', features: ['spike trap'] }],
  objects: [{ type: 'trap', kind: 'hazard', name: 'Spike trap', description: 'Kills on contact.', howToHandle: 'Hop over it.' }],
};

export class CorridorAdapter extends BaseAdapterSupport implements GameAdapter {
  readonly adapterId: string = 'corridor-fixture';
  constructor(readonly gameId: string = CORRIDOR_ID) {
    super();
  }
  private running = false;
  private x = 0;
  private tick = 0;
  private screen: GameObservation['screen'] = 'menu';
  private done = false;
  private outcome: 'success' | 'failure' | undefined;
  protected events: GameObservation['events'] = [];

  getManifest(): GameManifest { return this.gameId === CORRIDOR_ID ? CORRIDOR_MANIFEST : { ...CORRIDOR_MANIFEST, gameId: this.gameId, name: `${CORRIDOR_MANIFEST.name} [${this.gameId}]` }; }
  getCapabilities(): AdapterCapabilities {
    return { headlessSimulation: true, screenshot: true, windowDetection: false, keyboard: true, mouse: false, menuNavigation: true, levelSelection: true, structuredState: true, mock: true, isolation: 'in-process-simulation', trainingExecution: ['headless'], liveControl: false, humanInput: 'ui' };
  }
  getLearningHints() { return { unit: 1, maxStepsPerEpisode: 20 }; }
  async launch() { this.running = true; }
  async shutdown() { this.running = false; }
  isRunning() { return this.running; }
  async detectWindow(): Promise<WindowInfo> { return { found: false }; }
  async captureFrame(): Promise<FrameCapture> {
    const s = [...'.'.repeat(LENGTH)];
    s[SPIKE] = '^';
    s[LENGTH - 1] = 'G';
    s[Math.min(this.x, LENGTH - 1)] = '@';
    return { format: 'text', width: LENGTH, height: 1, data: s.join(''), tick: this.tick };
  }
  protected obs(): GameObservation {
    const ev = this.events;
    this.events = [];
    const playing = this.screen !== 'menu';
    return {
      gameId: this.gameId, tick: this.tick, screen: this.screen, levelId: playing ? 'room-1' : undefined,
      player: playing ? { position: { x: this.x, y: 0 }, velocity: { x: 0, y: 0 }, onGround: true, facing: 'right', alive: this.outcome !== 'failure' } : undefined,
      entities: playing ? [
        { id: 'trap', kind: 'hazard', type: 'trap', position: { x: SPIKE, y: 0 } },
        { id: 'exit', kind: 'goal', type: 'exit', position: { x: LENGTH - 1, y: 0 } },
      ] : [],
      progress: playing ? this.x / (LENGTH - 1) : undefined, events: ev, done: this.done, outcome: this.outcome,
    };
  }
  async observe() { return this.obs(); }
  async performAction(actionId: string, source: ActionSource) {
    this.assertSource(source);
    return this.apply(actionId, source);
  }
  protected apply(actionId: string, source: ActionSource) {
    if (this.screen !== 'playing' || this.done) return this.obs();
    this.tick++;
    this.x += actionId === 'hop' ? 2 : 1;
    if (this.x === SPIKE) {
      this.done = true; this.outcome = 'failure'; this.screen = 'game_over';
      this.events.push({ type: 'player_died', tick: this.tick, cause: 'trap', entityType: 'trap', entityKind: 'hazard' });
    } else if (this.x >= LENGTH - 1) {
      this.x = LENGTH - 1; this.done = true; this.outcome = 'success'; this.screen = 'level_complete';
      this.events.push({ type: 'level_complete', tick: this.tick });
    }
    this.emit({ kind: 'action', actionId, source, tick: this.tick });
    return this.obs();
  }
  async sendInput(_inputs: InputBinding[], _source: ActionSource) {}
  async navigateMenu(cmd: MenuCommand) {
    if (cmd.type === 'start' || cmd.type === 'restart' || cmd.type === 'select_level') {
      this.x = 0; this.done = false; this.outcome = undefined; this.screen = 'playing';
      this.events.push({ type: 'level_started', tick: this.tick });
    }
    return this.obs();
  }
  createTrainingInstance(): GameAdapter { return new CorridorAdapter(this.gameId); }
}

export const corridorFactory: GameAdapterFactory = {
  gameId: CORRIDOR_ID, adapterId: 'corridor-fixture', displayName: 'Corridor (fixture)', isMock: true, create: () => new CorridorAdapter(),
};

/**
 * Fixture for a real-game-like adapter WITHOUT an isolated training instance: training is only possible
 * on the live game and only with explicit permission. AI input is refused while no grant is active.
 */
export const LIVE_ONLY_ID = 'live-only-corridor';
export class LiveOnlyCorridorAdapter extends CorridorAdapter {
  readonly adapterId = 'live-only-fixture';
  granted = false;
  aiActions = 0;
  constructor() {
    super(LIVE_ONLY_ID);
    // No isolated instance exists for this game.
    (this as { createTrainingInstance?: unknown }).createTrainingInstance = undefined;
  }
  getCapabilities(): AdapterCapabilities {
    return { ...super.getCapabilities(), mock: true, isolation: 'none', trainingExecution: ['realtime'], liveControl: true, humanInput: 'ui' };
  }
  setControlPermission(granted: boolean) { this.granted = granted; }
  async performAction(actionId: string, source: ActionSource) {
    if (source === 'ai') {
      if (!this.granted) throw conflict('AI input to the live game requires explicit permission');
      this.aiActions++;
    }
    return super.performAction(actionId, source);
  }
}

/**
 * Fixture for a game the human plays in its own window: the observer must only POLL input and state.
 * `humanPress` simulates the person pressing keys; the game advances by itself only when its window has focus.
 */
export const PASSIVE_ID = 'passive-corridor';
export class PassiveCorridorAdapter extends CorridorAdapter {
  readonly adapterId = 'passive-fixture';
  performActionCalls = 0;
  sendInputCalls = 0;
  private pending: Array<{ actionId: string; focused: boolean }> = [];
  constructor() { super(PASSIVE_ID); }
  getCapabilities(): AdapterCapabilities {
    return { ...super.getCapabilities(), isolation: 'in-process-simulation', humanInput: 'os-polling', liveControl: false };
  }
  getLearningHints() { return { ...super.getLearningHints(), decisionIntervalMs: 5 }; }
  /** The person presses a key; if the game window is focused the game reacts on its own. */
  humanPress(actionId: string, focused = true) { this.pending.push({ actionId, focused }); }
  get pendingCount() { return this.pending.length; }
  async readHumanInput(): Promise<HumanInputSample | null> {
    const p = this.pending.shift();
    if (!p) return null;
    // The key changes the game, but its events are for the next observe() (as with a real game window).
    if (p.focused) this.events.unshift(...this.apply(p.actionId, 'human').events);
    return { actionId: p.actionId, keys: [p.actionId === 'hop' ? 'h' : 'd'], focused: p.focused, at: Date.now() };
  }
  async performAction(actionId: string, source: ActionSource) {
    this.performActionCalls++;
    return super.performAction(actionId, source);
  }
  async sendInput(_i: InputBinding[], _s: ActionSource) { this.sendInputCalls++; }
  createTrainingInstance(): GameAdapter { return new CorridorAdapter(PASSIVE_ID); }
}

export const liveOnlyFactory: GameAdapterFactory = { gameId: LIVE_ONLY_ID, adapterId: 'live-only-fixture', displayName: 'Live-only corridor (fixture)', isMock: true, create: () => new LiveOnlyCorridorAdapter() };
export const passiveFactory: GameAdapterFactory = { gameId: PASSIVE_ID, adapterId: 'passive-fixture', displayName: 'Passive corridor (fixture)', isMock: true, create: () => new PassiveCorridorAdapter() };
