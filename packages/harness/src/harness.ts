import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AIBrain, GameMemoryStore, resolveLlmSettings, type BrainDependencies, type KnowledgeCategory, type LlmSettings } from '@gaa/ai-brain';
import { AdapterRegistry, BaseAdapterSupport, mockPlatformerFactory, type MenuCommand } from '@gaa/game-integration';
import {
  badRequest,
  createLogger,
  globalLogBuffer,
  notFound,
  type ChatResponse,
  type HintResponse,
  type LogLevel,
  type WindowInfo,
  type GameObservation,
} from '@gaa/shared';
import { AutoHints } from './auto-hints';
import { GameplayObserver } from './gameplay-observer';
import { GameSessionManager } from './game-session-manager';
import { LiveGameWatcher } from './live-game-watcher';
import { ModeController } from './mode-controller';
import { PolicyRegistry } from './policy-registry';

export interface HarnessConfig {
  /** Directory for persistent data. Ignored when inMemory is true. */
  dataDir?: string;
  /** Use in-memory databases (tests / demos). */
  inMemory?: boolean;
  registry?: AdapterRegistry;
  llm?: LlmSettings;
  /** Write each game's knowledge into Mastra Knowledge at start-up (default: on for file-backed harnesses; KNOWLEDGE_SYNC=off disables). */
  syncKnowledge?: boolean;
}

/**
 * The AI Harness: the central controller. It owns the games, watches the player's game continuously, records
 * human gameplay for learning, and sends every request (chat, hints, learning batches) to the Super Agent, which
 * decides which agents, tools and LLM handle it. The AI never plays: no input is ever sent to a game.
 */
export interface ChatLogEntry { id: number; role: 'user' | 'ai' | 'hint'; text: string; at: string }

export class GameAIHarness {
  readonly registry: AdapterRegistry;
  readonly memory: GameMemoryStore;
  readonly modes = new ModeController();
  readonly games: GameSessionManager;
  readonly policies: PolicyRegistry;
  readonly brain: AIBrain;
  readonly observer: GameplayObserver;
  readonly watcher: LiveGameWatcher;
  readonly autoHints: AutoHints;
  private readonly levelContexts = new Map<string, string>();
  /** One shared chat history per game (the floating chat and the web page show the same conversation). */
  private readonly chatLogs = new Map<string, ChatLogEntry[]>();
  private chatSeq = 0;
  private readonly recentTips = new Map<string, string[]>();
  private readonly contextInflight = new Map<string, Promise<GameObservation | null>>();
  private readonly persistContext: boolean;
  private readonly autoSyncKnowledge: boolean;
  readonly dataDir: string;
  readonly startedAt = new Date();
  private log = createLogger('harness');

  /** The level the player said they are playing, shared through the data dir with other processes (Mastra Studio). */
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

  constructor(config: HarnessConfig = {}) {
    const dataDir = config.dataDir ?? join(process.cwd(), 'data');
    this.dataDir = dataDir;
    this.persistContext = !config.inMemory;
    this.autoSyncKnowledge = config.syncKnowledge ?? (!config.inMemory && process.env.KNOWLEDGE_SYNC !== 'off');
    this.registry = config.registry ?? defaultRegistry();
    this.memory = new GameMemoryStore(config.inMemory ? ':memory:' : join(dataDir, 'game-ai.db'));
    this.games = new GameSessionManager(this.registry);
    this.policies = new PolicyRegistry(this.memory, this.games);
    // The Harness selects the LLM for each task (chat / hints) from its configuration.
    const llm = config.llm ?? resolveLlmSettings();
    const deps: BrainDependencies = {
      memory: this.memory,
      llm,
      logger: createLogger('brain'),
      policy: this.policies,
      game: {
        listGameIds: () => this.games.list().map((g) => g.gameId),
        getManifest: (gameId) => this.games.get(gameId).manifest,
        // The latest observation of the player's game (continuously refreshed while they play).
        getObservation: (gameId) => this.currentContext(gameId),
        captureFrame: async (gameId) => {
          const a = this.games.get(gameId).adapter;
          return a.isRunning() ? a.captureFrame() : null;
        },
        showMessage: async (gameId, text, durationMs) => {
          const a = this.games.get(gameId).adapter;
          if (!a.showMessage) return false;
          try { return await a.showMessage(text, durationMs); } catch (e) { this.log.warn('Could not show the hint on the game window', { gameId, error: String(e) }); return false; }
        },
      },
    };
    this.brain = new AIBrain({
      deps,
      mastraMemoryUrl: config.inMemory ? ':memory:' : `file:${join(dataDir, 'mastra-memory.db').replace(/\\/g, '/')}`,
    });
    this.observer = new GameplayObserver(this.brain, this.memory, this.games, this.modes, this.policies);
    this.watcher = new LiveGameWatcher(this);
    this.autoHints = new AutoHints((gameId, previous, sessionId) => this.hint(gameId, 'continuous', previous, sessionId), (gameId) => this.friendlyTip(gameId));
    this.modes.onChange((gameId, mode, prev) => this.log.info(`Mode ${prev} → ${mode}`, { gameId }));
  }

  init(): this {
    for (const rt of this.games.init()) {
      const n = this.brain.registerGame(rt.manifest, rt.adapter.adapterId);
      this.log.info('Game registered', { gameId: rt.gameId, adapter: rt.adapter.adapterId, knowledgeSeeded: n, mock: rt.manifest.isMock });
    }
    this.log.info('Harness ready', { llm: this.brain.deps.llm.reason, games: this.games.list().length });
    if (this.autoSyncKnowledge) void this.syncKnowledge();
    return this;
  }

  /** Start the background services: continuous observation of the player's game and learning from it. */
  startBackground(): this {
    this.watcher.start();
    return this;
  }

  /** Write every game's knowledge (documentation + learned gameplay) into Mastra Knowledge, one scope per game. */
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

  // ── Games ────────────────────────────────────────────────────────────────
  listGames() {
    return this.games.list().map((g) => ({
      gameId: g.gameId, name: g.manifest.name, isMock: g.manifest.isMock, running: g.adapter.isRunning(), mode: this.modes.get(g.gameId),
      levels: g.manifest.levels.map((l) => ({ id: l.id, name: l.name, index: l.index })),
    }));
  }

  getManifest(gameId: string) {
    return this.game(gameId).manifest;
  }

  /** Start observing a game (the live-game watcher does this automatically for games played in their own window). */
  async startPlay(gameId: string, opts: { attachOnly?: boolean } = {}) {
    this.game(gameId);
    const observation = await this.observer.start(gameId, opts);
    return { observation, session: this.observer.session(gameId) };
  }

  async stopPlay(gameId: string) {
    this.game(gameId);
    return { stopped: await this.observer.stop(gameId) };
  }

  /** UI-driven games only (the development mock in tests): one human action through our UI. */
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

  async frame(gameId: string) {
    const a = this.game(gameId).adapter;
    if (!a.isRunning() && a.getCapabilities().windowDetection) await a.detectWindow().catch(() => undefined);
    return a.isRunning() ? a.captureFrame() : null;
  }

  // ── Chat & hints (routed to the Super Agent) ─────────────────────────────
  async chat(gameId: string, message: string, sessionId?: string): Promise<ChatResponse> {
    this.game(gameId);
    if (!message?.trim()) throw badRequest('message is required');
    const q = message.trim().slice(0, 1000);
    this.addChatLog(gameId, 'user', q);
    try {
      const r = await this.brain.superAgent.chat({ kind: 'chat', gameId, message: q, sessionId });
      this.addChatLog(gameId, 'ai', r.answer);
      return r;
    } catch (e) {
      this.addChatLog(gameId, 'ai', `Sorry, I could not answer that right now.`);
      throw e;
    }
  }

  async hint(gameId: string, mode: 'manual' | 'continuous', previousFingerprint?: string, sessionId?: string): Promise<HintResponse> {
    this.game(gameId);
    const r = await this.brain.superAgent.hint({ kind: 'hint', gameId, mode, previousFingerprint, sessionId });
    if (!r.unchanged && r.hint?.text) this.addChatLog(gameId, 'hint', r.hint.text);
    return r;
  }

  /** Shared chat history (questions, answers and hints), oldest first; `after` returns only newer entries. */
  chatLog(gameId: string, after = 0): ChatLogEntry[] {
    this.game(gameId);
    return (this.chatLogs.get(gameId) ?? []).filter((e) => e.id > after);
  }

  private addChatLog(gameId: string, role: ChatLogEntry['role'], text: string): void {
    const log = this.chatLogs.get(gameId) ?? [];
    log.push({ id: ++this.chatSeq, role, text, at: new Date().toISOString() });
    if (log.length > 300) log.splice(0, log.length - 300);
    this.chatLogs.set(gameId, log);
  }

  /**
   * Automatic hints when nothing new is ahead: a fresh, friendly tip (encouragement or a real game fact),
   * never the same as the last few, shown on the game window and in the chat.
   */
  private async friendlyTip(gameId: string): Promise<{ text: string; delivered: boolean } | null> {
    const recent = this.recentTips.get(gameId) ?? [];
    const facts = this.memory.listKnowledge(gameId).filter((k) => ['enemy', 'obstacle', 'strategy', 'control'].includes(k.category) && k.content.length < 150);
    const openers = ['Hey buddy! 😊', 'Psst, dude! 🤫', 'Quick tip, pal! 💡', 'Ohh, good to know! 🧠', 'Heads up, champ! 👀', 'Pro tip, dude! 😎', 'Little secret! 🤐', 'Ooh, listen up! 🐧'];
    const cheers = [
      "You're doing great, dude! Keep that momentum going! 💪", 'Take your time, buddy, every jump counts! 🦘', "I'm right here watching your back! 🐧",
      'Ooh shiny! Collect those coins, they add up fast! 🪙', 'Pro tip: a running jump goes much farther! 🏃', "Stuck? Ask me anything in the chat, I'm happy to help! 💬",
      'Nice moves, dude! Keep an eye out for enemies ahead. 👀', 'Breathe, aim, jump. You can totally do this! 🌟',
    ];
    const pool: string[] = [...cheers];
    for (const k of facts) pool.push(`${openers[Math.floor(Math.random() * openers.length)]} ${k.title}: ${k.content}`);
    const options = pool.filter((t) => !recent.some((r) => r === t));
    if (!options.length) return null;
    const pick = options[Math.floor(Math.random() * options.length)];
    const text = pick.length > 160 ? `${pick.slice(0, 157)}...` : pick;
    this.recentTips.set(gameId, [...recent, pick].slice(-12));
    const a = this.games.get(gameId).adapter;
    let delivered = false;
    if (a.showMessage && a.isRunning()) { try { delivered = await a.showMessage(text, 4500); } catch { delivered = false; } }
    this.addChatLog(gameId, 'hint', text);
    return { text, delivered };
  }

  /** Automatic hints on the game window about every 5 s (fresh observation each time, nothing repeated). */
  setAutoHints(gameId: string, enabled: boolean, intervalMs?: number) {
    this.game(gameId);
    return enabled ? this.autoHints.enable(gameId, intervalMs) : this.autoHints.disable(gameId);
  }

  /** Which level the player is playing (optional: the level on screen is recognised automatically). */
  setLevelContext(gameId: string, levelId: string | undefined) {
    const rt = this.game(gameId);
    if (levelId && !rt.manifest.levels.some((l) => l.id === levelId)) throw badRequest(`Unknown level ${levelId}`);
    rt.adapter.setLevelContext?.(levelId);
    if (levelId) this.levelContexts.set(gameId, levelId);
    else this.levelContexts.delete(gameId);
    this.saveLiveContexts();
    return { levelId: levelId ?? null };
  }

  /**
   * The latest game state for the agents. While the player plays, the observer refreshes it continuously; otherwise
   * a fresh screenshot + perception is taken (nothing is launched or sent to the game).
   */
  async currentContext(gameId: string): Promise<GameObservation | null> {
    const inflight = this.contextInflight.get(gameId);
    if (inflight) return inflight;
    const p = this.observeContext(gameId).finally(() => this.contextInflight.delete(gameId));
    this.contextInflight.set(gameId, p);
    return p;
  }

  private async observeContext(gameId: string): Promise<GameObservation | null> {
    const rt = this.games.get(gameId);
    const caps = rt.adapter.getCapabilities();
    if (this.observer.isObserving(gameId)) {
      // Continuous observation is running: its latest observation is at most one tick old.
      const fresh = this.observer.latest(gameId, 1500);
      if (fresh) return fresh;
    }
    if (caps.screenshot && !caps.mock && !this.observer.isObserving(gameId)) {
      this.ensureLiveContext(gameId);
      if (!rt.adapter.isRunning() && caps.windowDetection) await rt.adapter.detectWindow().catch(() => undefined);
      if (rt.adapter.isRunning()) {
        try {
          const obs = await rt.adapter.observe();
          this.games.remember(gameId, obs);
          return obs;
        } catch (e) {
          this.log.warn('Fresh observation failed', { gameId, error: String(e) });
        }
      }
    }
    return this.games.currentObservation(gameId);
  }

  /** Live game status for the player's page: window, level on screen, observation, observed frame rate. */
  async liveStatus(gameId: string) {
    const rt = this.game(gameId);
    const caps = rt.adapter.getCapabilities();
    let window: WindowInfo = { found: false };
    if (caps.windowDetection && !caps.mock) {
      try { window = await rt.adapter.detectWindow(); } catch (e) { this.log.warn('Window detection failed', { gameId, error: String(e) }); }
    }
    const a = rt.adapter as { currentLevel?: string; currentLevelDetected?: boolean };
    return {
      gameId, name: rt.manifest.name, window, running: rt.adapter.isRunning(), mock: caps.mock, overlay: !!caps.overlay,
      level: a.currentLevel ? { id: a.currentLevel, name: rt.manifest.levels.find((l) => l.id === a.currentLevel)?.name ?? a.currentLevel, detected: !!a.currentLevelDetected } : null,
      observing: this.observer.isObserving(gameId), observation: this.watcher.stats(gameId), autoHints: this.autoHints.status(gameId),
      levels: rt.manifest.levels.map((l) => ({ id: l.id, name: l.name, index: l.index })),
    };
  }

  /**
   * The small RL status: current episode on this level, hazards observed in it, progress, and what learning is
   * doing. Every number comes from the observer's live session or the learning database.
   */
  rlStatus(gameId: string) {
    const rt = this.game(gameId);
    const ep = this.observer.episode(gameId);
    const levelId = ep?.levelId ?? (rt.adapter as { currentLevel?: string }).currentLevel ?? this.levelContexts.get(gameId);
    const level = levelId ? this.policies.getLevelStatus(gameId, levelId) : null;
    const counts = levelId ? this.memory.gameplayEventCountsByLevel(gameId, 'human').filter((c) => c.levelId === levelId) : [];
    const ended = counts.filter((c) => c.type === 'player_died' || c.type === 'level_complete').reduce((a, c) => a + c.count, 0);
    const lastLearning = this.observer.lastLearning as { at?: string; policyUpdates?: number } | null;
    const watch = this.watcher.stats(gameId);
    let status: string;
    let state: 'learning' | 'waiting' | 'idle';
    if (!this.observer.isObserving(gameId)) {
      state = 'idle';
      status = watch.windowFound ? 'SuperTux found: starting to observe…' : 'Waiting for SuperTux to start';
    } else if (!ep?.inLevel) {
      state = 'waiting';
      status = 'Watching: waiting for a level on screen';
    } else if (!ep.focused) {
      state = 'waiting';
      status = 'Paused learning: SuperTux does not have focus';
    } else {
      state = 'learning';
      status = 'Learning from your play';
    }
    return {
      gameId, state, status,
      level: levelId ? { id: levelId, name: rt.manifest.levels.find((l) => l.id === levelId)?.name ?? levelId } : null,
      // Episodes on this level = recorded deaths + completions (persisted), the current one is the next.
      episode: levelId ? ended + 1 : null,
      hazardsObserved: ep?.hazards ?? 0,
      hazardTypes: ep?.hazardTypes ?? [],
      progress: ep?.progress ?? null,
      bestProgress: ep?.bestProgress ?? null,
      deathsThisSession: ep?.deaths ?? 0,
      learned: level ? { states: level.states, humanTransitions: level.humanTransitions } : null,
      completions: levelId ? this.completionEvidence(gameId, levelId) : null,
      deathsRecorded: counts.filter((c) => c.type === 'player_died').reduce((a, c) => a + c.count, 0),
      trained: levelId ? this.trainedCriteria(gameId, levelId, level) : null,
      lastUpdate: lastLearning?.at ?? null,
    };
  }

  /** Recorded level completions for a level, by evidence source (observed on screen vs. SuperTux savegame). */
  private completionEvidence(gameId: string, levelId: string) {
    const rows = this.memory.db.prepare("SELECT cause, COUNT(*) AS n, MAX(created_at) AS last FROM gameplay_events WHERE game_id=? AND level_id=? AND type='level_complete' AND source='human' GROUP BY cause")
      .all(gameId, levelId) as Array<{ cause: string | null; n: number; last: string }>;
    const bySave = rows.filter((r) => (r.cause ?? '').startsWith('savegame'));
    return {
      total: rows.reduce((a, r) => a + r.n, 0),
      observedOnScreen: rows.filter((r) => !(r.cause ?? '').startsWith('savegame')).reduce((a, r) => a + r.n, 0),
      fromSavegame: bySave.reduce((a, r) => a + r.n, 0),
      last: rows.map((r) => r.last).sort().pop() ?? null,
    };
  }

  /**
   * Explicit, checkable criteria for calling a level "trained" from human play alone. Savegame completions are
   * evidence that the player finished the level, not RL successes, so they do not count toward these criteria.
   */
  private trainedCriteria(gameId: string, levelId: string, level: { states: number; humanTransitions: number } | null) {
    const ev = this.completionEvidence(gameId, levelId);
    const criteria = [
      { name: 'Recorded human transitions', target: 1500, actual: level?.humanTransitions ?? 0 },
      { name: 'Learned situations (states)', target: 150, actual: level?.states ?? 0 },
      { name: 'Completions observed during recorded play', target: 3, actual: ev.observedOnScreen },
    ].map((c) => ({ ...c, met: c.actual >= c.target }));
    return { met: criteria.every((c) => c.met), criteria };
  }

  /** Live agent activity: which agent is running / waiting / done and on what, plus the Super Agent's recent plans. */
  agents() {
    const llm = this.brain.deps.llm;
    return {
      harness: {
        llm: { enabled: llm.enabled, reason: llm.reason },
        observing: this.games.list().filter((g) => this.observer.isObserving(g.gameId)).map((g) => ({ gameId: g.gameId, ...this.watcher.stats(g.gameId) })),
      },
      ...this.brain.agents(),
    };
  }

  // ── Knowledge & history (Mastra Studio / diagnostics) ────────────────────
  knowledge(gameId: string, category?: KnowledgeCategory) {
    this.game(gameId);
    return this.memory.listKnowledge(gameId, { category });
  }

  /** Human-gameplay learning: what was recorded (persisted in the game database) and what the policy learned from it. */
  humanLearning(gameId: string) {
    const rt = this.game(gameId);
    return {
      gameId,
      database: join(this.dataDir, 'game-ai.db'),
      experiences: this.memory.experienceCounts(gameId),
      levels: rt.manifest.levels.map((l) => ({ ...this.policies.getLevelStatus(gameId, l.id), name: l.name, index: l.index })).filter((l) => l.humanTransitions > 0),
      eventCounts: this.memory.gameplayEventCounts(gameId, 'human'),
      recentEvents: this.memory.recentGameplayEvents(gameId, 40),
      recentActions: this.memory.recentPlayerActions(gameId, 'human', 60),
      deathCauses: this.memory.deathCauses(gameId),
      sessions: this.memory.listSessions(gameId, { mode: 'human', limit: 20 }),
      activeSession: this.observer.session(gameId),
    };
  }

  async status() {
    return {
      harness: { status: 'running', startedAt: this.startedAt.toISOString(), uptimeSec: Math.round((Date.now() - this.startedAt.getTime()) / 1000) },
      brain: this.brain.status(),
      games: this.listGames(),
    };
  }

  logs(opts: { limit?: number; level?: LogLevel; component?: string }) {
    return globalLogBuffer.list(opts);
  }

  async shutdown(): Promise<void> {
    this.autoHints.stopAll();
    await this.watcher.stop();
    for (const g of this.games.list()) {
      if (this.observer.isObserving(g.gameId)) await this.observer.stop(g.gameId);
      if (g.adapter.isRunning()) await g.adapter.shutdown();
    }
    this.memory.close();
    await this.brain.close();
  }
}

/** Registry used when none is given (tests): the development mock only. The server builds it from the installed games. */
export function defaultRegistry(): AdapterRegistry {
  const r = new AdapterRegistry();
  r.register(mockPlatformerFactory);
  return r;
}
