/**
 * DEVELOPMENT MOCK ADAPTER — implements the standard GameAdapter contract over the mock
 * platformer simulation. Clearly labelled as mock everywhere it surfaces (manifest.isMock,
 * capabilities.mock, window title).
 */
import { badRequest, conflict, type ActionSource, type FrameCapture, type GameManifest, type GameObservation, type InputBinding, type WindowInfo } from '@gaa/shared';
import { BaseAdapterSupport } from '../../adapters/base-adapter';
import type { AdapterCapabilities, GameAdapter, GameAdapterFactory, LaunchOptions, LearningHints, MenuCommand, TrainingInstanceOptions } from '../../interfaces/game-adapter';
import { MOCK_LEVELS } from './levels';
import { MOCK_GAME_ID, NO_INPUT, PlatformerSimulation, type SimInput } from './simulation';

const kb = (key: string) => ({ device: 'keyboard' as const, key, kind: 'hold' as const });

export const MOCK_MANIFEST: GameManifest = {
  gameId: MOCK_GAME_ID,
  name: 'Mock Platformer (development)',
  genre: 'platformer',
  isMock: true,
  description:
    'A small tile-based side-scrolling platformer built only for developing and testing the AI platform. ' +
    'It is not a real game integration.',
  howToStart: 'Press Enter on the main menu (or click "Start") to begin Level 1. Use the level selector to jump to another level.',
  controls: [
    { id: 'move_left', label: 'Left', meaning: 'Walk left', category: 'movement', bindings: [kb('ArrowLeft')] },
    { id: 'move_right', label: 'Right', meaning: 'Walk right', category: 'movement', bindings: [kb('ArrowRight')] },
    { id: 'jump', label: 'Jump', meaning: 'Jump up to 2 tiles high; hold a direction to jump forward', category: 'action', bindings: [kb('ArrowUp'), kb('Space')] },
    { id: 'crouch', label: 'Down', meaning: 'While in the air, drop down faster', category: 'action', bindings: [kb('ArrowDown')] },
    { id: 'run', label: 'Run', meaning: 'Hold with a direction to move 2 tiles per step (needed for wide pits)', category: 'action', bindings: [kb('Control')] },
    { id: 'start', label: 'Start', meaning: 'Start the game / continue to the next level', category: 'menu', bindings: [kb('Enter')] },
    { id: 'pause', label: 'Pause', meaning: 'Pause or resume', category: 'menu', bindings: [kb('Escape')] },
    { id: 'restart', label: 'Restart', meaning: 'Restart the current level', category: 'system', bindings: [kb('r')] },
    { id: 'select', label: 'Select', meaning: 'Click a level on the level-select menu', category: 'menu', bindings: [{ device: 'mouse', button: 'left', kind: 'click' }] },
  ],
  actions: [
    { id: 'idle', label: 'Wait', controlIds: [], description: 'Do nothing for one step', trainable: true },
    { id: 'left', label: 'Move left', controlIds: ['move_left'], description: 'Walk one tile left', trainable: true },
    { id: 'right', label: 'Move right', controlIds: ['move_right'], description: 'Walk one tile right', trainable: true },
    { id: 'jump', label: 'Jump', controlIds: ['jump'], description: 'Jump straight up', trainable: true },
    { id: 'right_jump', label: 'Jump right', controlIds: ['move_right', 'jump'], description: 'Jump forward to the right', trainable: true },
    { id: 'left_jump', label: 'Jump left', controlIds: ['move_left', 'jump'], description: 'Jump back to the left', trainable: true },
    { id: 'right_run', label: 'Run right', controlIds: ['move_right', 'run'], description: 'Run two tiles to the right', trainable: true },
    { id: 'right_run_jump', label: 'Running jump right', controlIds: ['move_right', 'run', 'jump'], description: 'Long jump to the right while running', trainable: true },
    { id: 'fast_fall', label: 'Drop', controlIds: ['crouch'], description: 'Drop faster while airborne', trainable: false },
  ],
  levels: MOCK_LEVELS.map((l) => ({ id: l.id, name: l.name, index: l.index, objective: l.objective, description: l.description, length: l.width, features: l.features })),
  objects: [
    { type: 'walker', kind: 'enemy', name: 'Walker', description: 'An enemy that patrols left and right and turns around at walls and ledges.', howToHandle: 'Jump on top of it to defeat it, or jump over it. Touching it from the side costs a life (or your shield).' },
    { type: 'spikes', kind: 'hazard', name: 'Spikes', description: 'Deadly spikes on the floor.', howToHandle: 'Jump over them; walking onto them loses a life (or your shield).' },
    { type: 'pit', kind: 'gap', name: 'Pit', description: 'A bottomless gap in the floor.', howToHandle: 'Jump at the edge. Gaps up to 3 tiles need a normal jump from the last tile; 4-tile pits need a running jump (Ctrl + Right + Jump).' },
    { type: 'brick', kind: 'block', name: 'Brick wall', description: 'Solid brick tiles that block movement.', howToHandle: 'Jump onto or over them; walls up to 2 tiles tall can be climbed with a jump.' },
    { type: 'question_block', kind: 'block', name: 'Question block', description: 'A block that releases a coin when hit from below.', howToHandle: 'Stand under it and jump.' },
    { type: 'coin', kind: 'collectible', name: 'Coin', description: 'Collect for score.' },
    { type: 'shield_orb', kind: 'powerup', name: 'Shield orb', description: 'Protects you from one hit by an enemy or spikes.', howToHandle: 'Walk into it to pick it up.' },
    { type: 'checkpoint', kind: 'checkpoint', name: 'Checkpoint', description: 'After touching it, you respawn here when you lose a life.' },
    { type: 'goal_flag', kind: 'goal', name: 'Goal flag', description: 'Touch it to complete the level.' },
  ],
};

const ACTION_INPUT: Record<string, SimInput> = {
  idle: NO_INPUT,
  left: { ...NO_INPUT, left: true },
  right: { ...NO_INPUT, right: true },
  jump: { ...NO_INPUT, jump: true },
  right_jump: { ...NO_INPUT, right: true, jump: true },
  left_jump: { ...NO_INPUT, left: true, jump: true },
  right_run: { ...NO_INPUT, right: true, run: true },
  right_run_jump: { ...NO_INPUT, right: true, run: true, jump: true },
  fast_fall: { ...NO_INPUT, down: true },
};

export class MockPlatformerAdapter extends BaseAdapterSupport implements GameAdapter {
  readonly adapterId = 'mock-platformer';
  readonly gameId = MOCK_GAME_ID;
  private sim: PlatformerSimulation;
  private running = false;

  constructor(private readonly options: { lives?: number; seed?: number; headless?: boolean } = {}) {
    super();
    this.sim = new PlatformerSimulation(options.lives ?? 3, options.seed ?? 1);
  }

  getManifest(): GameManifest {
    return MOCK_MANIFEST;
  }

  getCapabilities(): AdapterCapabilities {
    return {
      headlessSimulation: true,
      screenshot: true,
      windowDetection: true,
      keyboard: true,
      mouse: true,
      menuNavigation: true,
      levelSelection: true,
      structuredState: true,
      mock: true,
      isolation: 'in-process-simulation',
      trainingExecution: ['headless'],
      liveControl: false,
      humanInput: 'ui',
    };
  }

  getLearningHints(): LearningHints {
    return { unit: 1, maxStepsPerEpisode: 160 };
  }

  async launch(_options?: LaunchOptions): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.sim.setScreen('menu');
    this.emit({ kind: 'lifecycle', state: 'launched' });
  }

  async shutdown(): Promise<void> {
    this.running = false;
    this.emit({ kind: 'lifecycle', state: 'shutdown' });
  }

  isRunning(): boolean {
    return this.running;
  }

  async detectWindow(): Promise<WindowInfo> {
    if (!this.running || this.options.headless) return { found: false, virtual: true };
    return { found: true, virtual: true, title: 'Mock Platformer (virtual window)', bounds: { x: 0, y: 0, width: 960, height: 540 } };
  }

  private ensureRunning(): void {
    if (!this.running) throw conflict('Game is not running. Launch it first.');
  }

  async observe(): Promise<GameObservation> {
    this.ensureRunning();
    return this.collect();
  }

  async captureFrame(): Promise<FrameCapture> {
    this.ensureRunning();
    const text = this.sim.renderText();
    const lines = text.split('\n');
    return { format: 'text', width: Math.max(...lines.map((l) => l.length)), height: lines.length, data: text, tick: this.sim.tick };
  }

  async performAction(actionId: string, source: ActionSource): Promise<GameObservation> {
    this.ensureRunning();
    this.assertSource(source);
    const input = ACTION_INPUT[actionId];
    if (!input) throw badRequest(`Unknown action "${actionId}" for ${this.gameId}`);
    this.sim.step(input);
    this.emit({ kind: 'action', actionId, source, tick: this.sim.tick });
    return this.collect();
  }

  async sendInput(inputs: InputBinding[], source: ActionSource): Promise<void> {
    this.ensureRunning();
    this.assertSource(source);
    const keys = inputs.filter((i) => i.device === 'keyboard' && i.key).map((i) => i.key!);
    this.emitInput(inputs, source, this.sim.tick);
    if (keys.includes('Enter')) {
      await this.navigateMenu({ type: 'start' }, source);
      return;
    }
    if (keys.includes('r')) {
      await this.navigateMenu({ type: 'restart' }, source);
      return;
    }
    const actionId = BaseAdapterSupport.resolveActionFromKeys(MOCK_MANIFEST, keys) ?? 'idle';
    await this.performAction(actionId, source);
  }

  async navigateMenu(command: MenuCommand, _source: ActionSource): Promise<GameObservation> {
    this.ensureRunning();
    switch (command.type) {
      case 'start':
        if (this.sim.screen === 'level_complete') this.sim.nextLevel();
        else if (this.sim.screen === 'game_over') this.sim.restart();
        else if (this.sim.screen !== 'playing') this.sim.start();
        break;
      case 'restart':
        this.sim.restart();
        break;
      case 'select_level':
        if (!MOCK_LEVELS.some((l) => l.id === command.levelId)) throw badRequest(`Unknown level ${command.levelId}`);
        this.sim.lives = this.options.lives ?? 3;
        this.sim.loadLevel(command.levelId, command.seed);
        break;
      case 'pause':
        if (this.sim.screen === 'playing') this.sim.setScreen('paused');
        break;
      case 'resume':
        if (this.sim.screen === 'paused') this.sim.setScreen('playing');
        break;
      case 'main_menu':
        this.sim.setScreen('menu');
        break;
    }
    return this.collect();
  }

  createTrainingInstance(options: TrainingInstanceOptions = {}): GameAdapter {
    return new MockPlatformerAdapter({ lives: options.lives ?? 1, seed: options.seed ?? 1, headless: true });
  }

  private collect(): GameObservation {
    const obs = this.sim.observe(this.gameId);
    for (const event of obs.events) this.emit({ kind: 'game', event });
    return obs;
  }
}

export const mockPlatformerFactory: GameAdapterFactory = {
  gameId: MOCK_GAME_ID,
  adapterId: 'mock-platformer',
  displayName: 'Mock Platformer (development)',
  isMock: true,
  create: () => new MockPlatformerAdapter(),
};
