import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIBrain, GameMemoryStore, resolveLlmSettings, type BrainDependencies, type KnowledgeCategory, type LlmSettings } from '@gaa/ai-brain';
import { AdapterRegistry, BaseAdapterSupport, mockPlatformerFactory, type MenuCommand } from '@gaa/game-integration';
import {
  badRequest,
  conflict,
  createLogger,
  globalLogBuffer,
  notFound,
  type ChatResponse,
  type FullGameHints,
  type HintResponse,
  type LogLevel,
  type TrainingConfigDTO,
  type WindowInfo,
  type GameObservation,
} from '@gaa/shared';
import { ControlPermissions } from './control-permissions';
import { GameplayObserver } from './gameplay-observer';
import { GameSessionManager } from './game-session-manager';
import { ModeController } from './mode-controller';
import { PolicyRegistry } from './policy-registry';
import { TrainingManager } from './training-manager';

export interface HarnessConfig {
  /** Directory for persistent data. Ignored when inMemory is true. */
  dataDir?: string;
  /** Use in-memory databases (tests / demos). */
  inMemory?: boolean;
  registry?: AdapterRegistry;
  llm?: LlmSettings;
  /** Evaluate human-learned policies automatically with AI episodes in an isolated game instance (default true). */
  humanLearningEvaluation?: boolean;
  /** Write each game's knowledge into Mastra Knowledge at start-up (default: on for file-backed harnesses; KNOWLEDGE_SYNC=off disables). */
  syncKnowledge?: boolean;
}

/**
 * The AI Harness — central controller. It owns game sessions, modes, training jobs and
 * persistence, and delegates all intelligence to the AI Brain (Super Agent + workflows).
 */
export class GameAIHarness {
  readonly registry: AdapterRegistry;
  readonly memory: GameMemoryStore;
  readonly modes = new ModeController();
  readonly games: GameSessionManager;
  readonly policies: PolicyRegistry;
  readonly training: TrainingManager;
  readonly brain: AIBrain;
  readonly observer: GameplayObserver;
  readonly permissions = new ControlPermissions();
  private readonly levelContexts = new Map<string, string>();
  private readonly contextInflight = new Map<string, Promise<GameObservation | null>>();
  private readonly persistContext: boolean;
  private readonly autoSyncKnowledge: boolean;

  /** The level the player said they are playing, shared through the data dir with other processes (e.g. Mastra Studio). */
  private get liveContextFile() { return join(this.dataDir, 'live-context.json'); }
  private saveLiveContexts(): void {
    if (!this.persistContext) return;
    try { writeFileSync(this.liveContextFile, JSON.stringify(Object.fromEntries(this.levelContexts), null, 1)); } catch (e) { this.log.warn('Could not save the live level context', { error: String(e) }); }
  }
  /** Apply the shared level context to a game whose adapter has none yet in this process. */
  private ensureLiveContext(gameId: string): void {
    if (this.levelContexts.has(gameId) || !this.persistContext) return;
    try {
      const saved = JSON.parse(readFileSync(this.liveContextFile, 'utf8')) as Record<string, string>;
      const levelId = saved[gameId];
      if (levelId && this.games.get(gameId).manifest.levels.some((l) => l.id === levelId)) {
        this.games.get(gameId).adapter.setLevelContext?.(levelId);
        this.levelContexts.set(gameId, levelId);
      }
    } catch { /* no shared context yet */ }
  }
  readonly dataDir: string;
  readonly startedAt = new Date();
  private log = createLogger('harness');

  constructor(config: HarnessConfig = {}) {
    const dataDir = config.dataDir ?? join(process.cwd(), 'data');
    this.dataDir = dataDir;
    this.persistContext = !config.inMemory;
    this.autoSyncKnowledge = config.syncKnowledge ?? (!config.inMemory && process.env.KNOWLEDGE_SYNC !== 'off');
    this.registry = config.registry ?? defaultRegistry();
    this.memory = new GameMemoryStore(config.inMemory ? ':memory:' : join(dataDir, 'game-ai.db'));
    this.games = new GameSessionManager(this.registry);
    this.policies = new PolicyRegistry(this.memory, this.games, this.modes);
    const instancesDir = join(config.inMemory ? join(dataDir, '.tmp') : dataDir, 'instances');
    this.policies.instancesDir = instancesDir;
    this.policies.autoEvaluateHuman = config.humanLearningEvaluation ?? process.env.HUMAN_LEARNING_EVALUATION !== 'off';
    this.training = new TrainingManager(this.memory, this.games, this.policies, this.modes, this.permissions, instancesDir);
    const llm = config.llm ?? resolveLlmSettings();
    const deps: BrainDependencies = {
      memory: this.memory,
      llm,
      logger: createLogger('brain'),
      policy: this.policies,
      training: this.training,
      game: {
        listGameIds: () => this.games.list().map((g) => g.gameId),
        getManifest: (gameId) => this.games.get(gameId).manifest,
        // Real games played in their own window: when no observation session is running, take a fresh
        // screenshot + perception so chat answers and hints use the current game state.
        getObservation: (gameId) => this.currentContext(gameId),
        captureFrame: async (gameId) => {
          const a = this.games.get(gameId).adapter;
          return a.isRunning() ? a.captureFrame() : null;
        },
      },
    };
    this.brain = new AIBrain({
      deps,
      mastraMemoryUrl: config.inMemory ? ':memory:' : `file:${join(dataDir, 'mastra-memory.db').replace(/\\/g, '/')}`,
    });
    this.observer = new GameplayObserver(this.brain, this.memory, this.games, this.modes, this.policies);
    this.modes.onChange((gameId, mode, prev) => this.log.info(`Mode ${prev} → ${mode}`, { gameId }));
    // Permission to control the user's live game is propagated to adapters; they refuse live input otherwise.
    this.permissions.onChange((gameId, granted) => {
      if (this.registry.has(gameId)) this.games.get(gameId).adapter.setControlPermission?.(granted);
    });
  }

  init(): this {
    const recovered = this.memory.recoverInterruptedRuns();
    if (recovered) this.log.warn('Marked interrupted training runs as stopped', { recovered });
    for (const rt of this.games.init()) {
      const n = this.brain.registerGame(rt.manifest, rt.adapter.adapterId);
      this.log.info('Game registered', { gameId: rt.gameId, adapter: rt.adapter.adapterId, knowledgeSeeded: n, mock: rt.manifest.isMock });
    }
    this.log.info('Harness ready', { llm: this.brain.deps.llm.reason, games: this.games.list().length });
    if (this.autoSyncKnowledge) void this.syncKnowledge();
    return this;
  }

  /** Write every game's knowledge (documentation + learned gameplay + RL status) into Mastra Knowledge, one scope per game. */
  async syncKnowledge(gameIds = this.games.list().map((g) => g.gameId)) {
    const results = [];
    for (const gameId of gameIds) {
      try {
        const r = await this.brain.syncKnowledge(gameId);
        results.push(r);
        if (r.created || r.updated) this.log.info('Mastra Knowledge synced', r);
      } catch (e) {
        this.log.warn('Mastra Knowledge sync failed', { gameId, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return results;
  }

  private game(gameId: string) {
    if (!this.registry.has(gameId)) throw notFound(`Game "${gameId}"`);
    return this.games.get(gameId);
  }

  // ── Games & sessions ─────────────────────────────────────────────────────
  listGames() {
    return this.games.list().map((g) => ({
      gameId: g.gameId,
      name: g.manifest.name,
      genre: g.manifest.genre,
      adapterId: g.adapter.adapterId,
      isMock: g.manifest.isMock,
      running: g.adapter.isRunning(),
      mode: this.modes.get(g.gameId),
      levels: g.manifest.levels,
    }));
  }

  getManifest(gameId: string) {
    return this.game(gameId).manifest;
  }

  /** Status file of the background human-learning service (apps/learner), written every few seconds. */
  get learnerStatusFile() { return join(this.dataDir, 'learner-status.json'); }

  learnerStatus(): { running: boolean; pid?: number; updatedAt?: string; games?: Record<string, unknown> } {
    try {
      const s = JSON.parse(readFileSync(this.learnerStatusFile, 'utf8'));
      let alive = false;
      try { process.kill(s.pid, 0); alive = true; } catch { alive = false; }
      return { ...s, running: alive && Date.now() - Date.parse(s.updatedAt) < 30_000 };
    } catch {
      return { running: false };
    }
  }

  async startPlay(gameId: string, opts: { attachOnly?: boolean } = {}) {
    const rt = this.game(gameId);
    // One recorder per game: while the background learning service records a game played in its own window,
    // a second recorder here would store every step twice.
    const learner = this.learnerStatus();
    if (learner.running && learner.pid !== process.pid && rt.adapter.getCapabilities().humanInput === 'os-polling') {
      throw conflict('The background learning service is already recording this game; your play is being learned from.');
    }
    const observation = await this.observer.start(gameId, opts);
    return { observation, session: this.observer.session(gameId) };
  }

  async stopPlay(gameId: string) {
    this.game(gameId);
    return { stopped: await this.observer.stop(gameId) };
  }

  async playInput(gameId: string, input: { actionId?: string; keys?: string[] }) {
    const rt = this.game(gameId);
    let actionId = input.actionId;
    if (!actionId && input.keys) actionId = BaseAdapterSupport.resolveActionFromKeys(rt.manifest, input.keys) ?? 'idle';
    if (!actionId) throw badRequest('Provide actionId or keys');
    if (!rt.manifest.actions.some((a) => a.id === actionId)) throw badRequest(`Unknown action ${actionId}`);
    const r = await this.observer.act(gameId, actionId);
    return { ...r, actionId, session: this.observer.session(gameId) };
  }

  async menu(gameId: string, command: MenuCommand) {
    this.game(gameId);
    const observation = await this.observer.menu(gameId, command);
    return { observation, session: this.observer.session(gameId) };
  }

  async observation(gameId: string) {
    this.game(gameId);
    return { observation: await this.games.currentObservation(gameId), session: this.observer.session(gameId), mode: this.modes.get(gameId) };
  }

  async frame(gameId: string) {
    const a = this.game(gameId).adapter;
    return a.isRunning() ? a.captureFrame() : null;
  }

  // ── Chat & hints (routed to the AI Brain) ───────────────────────────────
  chat(gameId: string, message: string, sessionId?: string): Promise<ChatResponse> {
    this.game(gameId);
    if (!message?.trim()) throw badRequest('message is required');
    return this.brain.superAgent.chat({ kind: 'chat', gameId, message: message.trim().slice(0, 1000), sessionId });
  }

  hint(gameId: string, mode: 'manual' | 'continuous', previousFingerprint?: string, sessionId?: string): Promise<HintResponse> {
    this.game(gameId);
    return this.brain.superAgent.hint({ kind: 'hint', gameId, mode, previousFingerprint, sessionId });
  }

  fullHints(gameId: string): Promise<FullGameHints> {
    this.game(gameId);
    return this.brain.superAgent.fullHints({ kind: 'full_hints', gameId });
  }

  // ── Training ─────────────────────────────────────────────────────────────
  async startTraining(gameId: string, req: { levelId: string; config?: Partial<TrainingConfigDTO>; resumeFromCheckpointId?: string; resume?: boolean; allowLiveControl?: boolean }) {
    this.game(gameId);
    // Mode control is a Harness responsibility: training and human observation never overlap.
    const mode = this.modes.get(gameId);
    if (mode !== 'idle') throw conflict(`Cannot start training while ${gameId} is ${mode}.${mode === 'observing' ? ' Stop the gameplay session first.' : ''}`, { mode });
    return this.brain.superAgent.training({
      kind: 'training', action: 'start', gameId, levelId: req.levelId, config: req.config as Record<string, number | string> | undefined,
      resumeFromCheckpointId: req.resumeFromCheckpointId, resume: req.resume, allowLiveControl: req.allowLiveControl,
    });
  }

  // ── Live-game control permission (explicit user approval) ───────────────
  grantControl(gameId: string, opts: { ttlMs?: number; reason?: string } = {}) {
    const rt = this.game(gameId);
    if (!rt.adapter.getCapabilities().liveControl) throw badRequest(`${rt.manifest.name} cannot be controlled through its live window.`);
    return this.permissions.grant(gameId, opts);
  }

  revokeControl(gameId: string) {
    this.game(gameId);
    return { revoked: this.permissions.revoke(gameId) };
  }

  /**
   * Live-game status for the dashboard: window detection only (never launches or touches the game), the level the
   * player said they are playing, observation session and control permission.
   */
  async liveStatus(gameId: string) {
    const rt = this.game(gameId);
    this.ensureLiveContext(gameId);
    const caps = rt.adapter.getCapabilities();
    let window: WindowInfo = { found: false };
    if (caps.windowDetection && !caps.mock) {
      try { window = await rt.adapter.detectWindow(); } catch (e) { this.log.warn('Window detection failed', { gameId, error: String(e) }); }
    }
    return {
      ...this.controlStatus(gameId), window, running: rt.adapter.isRunning(), levelContext: this.levelContexts.get(gameId) ?? null,
      session: this.observer.session(gameId), mode: this.modes.get(gameId), screenshot: caps.screenshot, mock: caps.mock,
    };
  }

  controlStatus(gameId: string) {
    const rt = this.game(gameId);
    const caps = rt.adapter.getCapabilities();
    return {
      gameId, liveControlSupported: caps.liveControl, grant: this.permissions.get(gameId), isolation: caps.isolation,
      trainingExecution: caps.trainingExecution, humanInput: caps.humanInput,
    };
  }

  /** Real games: which level the player says they are playing (context for perception and learning). */
  setLevelContext(gameId: string, levelId: string | undefined) {
    const rt = this.game(gameId);
    if (levelId && !rt.manifest.levels.some((l) => l.id === levelId)) throw badRequest(`Unknown level ${levelId}`);
    rt.adapter.setLevelContext?.(levelId);
    if (levelId) this.levelContexts.set(gameId, levelId);
    else this.levelContexts.delete(gameId);
    this.saveLiveContexts();
    return { levelId: levelId ?? null };
  }

  stopTraining(gameId: string) {
    this.game(gameId);
    return this.brain.superAgent.training({ kind: 'training', action: 'stop', gameId });
  }

  trainingOverview(gameId: string) {
    const rt = this.game(gameId);
    return {
      gameId,
      mode: this.modes.get(gameId),
      activeRun: this.training.getActiveRun(gameId) ?? null,
      defaultConfig: this.training.defaultConfig(gameId),
      levels: rt.manifest.levels.map((l) => ({ ...this.policies.getLevelStatus(gameId, l.id), name: l.name, index: l.index })),
    };
  }

  listRuns(gameId: string, levelId?: string) {
    this.game(gameId);
    return this.memory.listTrainingRuns(gameId, levelId);
  }

  runDetail(gameId: string, runId: string, maxPoints = 400) {
    const run = this.memory.getTrainingRun(runId);
    if (!run || run.gameId !== gameId) throw notFound(`Training run ${runId}`);
    return {
      run,
      episodes: this.memory.listEpisodes(runId, { maxPoints }),
      evaluations: this.memory.listEvaluations(gameId, { runId }).reverse(),
      checkpoints: this.memory.listCheckpoints(gameId, run.levelId).filter((c) => c.runId === runId),
    };
  }

  listEvaluations(gameId: string, levelId?: string) {
    this.game(gameId);
    return this.memory.listEvaluations(gameId, { levelId });
  }

  listCheckpoints(gameId: string, levelId?: string) {
    this.game(gameId);
    return this.memory.listCheckpoints(gameId, levelId);
  }

  /** Make a stored checkpoint the active policy for its level (checkpoint management). */
  activateCheckpoint(gameId: string, checkpointId: string) {
    this.game(gameId);
    const c = this.memory.getCheckpoint(checkpointId);
    if (!c || c.gameId !== gameId) throw notFound(`Checkpoint ${checkpointId}`);
    if (this.training.isTraining(gameId)) throw badRequest('Stop training before switching checkpoints');
    this.policies.setAgent(gameId, c.levelId, this.policies.restore(gameId, c.id), c.id);
    return { activated: c };
  }

  // ── Knowledge & history ──────────────────────────────────────────────────
  knowledge(gameId: string, category?: KnowledgeCategory) {
    this.game(gameId);
    return this.memory.listKnowledge(gameId, { category });
  }

  objects(gameId: string) {
    this.game(gameId);
    return this.memory.listEntityKnowledge(gameId);
  }

  /**
   * Current game state for the assistant and the companion page. Real games played in their own window: when no
   * observation session is running, a fresh screenshot + perception is taken (nothing is launched or sent to the game).
   */
  async currentContext(gameId: string): Promise<GameObservation | null> {
    // Concurrent callers (companion page polling, assistant requests) share one screenshot + perception pass.
    const inflight = this.contextInflight.get(gameId);
    if (inflight) return inflight;
    const p = this.observeContext(gameId).finally(() => this.contextInflight.delete(gameId));
    this.contextInflight.set(gameId, p);
    return p;
  }

  private async observeContext(gameId: string): Promise<GameObservation | null> {
    const rt = this.games.get(gameId);
    const caps = rt.adapter.getCapabilities();
    if (caps.screenshot && !caps.mock && !this.observer.isObserving(gameId) && this.modes.get(gameId) === 'idle') {
      this.ensureLiveContext(gameId);
      // Attach to the player's game window if it is open (screenshots only; nothing is launched or sent).
      if (!rt.adapter.isRunning() && caps.windowDetection) await rt.adapter.detectWindow().catch(() => undefined);
    }
    if (caps.screenshot && !caps.mock && rt.adapter.isRunning() && !this.observer.isObserving(gameId) && this.modes.get(gameId) === 'idle') {
      try {
        const obs = await rt.adapter.observe();
        this.games.remember(gameId, obs);
        return obs;
      } catch (e) {
        this.log.warn('Fresh observation failed', { gameId, error: String(e) });
      }
    }
    return this.games.currentObservation(gameId);
  }

  /** Human-gameplay learning: what was recorded (persisted in the game database) and what the policy learned from it. */
  humanLearning(gameId: string) {
    const rt = this.game(gameId);
    return {
      gameId,
      database: join(this.dataDir, 'game-ai.db'),
      autoEvaluation: this.policies.autoEvaluateHuman,
      experiences: this.memory.experienceCounts(gameId),
      levels: rt.manifest.levels.map((l) => ({ ...this.policies.getLevelStatus(gameId, l.id), name: l.name, index: l.index })).filter((l) => l.humanTransitions > 0 || l.levelId === this.levelContexts.get(gameId)),
      eventCounts: this.memory.gameplayEventCounts(gameId, 'human'),
      recentEvents: this.memory.recentGameplayEvents(gameId, 40),
      recentActions: this.memory.recentPlayerActions(gameId, 'human', 60),
      actions: this.memory.actionHistogram(gameId, 'human'),
      deathCauses: this.memory.deathCauses(gameId),
      sessions: this.memory.listSessions(gameId, { mode: 'human', limit: 20 }),
      activeSession: this.observer.session(gameId),
    };
  }

  gameplayHistory(gameId: string) {
    this.game(gameId);
    return {
      sessions: this.memory.listSessions(gameId, { mode: 'human', limit: 50 }),
      actions: this.memory.actionHistogram(gameId, 'human'),
      deathCauses: this.memory.deathCauses(gameId),
      strategies: this.memory.listStrategies(gameId, { limit: 30 }),
      questions: this.memory.listQuestions(gameId, 30),
      hints: this.memory.listHints(gameId, 30),
      counts: this.memory.memoryCounts(gameId),
    };
  }

  // ── Status & observability ───────────────────────────────────────────────
  async status() {
    const games = await Promise.all(
      this.games.list().map(async (g) => ({
        gameId: g.gameId,
        name: g.manifest.name,
        adapterId: g.adapter.adapterId,
        isMock: g.manifest.isMock,
        running: g.adapter.isRunning(),
        capabilities: g.adapter.getCapabilities(),
        window: await g.adapter.detectWindow(),
        mode: this.modes.info(g.gameId),
        session: this.observer.session(g.gameId),
      })),
    );
    return {
      harness: {
        status: 'running',
        startedAt: this.startedAt.toISOString(),
        uptimeSec: Math.round((Date.now() - this.startedAt.getTime()) / 1000),
        activeTrainingRuns: games.filter((g) => this.training.isTraining(g.gameId)).map((g) => this.training.getActiveRun(g.gameId)),
        activeSessions: games.filter((g) => g.session).length,
        responsibilities: ['mode control', 'game sessions', 'training orchestration', 'readiness decisions', 'request routing to AI Brain', 'hint coordination', 'per-game isolation'],
      },
      brain: this.brain.status(),
      games,
      reinforcementLearning: {
        algorithm: 'Q-learning (tabular, off-policy)',
        valueFunction: 'QTable implementing ActionValueFunction (DQN can implement the same interface — not implemented yet)',
        stateEncoder: 'observation-features@1 (game-agnostic, entity-kind based)',
        levels: this.games.list().flatMap((g) => g.manifest.levels.map((l) => ({ ...this.policies.getLevelStatus(g.gameId, l.id), name: l.name }))),
      },
    };
  }

  logs(opts: { limit?: number; level?: LogLevel; component?: string }) {
    return globalLogBuffer.list(opts);
  }

  workflowRuns(opts: { gameId?: string; workflowId?: string; limit?: number }) {
    return { persisted: this.memory.listWorkflowRuns(opts), recent: this.brain.superAgent.recentTraces(opts.limit ?? 50) };
  }

  async shutdown(): Promise<void> {
    this.permissions.revokeAll();
    await this.training.shutdown();
    for (const g of this.games.list()) {
      if (this.observer.isObserving(g.gameId)) await this.observer.stop(g.gameId);
      if (g.adapter.isRunning()) await g.adapter.shutdown();
    }
    this.memory.close();
    await this.brain.close();
  }
}

export function defaultRegistry(): AdapterRegistry {
  const r = new AdapterRegistry();
  // DEVELOPMENT ONLY: the mock adapter. Real games (e.g. SuperTux) are registered here later.
  r.register(mockPlatformerFactory);
  return r;
}
