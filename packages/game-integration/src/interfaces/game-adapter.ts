import type {
  ExecutionMode,
  IsolationKind,
  ActionSource,
  FrameCapture,
  GameEvent,
  GameManifest,
  GameObservation,
  InputBinding,
  WindowInfo,
} from '@gaa/shared';

/**
 * The standard contract every integrated game implements.
 *
 * The Harness and AI Brain only talk to games through this interface, so replacing one
 * game's adapter (mock → SuperTux → a puzzle game) never requires rebuilding them.
 */
export interface GameAdapter {
  /** Adapter implementation id, e.g. "mock-platformer" or "supertux". */
  readonly adapterId: string;
  /** Stable game id used to isolate knowledge, memory and RL data. */
  readonly gameId: string;

  getManifest(): GameManifest;
  getCapabilities(): AdapterCapabilities;

  // ── Lifecycle ────────────────────────────────────────────────────────────
  launch(options?: LaunchOptions): Promise<void>;
  shutdown(): Promise<void>;
  isRunning(): boolean;
  detectWindow(): Promise<WindowInfo>;

  // ── Perception ───────────────────────────────────────────────────────────
  observe(): Promise<GameObservation>;
  captureFrame(): Promise<FrameCapture>;

  // ── Control ──────────────────────────────────────────────────────────────
  /**
   * Perform one game action (as defined in the manifest) and advance the game by one decision step.
   * `source` tags who issued the action so human gameplay and AI control are never confused.
   */
  performAction(actionId: string, source: ActionSource): Promise<GameObservation>;
  /** Low-level input (keyboard / mouse) for adapters that support raw input. */
  sendInput(inputs: InputBinding[], source: ActionSource): Promise<void>;
  navigateMenu(command: MenuCommand, source: ActionSource): Promise<GameObservation>;

  // ── Events ───────────────────────────────────────────────────────────────
  onEvent(listener: (e: AdapterEvent) => void): () => void;

  /**
   * Optional: create an ISOLATED instance for AI training/evaluation (an in-process simulation or a
   * separate game process). Training never runs on the instance the human plays. Adapters without
   * this cannot be trained unless the user explicitly approves live control (see Harness policy).
   */
  createTrainingInstance?(options?: TrainingInstanceOptions): GameAdapter;

  /** Optional per-game RL tuning hints (generic numbers, no RL types). */
  getLearningHints?(): LearningHints;

  /**
   * Optional (real games): sample what the HUMAN is currently pressing in the game window, mapped to a
   * manifest action. Returns null when the game window is not focused or nothing can be read.
   * This is observation only — it never sends input.
   */
  readHumanInput?(): Promise<HumanInputSample | null>;

  /** Optional (real games): tell the adapter which level the player says they are on (perception context). */
  setLevelContext?(levelId: string | undefined): void;

  /**
   * Optional (real games): show a short message on top of the game window (hints). Must never take focus from
   * the game and never send it input. Returns false when the window is not available.
   */
  /** Completion evidence read from the game's own records (e.g. a savegame), collected once; never an RL reward. */
  completionEvidence?(): GameEvent[];
  showMessage?(text: string, durationMs?: number): Promise<boolean>;
}

export type { ExecutionMode, IsolationKind };

export interface HumanInputSample {
  actionId: string;
  keys: string[];
  /** Whether the game window had focus (input outside the game is never attributed to it). */
  focused: boolean;
  at: number;
}

export interface AdapterCapabilities {
  headlessSimulation: boolean;
  screenshot: boolean;
  windowDetection: boolean;
  keyboard: boolean;
  mouse: boolean;
  menuNavigation: boolean;
  levelSelection: boolean;
  structuredState: boolean;
  /** True for development/mock adapters. */
  mock: boolean;
  /** How training instances are isolated from the user's game. */
  isolation: IsolationKind;
  /** Execution modes supported by training instances (first = default). */
  trainingExecution: ExecutionMode[];
  /** Whether the adapter can send input to the user's live game (always requires explicit permission). */
  liveControl: boolean;
  /** Where human input comes from: our UI (mock), OS input polling of the game window, or not observable. */
  humanInput: 'ui' | 'os-polling' | 'none';
  /** Whether messages can be shown on top of the game window (showMessage). */
  overlay?: boolean;
}

export interface LaunchOptions {
  /** Only attach to a game that is already running; never start one (adapters that start a process throw instead). */
  attachOnly?: boolean;
  executablePath?: string;
  args?: string[];
  seed?: number;
}

export interface TrainingInstanceOptions {
  seed?: number;
  lives?: number;
  execution?: { mode: ExecutionMode; speed?: number };
  /** Unique id for the instance (used for its private working directory). */
  instanceId?: string;
  /** Directory where the instance may keep private files (separate-process adapters). */
  workDir?: string;
}

export type MenuCommand =
  | { type: 'start' }
  | { type: 'restart' }
  | { type: 'select_level'; levelId: string; /** Optional seed for reproducible episodes (training/evaluation). */ seed?: number }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'main_menu' };

export type AdapterEvent =
  | { kind: 'game'; event: GameEvent }
  | { kind: 'action'; actionId: string; source: ActionSource; tick: number }
  | { kind: 'input'; inputs: InputBinding[]; source: ActionSource; tick: number }
  | { kind: 'lifecycle'; state: 'launched' | 'shutdown' | 'window_lost' };

export interface LearningHints {
  /** Size of one tile in game units (for state discretisation). */
  unit?: number;
  /** Player speed (units per second) from which the player counts as running (adds a speed feature to the RL state). */
  runSpeed?: number;
  /** Position buckets (tiles) that refine RL states per place in the level (see ObservationEncoderOptions). */
  positionTiles?: { x: number; y: number };
  /** Reward overrides keyed by RewardConfig field names. */
  rewards?: Record<string, number>;
  maxStepsPerEpisode?: number;
  /** Extract level progress in [0,1] from an observation. */
  progressField?: 'progress';
  /** Evaluate human-learning progress every N completed human episodes (evaluation may be costly). */
  humanEvaluationInterval?: number;
  /** Greedy evaluation episodes used for human-learning readiness checks. */
  humanEvaluationEpisodes?: number;
  /** Decision interval for observing human input / stepping, in ms of game time. */
  decisionIntervalMs?: number;
}

/** Factory registered per game so adapters are created on demand and swappable. */
export interface GameAdapterFactory {
  gameId: string;
  adapterId: string;
  displayName: string;
  isMock: boolean;
  create(): GameAdapter;
}
