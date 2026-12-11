import type { AIBrain, GameMemoryStore, HumanTransition } from '@gaa/ai-brain';
import type { MenuCommand } from '@gaa/game-integration';
import { conflict, createLogger, type GameEvent, type GameObservation } from '@gaa/shared';
import type { GameSessionManager } from './game-session-manager';
import type { ModeController } from './mode-controller';
import type { PolicyRegistry } from './policy-registry';

interface PlaySession {
  sessionId: string;
  gameId: string;
  levelId?: string;
  steps: number;
  totalReward: number;
  deaths: number;
  maxProgress: number;
  buffer: HumanTransition[];
  events: GameEvent[];
  seen: Map<string, string>;
  /** Passive observation loop for real games (the human plays in the game window). */
  poller?: NodeJS.Timeout;
  polling?: boolean;
  passiveSteps: number;
  /** Tick of the last recorded transition: an observation at or before it is a duplicate and is skipped. */
  lastTick?: number;
  /** Transitions rejected as duplicate or invalid (not recorded, not learned from). */
  rejected: number;
  /** When transitions were last handed to the learning workflow (time-based flush, so a restart loses little). */
  lastFlushAt?: number;
  /** The current episode (one attempt at a level, until death or completion). */
  episode: { levelId?: string; hazards: Map<string, string>; progress?: number; bestProgress: number; inLevel: boolean };
  /** Whether the game window had focus at the last observation. */
  focused: boolean;
  /** Last observation and when it was taken. */
  latest?: { at: number; obs: GameObservation };
}

const HAZARD_KINDS = new Set(['enemy', 'hazard', 'gap']);
/** Hazards within this many tiles of the player count as observed (on screen, near the player). */
const HAZARD_RADIUS = 12;

const FLUSH_EVERY = 25;
/** Also save buffered transitions at least this often, so a server restart mid-session loses at most a few seconds. */
const FLUSH_MS = 5000;
const DEFAULT_POLL_MS = 100;
const SEEN_RADIUS = 8;

/**
 * Observes HUMAN gameplay only: records actions, computes rewards, builds transitions and
 * hands them to the Brain's learn-from-gameplay workflow. Every recorded action is tagged
 * source "human"; AI training never runs through this path (separate mode).
 */
export class GameplayObserver {
  private sessions = new Map<string, PlaySession>();
  private queue: Promise<unknown> = Promise.resolve();
  private log = createLogger('harness.observer');
  lastLearning: (Record<string, unknown> & { at: string }) | null = null;

  constructor(
    private readonly brain: AIBrain,
    private readonly memory: GameMemoryStore,
    private readonly games: GameSessionManager,
    private readonly modes: ModeController,
    private readonly policies: PolicyRegistry,
  ) {}

  isObserving(gameId: string): boolean {
    return this.sessions.has(gameId);
  }

  session(gameId: string) {
    const s = this.sessions.get(gameId);
    return s ? { sessionId: s.sessionId, levelId: s.levelId, steps: s.steps, deaths: s.deaths, totalReward: s.totalReward, maxProgress: s.maxProgress, passive: !!s.poller, passiveSteps: s.passiveSteps, rejected: s.rejected } : null;
  }

  async start(gameId: string, opts: { attachOnly?: boolean } = {}): Promise<GameObservation> {
    if (this.sessions.has(gameId)) return (await this.games.currentObservation(gameId))!;
    this.modes.enter(gameId, 'observing', 'human gameplay');
    try {
      const rt = this.games.get(gameId);
      await rt.adapter.launch(opts.attachOnly ? { attachOnly: true } : undefined);
      const obs = await rt.adapter.observe();
      const s = this.memory.startSession(gameId, 'human', obs.levelId);
      const session: PlaySession = {
        sessionId: s.id, gameId, levelId: obs.levelId, steps: 0, totalReward: 0, deaths: 0, maxProgress: 0, buffer: [], events: [], seen: new Map(), passiveSteps: 0, rejected: 0, lastFlushAt: Date.now(),
        episode: { levelId: obs.levelId, hazards: new Map(), bestProgress: 0, inLevel: false }, focused: false,
      };
      this.trackEpisode(session, obs);
      this.sessions.set(gameId, session);
      this.games.remember(gameId, obs);
      if (obs.levelId) this.policies.observing.set(gameId, obs.levelId);
      if (rt.adapter.getCapabilities().humanInput === 'os-polling' && rt.adapter.readHumanInput) this.startPassive(session);
      return obs;
    } catch (e) {
      this.modes.exit(gameId);
      throw e;
    }
  }

  async menu(gameId: string, command: MenuCommand): Promise<GameObservation> {
    const s = this.require(gameId);
    const rt = this.games.get(gameId);
    const obs = await rt.adapter.navigateMenu(command, 'human');
    if ((obs.levelId && obs.levelId !== s.levelId) || obs.events.some((e) => e.type === 'level_started')) {
      // A new episode starts: flush what was learned on the previous level.
      if (s.buffer.length) this.enqueueFlush(s, false);
      s.levelId = obs.levelId;
      this.memory.updateSession(s.sessionId, { levelId: obs.levelId });
      if (obs.levelId) this.policies.observing.set(gameId, obs.levelId);
    }
    this.games.remember(gameId, obs);
    return obs;
  }

  /**
   * Real games: the human plays in the game window, so we only OBSERVE. Every decision interval we read
   * the keys the human holds (only while the game window has focus) and the resulting game state, and
   * record a human transition. Nothing is ever sent to the game from here.
   */
  private startPassive(s: PlaySession): void {
    const rt = this.games.get(s.gameId);
    const ms = rt.adapter.getLearningHints?.().decisionIntervalMs ?? DEFAULT_POLL_MS;
    const tick = async () => {
      if (s.polling || !this.sessions.has(s.gameId)) return;
      s.polling = true;
      try {
        const prev = rt.lastObservation;
        const input = await rt.adapter.readHumanInput!();
        const obs = await rt.adapter.observe();
        this.recordCompletionEvidence(s, rt.adapter.completionEvidence?.() ?? []);
        s.focused = !!input?.focused;
        this.trackEpisode(s, obs);
        // A transition starts in gameplay; it may end in gameplay or in a terminal screen (death / level complete),
        // which is the most informative transition of an episode.
        const terminal = obs.done || obs.events.some((e) => e.type === 'player_died' || e.type === 'level_complete');
        const sameLevel = !prev?.levelId || !obs.levelId || prev.levelId === obs.levelId;
        if (input?.focused && prev?.screen === 'playing' && !prev.done && (obs.screen === 'playing' || terminal) && sameLevel) {
          const before = s.steps;
          this.recordStep(s, prev, input.actionId, obs, input.keys);
          if (s.steps > before) s.passiveSteps++;
        } else {
          // Restarts, deaths etc. seen outside a recorded step still belong to the player's session.
          if (input?.focused) this.recordEvents(s, obs, obs.levelId ?? s.levelId);
          this.games.remember(s.gameId, obs);
          if (obs.levelId && obs.levelId !== s.levelId) {
            if (s.buffer.length) this.enqueueFlush(s, false);
            s.levelId = obs.levelId;
            this.policies.observing.set(s.gameId, obs.levelId);
          }
        }
      } catch (e) {
        this.log.warn('Passive observation tick failed', { gameId: s.gameId, error: e instanceof Error ? e.message : String(e) });
      } finally {
        s.polling = false;
      }
    };
    s.poller = setInterval(() => void tick(), ms);
  }

  /** Apply one human action through our UI (UI-driven games such as the mock) and learn from its outcome. */
  async act(gameId: string, actionId: string): Promise<{ observation: GameObservation; reward: number }> {
    const s = this.require(gameId);
    const rt = this.games.get(gameId);
    if (rt.adapter.getCapabilities().humanInput === 'os-polling') {
      throw conflict(`${rt.manifest.name} is played in its own window; your inputs there are observed automatically.`);
    }
    const prev = rt.lastObservation;
    if (!prev || prev.screen !== 'playing') {
      const obs = await rt.adapter.observe();
      this.games.remember(gameId, obs);
      return { observation: obs, reward: 0 };
    }
    const obs = await rt.adapter.performAction(actionId, 'human');
    s.focused = true;
    this.trackEpisode(s, obs);
    const reward = this.recordStep(s, prev, actionId, obs);
    return { observation: obs, reward };
  }

  /** Record one HUMAN transition (prev --actionId--> obs): reward, experience, player action, learning flush. */
  /** Persist the observation's gameplay events (coins, deaths, restarts, completions...); progress ticks are skipped. */
  /**
   * Level completions from the game's own records (SuperTux savegame). Recorded as gameplay evidence in the human
   * session they belong to; never turned into an RL transition or reward. A completion already solved when the
   * player's game was attached (backfill) is recorded only if no completion exists for that level yet, and only
   * against the human session of that level that was running when the save was written.
   */
  private recordCompletionEvidence(s: PlaySession, events: GameEvent[]): void {
    for (const e of events) {
      const levelId = String(e.data?.levelId ?? '');
      if (!levelId) continue;
      const already = this.memory.gameplayEventCountsByLevel(s.gameId, 'human').some((c) => c.levelId === levelId && c.type === 'level_complete' && c.count > 0);
      let sessionId: string | undefined = s.sessionId;
      if (e.data?.backfill) {
        if (already) continue;
        const savedAt = Date.parse(String(e.data.savedAt));
        const match = this.memory.listSessions(s.gameId, { mode: 'human', limit: 200 })
          .find((x) => x.levelId === levelId && Date.parse(x.startedAt) <= savedAt && savedAt <= (x.endedAt ? Date.parse(x.endedAt) : Date.now()));
        sessionId = match?.id;
        if (!sessionId) { this.log.info('Level solved in the savegame, but no recorded human session covers it: not recorded', { gameId: s.gameId, levelId }); continue; }
      }
      this.memory.recordGameplayEvent({ sessionId, gameId: s.gameId, levelId, tick: e.tick, type: 'level_complete', source: 'human', cause: e.data?.backfill ? 'savegame (solved before this session was attached)' : 'savegame' });
      this.log.info('Level completion recorded (evidence from the SuperTux savegame)', { gameId: s.gameId, levelId, sessionId });
    }
  }

  private recordEvents(s: PlaySession, obs: GameObservation, levelId?: string): void {
    for (const e of obs.events) {
      if (e.type === 'progress') continue;
      this.memory.recordGameplayEvent({
        sessionId: s.sessionId, gameId: s.gameId, levelId, tick: obs.tick, type: e.type, source: 'human',
        entityType: e.entityType, cause: e.cause, x: obs.player?.position.x, y: obs.player?.position.y,
      });
    }
  }

  private recordStep(s: PlaySession, prev: GameObservation, actionId: string, obs: GameObservation, keys?: string[]): number {
    const gameId = s.gameId;
    const rt = this.games.get(gameId);
    const prevState = rt.encoder.encode(prev);
    const { total: reward } = rt.reward.compute(prev, obs);
    const next = rt.encoder.encode(obs);
    const died = obs.events.some((e) => e.type === 'player_died');
    const completed = obs.events.some((e) => e.type === 'level_complete');
    const timeUp = obs.done && !died && !completed;
    const done = died || completed || obs.done;
    const levelId = prev.levelId ?? s.levelId ?? 'unknown';

    // Never learn from a duplicate (same or older observation as the last recorded step) or an invalid
    // transition (no state, non-finite reward, unknown level or action).
    const duplicate = s.lastTick !== undefined && obs.tick <= s.lastTick && levelId === s.levelId;
    const invalid = !prevState.key || !next.key || !Number.isFinite(reward) || levelId === 'unknown' || !rt.manifest.actions.some((a) => a.id === actionId);
    if (duplicate || invalid) {
      s.rejected++;
      return 0;
    }
    s.lastTick = obs.tick;
    s.levelId = levelId;
    s.steps++;
    s.totalReward += reward;
    s.maxProgress = Math.max(s.maxProgress, obs.progress ?? 0);
    if (died) s.deaths++;
    s.events.push(...obs.events);
    for (const e of obs.entities) {
      if (obs.player && Math.abs(e.position.x - obs.player.position.x) <= SEEN_RADIUS) s.seen.set(e.type, e.kind);
    }
    s.buffer.push({
      stateKey: prevState.key, actionId, reward, nextStateKey: next.key, done,
      outcome: died ? 'death' : completed ? 'complete' : timeUp ? 'timeout' : undefined, source: 'human', tick: obs.tick,
    });
    this.memory.recordPlayerAction({ sessionId: s.sessionId, gameId, levelId, tick: obs.tick, actionId, source: 'human', stateKey: prevState.key, reward, x: obs.player?.position.x, y: obs.player?.position.y, keys });
    this.recordEvents(s, obs, levelId);
    this.games.remember(gameId, obs);

    if (obs.done) {
      this.memory.updateSession(s.sessionId, { outcome: obs.outcome, steps: s.steps, totalReward: s.totalReward, deaths: s.deaths, maxProgress: s.maxProgress });
      this.enqueueFlush(s, true, obs.outcome);
    } else if (s.buffer.length >= FLUSH_EVERY || died || Date.now() - (s.lastFlushAt ?? 0) >= FLUSH_MS) {
      this.enqueueFlush(s, false);
    }
    return reward;
  }

  private enqueueFlush(s: PlaySession, episodeEnded: boolean, outcome?: 'success' | 'failure'): void {
    s.lastFlushAt = Date.now();
    // Keep the session row current too (steps, deaths, best progress), not only at Stop.
    this.memory.updateSession(s.sessionId, { steps: s.steps, totalReward: s.totalReward, deaths: s.deaths, maxProgress: s.maxProgress });
    const transitions = s.buffer.splice(0);
    const events = s.events.splice(0);
    const seenEntities = [...s.seen.entries()].map(([type, kind]) => ({ type, kind }));
    s.seen.clear();
    const levelId = s.levelId;
    if (!levelId || (!transitions.length && !events.length)) return;
    const payload = { gameId: s.gameId, levelId, sessionId: s.sessionId, transitions, events, seenEntities, episodeEnded, outcome };
    this.queue = this.queue
      .then(() => this.brain.superAgent.learnFromGameplay({ kind: 'gameplay', payload }))
      .then((r) => {
        this.lastLearning = { ...r, at: new Date().toISOString() };
      })
      .catch((e) => this.log.error('Learning from gameplay failed', { error: e instanceof Error ? e.message : String(e) }));
  }

  /** Follow the current episode: level, hazards seen near the player, progress; a new episode starts after a death, a completion or a restart. */
  private trackEpisode(s: PlaySession, obs: GameObservation): void {
    s.latest = { at: Date.now(), obs };
    const ep = s.episode;
    const restarted = obs.events.some((e) => e.type === 'level_started');
    if (restarted || (obs.levelId && obs.levelId !== ep.levelId)) {
      s.episode = { levelId: obs.levelId, hazards: new Map(), bestProgress: 0, inLevel: obs.screen === 'playing' };
    }
    const cur = s.episode;
    cur.inLevel = obs.screen === 'playing' || obs.screen === 'game_over' || obs.screen === 'level_complete';
    if (typeof obs.progress === 'number') { cur.progress = obs.progress; cur.bestProgress = Math.max(cur.bestProgress, obs.progress); }
    if (obs.player) {
      for (const e of obs.entities) {
        if (HAZARD_KINDS.has(e.kind) && Math.abs(e.position.x - obs.player.position.x) <= HAZARD_RADIUS) cur.hazards.set(e.id, e.type);
      }
    }
    if (obs.events.some((e) => e.type === 'player_died' || e.type === 'level_complete')) {
      // The episode ended: the next observation in the level starts a new one.
      s.episode = { levelId: obs.levelId, hazards: new Map(), bestProgress: 0, inLevel: cur.inLevel, progress: cur.progress };
    }
  }

  /** The current episode of a game being observed (for the RL status). */
  episode(gameId: string) {
    const s = this.sessions.get(gameId);
    if (!s) return null;
    const ep = s.episode;
    return {
      levelId: ep.levelId, inLevel: ep.inLevel, focused: s.focused, hazards: ep.hazards.size, hazardTypes: [...new Set(ep.hazards.values())],
      progress: ep.progress ?? null, bestProgress: ep.bestProgress, deaths: s.deaths,
    };
  }

  /** The latest observation of an observed game, if taken within maxAgeMs. */
  latest(gameId: string, maxAgeMs: number): GameObservation | null {
    const l = this.sessions.get(gameId)?.latest;
    return l && Date.now() - l.at <= maxAgeMs ? l.obs : null;
  }

  /** Resolves when all queued learning work has completed. */
  async idle(): Promise<void> {
    await this.queue;
  }

  async stop(gameId: string): Promise<boolean> {
    const s = this.sessions.get(gameId);
    if (!s) return false;
    if (s.poller) clearInterval(s.poller);
    while (s.polling) await new Promise((r) => setTimeout(r, 5));
    this.enqueueFlush(s, false);
    await this.idle();
    this.memory.updateSession(s.sessionId, { steps: s.steps, totalReward: s.totalReward, deaths: s.deaths, maxProgress: s.maxProgress, endedAt: new Date().toISOString() });
    this.sessions.delete(gameId);
    this.policies.observing.delete(gameId);
    this.modes.exit(gameId, 'observing');
    return true;
  }

  private require(gameId: string): PlaySession {
    const s = this.sessions.get(gameId);
    if (!s) throw conflict(`No gameplay session for ${gameId}. Start playing first.`);
    return s;
  }
}
