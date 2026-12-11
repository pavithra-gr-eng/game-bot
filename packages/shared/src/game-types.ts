/**
 * Game-agnostic types shared by the integration layer, the Harness and the AI Brain.
 * No game is hardcoded here: every game describes itself through a GameManifest
 * and reports its state as a GameObservation built from these generic shapes.
 */

/** Who produced an action. AI-generated actions must never be recorded as human actions. */
export type ActionSource = 'human' | 'ai';

export type ControlCategory = 'movement' | 'action' | 'menu' | 'system' | 'camera';

/** A raw input binding the adapter knows how to send to the game. */
export interface InputBinding {
  device: 'keyboard' | 'mouse';
  /** Keyboard key name (e.g. "ArrowLeft", "Space", "Control") or mouse button ("left"). */
  key?: string;
  button?: 'left' | 'right' | 'middle';
  /** For mouse movement / clicks at a position. */
  position?: { x: number; y: number };
  kind?: 'press' | 'hold' | 'release' | 'click' | 'move';
}

/** A control as provided by the game adapter (never hardcoded in Harness/Brain). */
export interface ControlDefinition {
  id: string;
  label: string;
  /** Human meaning of the control inside this game. */
  meaning: string;
  category: ControlCategory;
  bindings: InputBinding[];
}

/**
 * An action the RL agent may choose. It can combine controls (e.g. right+jump).
 * Defined by the adapter so the action space stays game-specific but Harness/Brain stay generic.
 */
export interface GameActionDefinition {
  id: string;
  label: string;
  controlIds: string[];
  description: string;
  /** Whether RL may choose this action during gameplay. Menu/system actions are normally false. */
  trainable: boolean;
}

export type EntityKind =
  | 'player'
  | 'enemy'
  | 'obstacle'
  | 'gap'
  | 'platform'
  | 'collectible'
  | 'powerup'
  | 'block'
  | 'interactive'
  | 'checkpoint'
  | 'goal'
  | 'hazard';

export interface Vec2 {
  x: number;
  y: number;
}

export interface GameEntity {
  id: string;
  kind: EntityKind;
  /** Game-specific type, e.g. "walker", "spike", "coin". */
  type: string;
  position: Vec2;
  size?: { w: number; h: number };
  velocity?: Vec2;
  /** Free-form behaviour description reported by the adapter, e.g. "patrols left-right". */
  behaviour?: string;
  active?: boolean;
  /** Enemy can be defeated by jumping on it (false: jump over or avoid it). */
  stompable?: boolean;
}

export interface PlayerState {
  position: Vec2;
  velocity: Vec2;
  onGround: boolean;
  facing: 'left' | 'right';
  lives?: number;
  powered?: boolean;
  alive: boolean;
}

export type GameEventType =
  | 'game_started'
  | 'level_started'
  | 'level_complete'
  | 'player_died'
  | 'checkpoint_reached'
  | 'coin_collected'
  | 'collectible_collected'
  | 'powerup_collected'
  | 'enemy_defeated'
  | 'enemy_encountered'
  | 'block_hit'
  | 'progress'
  | 'menu_opened'
  | 'game_over'
  | 'custom';

export interface GameEvent {
  type: GameEventType;
  tick: number;
  /** Entity involved (enemy that killed the player, coin collected, ...). */
  entityId?: string;
  entityType?: string;
  entityKind?: EntityKind;
  cause?: string;
  value?: number;
  data?: Record<string, unknown>;
}

export interface LevelInfo {
  id: string;
  name: string;
  index: number;
  objective: string;
  description?: string;
  /** Length/width of the level in game units, when known. */
  length?: number;
  /** Notable features adapters may describe up-front (obstacles, enemies...). */
  features?: string[];
}

export type GameScreen = 'menu' | 'level_select' | 'playing' | 'paused' | 'level_complete' | 'game_over' | 'unknown';

export interface GameObservation {
  gameId: string;
  tick: number;
  screen: GameScreen;
  levelId?: string;
  player?: PlayerState;
  entities: GameEntity[];
  /**
   * Ground profile ahead of the player (in facing direction ignored: always towards the level goal): for each
   * probed column, the height of the nearest standable surface relative to the player's feet in tiles (positive =
   * higher), or null for no ground (a pit).
   */
  terrain?: Array<number | null>;
  score?: number;
  coins?: number;
  /** Progress through the level in [0,1], when known. */
  progress?: number;
  /** Events emitted since the previous observation. */
  events: GameEvent[];
  done: boolean;
  outcome?: 'success' | 'failure';
  /** Why nothing could be perceived (game not running, menu on screen...), for the player. */
  note?: string;
}

/** Catalogue entry describing what a game object means (provided by adapter). */
export interface ObjectCatalogEntry {
  type: string;
  kind: EntityKind;
  name: string;
  description: string;
  howToHandle?: string;
}

export interface GameManifest {
  gameId: string;
  name: string;
  genre: string;
  description: string;
  howToStart: string;
  controls: ControlDefinition[];
  actions: GameActionDefinition[];
  levels: LevelInfo[];
  objects: ObjectCatalogEntry[];
  /** Development/mock adapters must say so; surfaced in UI labels. */
  isMock: boolean;
}

export interface FrameCapture {
  format: 'text' | 'png' | 'svg';
  width: number;
  height: number;
  /** Text frames: the raw text. Images: base64 data. */
  data: string;
  tick: number;
}

export interface WindowInfo {
  found: boolean;
  title?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  virtual?: boolean;
  minimized?: boolean;
  /** Whether the game window has keyboard focus. */
  focused?: boolean;
}

/** How AI training/evaluation instances are kept away from the user's game. */
export type IsolationKind = 'in-process-simulation' | 'separate-process' | 'none';

/**
 * Training execution modes:
 * - headless: no window, pure simulation (fastest)
 * - accelerated: separate game process running faster than real time
 * - frame-step: the game waits for each decision (near-paused between steps)
 * - realtime: normal speed
 */
export type ExecutionMode = 'headless' | 'accelerated' | 'frame-step' | 'realtime';
