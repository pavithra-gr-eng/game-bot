import {
  newId,
  type CheckpointDTO,
  type EpisodeRecordDTO,
  type EvaluationResultDTO,
  type GameManifest,
  type KnowledgeSource,
  type TrainingConfigDTO,
  type TrainingRunDTO,
  type TrainingStatus,
} from '@gaa/shared';
import { nowIso, openDatabase, transaction, type Db } from './database';
import { rankByRelevance } from './knowledge-search';

export type KnowledgeCategory =
  | 'overview'
  | 'control'
  | 'object'
  | 'enemy'
  | 'obstacle'
  | 'level'
  | 'objective'
  | 'strategy'
  | 'hint'
  | 'general';

export type KnowledgeOrigin = 'adapter' | 'observed' | 'rl' | 'user' | 'llm';

export interface KnowledgeItem {
  id: string;
  gameId: string;
  category: KnowledgeCategory;
  key: string;
  title: string;
  content: string;
  levelId?: string;
  source: KnowledgeOrigin;
  confidence: number;
  tags: string[];
  uses: number;
  createdAt: string;
  updatedAt: string;
}

export interface EntityKnowledge {
  gameId: string;
  levelId: string;
  entityType: string;
  kind: string;
  seenCount: number;
  encounterCount: number;
  defeatedCount: number;
  deathsCaused: number;
  firstSeen: string;
  lastSeen: string;
}

export interface GameplaySession {
  id: string;
  gameId: string;
  levelId?: string;
  mode: 'human' | 'ai_training' | 'ai_evaluation';
  startedAt: string;
  endedAt?: string;
  outcome?: string;
  steps: number;
  totalReward: number;
  deaths: number;
  maxProgress: number;
}

export interface ExperienceRecord {
  gameId: string;
  levelId: string;
  sessionId?: string;
  stateKey: string;
  actionId: string;
  reward: number;
  nextStateKey: string;
  done: boolean;
  outcome?: 'death' | 'complete' | 'timeout';
  source: 'human' | 'ai';
}

export interface StrategyRecord {
  id: string;
  gameId: string;
  levelId: string;
  situationKey: string;
  actionId: string;
  outcome: 'success' | 'failure';
  description: string;
  count: number;
  source: 'human' | 'ai' | 'rl_policy';
  updatedAt: string;
}

export interface WorkflowRunRecord {
  id: string;
  workflowId: string;
  gameId?: string;
  status: string;
  input?: unknown;
  outputSummary?: string;
  error?: string;
  steps?: Array<{ id: string; status: string }>;
  startedAt: string;
  durationMs?: number;
}

type Row = Record<string, any>;

const toBool = (v: unknown) => v === 1 || v === true;

/**
 * Game-scoped repository for everything the AI Brain remembers.
 * Every query filters by gameId, so integrated games never share knowledge.
 */
export class GameMemoryStore {
  readonly db: Db;

  constructor(pathOrDb: string | Db) {
    this.db = typeof pathOrDb === 'string' ? openDatabase(pathOrDb) : pathOrDb;
  }

  close(): void {
    this.db.close();
  }

  private all(sql: string, ...params: any[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private get(sql: string, ...params: any[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private run(sql: string, ...params: any[]) {
    return this.db.prepare(sql).run(...params);
  }

  // ── Games ───────────────────────────────────────────────────────────────
  registerGame(manifest: GameManifest, adapterId: string): void {
    this.run(
      `INSERT INTO games (game_id, name, adapter_id, is_mock, manifest_json, registered_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(game_id) DO UPDATE SET name=excluded.name, adapter_id=excluded.adapter_id, is_mock=excluded.is_mock, manifest_json=excluded.manifest_json`,
      manifest.gameId, manifest.name, adapterId, manifest.isMock ? 1 : 0, JSON.stringify(manifest), nowIso(),
    );
  }

  listGames(): Array<{ gameId: string; name: string; adapterId: string; isMock: boolean; registeredAt: string }> {
    return this.all('SELECT * FROM games ORDER BY registered_at').map((r) => ({
      gameId: r.game_id, name: r.name, adapterId: r.adapter_id, isMock: toBool(r.is_mock), registeredAt: r.registered_at,
    }));
  }

  // ── Knowledge ───────────────────────────────────────────────────────────
  upsertKnowledge(
    gameId: string,
    k: { category: KnowledgeCategory; key: string; title: string; content: string; levelId?: string; source: KnowledgeOrigin; confidence: number; tags?: string[] },
  ): KnowledgeItem {
    const now = nowIso();
    const existing = this.get('SELECT id, created_at FROM knowledge WHERE game_id=? AND category=? AND key=?', gameId, k.category, k.key);
    const id = existing?.id ?? newId('kn');
    this.run(
      `INSERT INTO knowledge (id, game_id, category, key, title, content, level_id, source, confidence, tags, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(game_id, category, key) DO UPDATE SET title=excluded.title, content=excluded.content, level_id=excluded.level_id,
         source=excluded.source, confidence=excluded.confidence, tags=excluded.tags, updated_at=excluded.updated_at`,
      id, gameId, k.category, k.key, k.title, k.content, k.levelId ?? null, k.source, k.confidence, (k.tags ?? []).join(' '), existing?.created_at ?? now, now,
    );
    return this.getKnowledge(gameId, id)!;
  }

  getKnowledge(gameId: string, id: string): KnowledgeItem | undefined {
    const r = this.get('SELECT * FROM knowledge WHERE game_id=? AND id=?', gameId, id);
    return r ? mapKnowledge(r) : undefined;
  }

  listKnowledge(gameId: string, opts: { category?: KnowledgeCategory; levelId?: string } = {}): KnowledgeItem[] {
    let sql = 'SELECT * FROM knowledge WHERE game_id=?';
    const p: any[] = [gameId];
    if (opts.category) { sql += ' AND category=?'; p.push(opts.category); }
    if (opts.levelId) { sql += ' AND (level_id=? OR level_id IS NULL)'; p.push(opts.levelId); }
    return this.all(sql + ' ORDER BY category, title', ...p).map(mapKnowledge);
  }

  searchKnowledge(
    gameId: string,
    query: string,
    opts: { categories?: KnowledgeCategory[]; levelId?: string; limit?: number } = {},
  ): Array<KnowledgeItem & { score: number }> {
    const items = this.listKnowledge(gameId).filter(
      (k) => (!opts.categories || opts.categories.includes(k.category)) && (!opts.levelId || !k.levelId || k.levelId === opts.levelId),
    );
    const ranked = rankByRelevance(
      query,
      items.map((k) => ({ ...k, text: `${k.title} ${k.title} ${k.content} ${k.tags.join(' ')}`, boost: 0.5 + k.confidence / 2 })),
      opts.limit ?? 5,
    );
    if (ranked.length) {
      const stmt = this.db.prepare('UPDATE knowledge SET uses = uses + 1 WHERE id=?');
      ranked.forEach((r) => stmt.run(r.id));
    }
    return ranked.map(({ text: _t, boost: _b, ...rest }) => rest as KnowledgeItem & { score: number });
  }

  // ── Objects / enemies / obstacles encountered ──────────────────────────
  recordEntityStats(
    gameId: string,
    levelId: string,
    entityType: string,
    kind: string,
    delta: { seen?: number; encounter?: number; defeated?: number; deathsCaused?: number },
  ): void {
    const now = nowIso();
    this.run(
      `INSERT INTO entity_knowledge (game_id, level_id, entity_type, kind, seen_count, encounter_count, defeated_count, deaths_caused, first_seen, last_seen)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(game_id, level_id, entity_type) DO UPDATE SET
         seen_count = seen_count + excluded.seen_count, encounter_count = encounter_count + excluded.encounter_count,
         defeated_count = defeated_count + excluded.defeated_count, deaths_caused = deaths_caused + excluded.deaths_caused,
         last_seen = excluded.last_seen`,
      gameId, levelId, entityType, kind, delta.seen ?? 0, delta.encounter ?? 0, delta.defeated ?? 0, delta.deathsCaused ?? 0, now, now,
    );
  }

  listEntityKnowledge(gameId: string, levelId?: string): EntityKnowledge[] {
    const rows = levelId
      ? this.all('SELECT * FROM entity_knowledge WHERE game_id=? AND level_id=? ORDER BY deaths_caused DESC, seen_count DESC', gameId, levelId)
      : this.all('SELECT * FROM entity_knowledge WHERE game_id=? ORDER BY level_id, deaths_caused DESC', gameId);
    return rows.map((r) => ({
      gameId: r.game_id, levelId: r.level_id, entityType: r.entity_type, kind: r.kind, seenCount: r.seen_count,
      encounterCount: r.encounter_count, defeatedCount: r.defeated_count, deathsCaused: r.deaths_caused, firstSeen: r.first_seen, lastSeen: r.last_seen,
    }));
  }

  // ── Gameplay sessions & player actions ─────────────────────────────────
  startSession(gameId: string, mode: GameplaySession['mode'], levelId?: string): GameplaySession {
    const id = newId('ses');
    this.run('INSERT INTO gameplay_sessions (id, game_id, level_id, mode, started_at) VALUES (?,?,?,?,?)', id, gameId, levelId ?? null, mode, nowIso());
    return this.getSession(id)!;
  }

  updateSession(id: string, patch: Partial<Pick<GameplaySession, 'levelId' | 'outcome' | 'steps' | 'totalReward' | 'deaths' | 'maxProgress' | 'endedAt'>>): void {
    const s = this.getSession(id);
    if (!s) return;
    const m = { ...s, ...patch };
    this.run(
      'UPDATE gameplay_sessions SET level_id=?, outcome=?, steps=?, total_reward=?, deaths=?, max_progress=?, ended_at=? WHERE id=?',
      m.levelId ?? null, m.outcome ?? null, m.steps, m.totalReward, m.deaths, m.maxProgress, m.endedAt ?? null, id,
    );
  }

  getSession(id: string): GameplaySession | undefined {
    const r = this.get('SELECT * FROM gameplay_sessions WHERE id=?', id);
    return r ? mapSession(r) : undefined;
  }

  listSessions(gameId: string, opts: { mode?: GameplaySession['mode']; limit?: number } = {}): GameplaySession[] {
    const rows = opts.mode
      ? this.all('SELECT * FROM gameplay_sessions WHERE game_id=? AND mode=? ORDER BY started_at DESC LIMIT ?', gameId, opts.mode, opts.limit ?? 50)
      : this.all('SELECT * FROM gameplay_sessions WHERE game_id=? ORDER BY started_at DESC LIMIT ?', gameId, opts.limit ?? 50);
    return rows.map(mapSession);
  }

  recordPlayerAction(a: { sessionId: string; gameId: string; levelId?: string; tick: number; actionId: string; source: 'human' | 'ai'; stateKey?: string; reward?: number; x?: number; y?: number; keys?: string[] }): void {
    this.run(
      'INSERT INTO player_actions (session_id, game_id, level_id, tick, action_id, source, state_key, reward, created_at, x, y, keys) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      a.sessionId, a.gameId, a.levelId ?? null, a.tick, a.actionId, a.source, a.stateKey ?? null, a.reward ?? null, nowIso(), a.x ?? null, a.y ?? null, a.keys?.length ? a.keys.join('+') : null,
    );
  }

  /** Gameplay events observed in a session (progress ticks are not stored). */
  recordGameplayEvent(e: { sessionId: string; gameId: string; levelId?: string; tick: number; type: string; source: 'human' | 'ai'; entityType?: string; cause?: string; x?: number; y?: number }): void {
    this.run(
      'INSERT INTO gameplay_events (session_id, game_id, level_id, tick, type, source, entity_type, cause, x, y, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      e.sessionId, e.gameId, e.levelId ?? null, e.tick, e.type, e.source, e.entityType ?? null, e.cause ?? null, e.x ?? null, e.y ?? null, nowIso(),
    );
  }

  gameplayEventCounts(gameId: string, source: 'human' | 'ai' = 'human'): Array<{ type: string; count: number }> {
    return this.all('SELECT type, COUNT(*) c FROM gameplay_events WHERE game_id=? AND source=? GROUP BY type ORDER BY c DESC', gameId, source).map((r) => ({ type: String(r.type), count: Number(r.c) }));
  }

  /** Event counts per level (deaths, completions, restarts... per level). */
  gameplayEventCountsByLevel(gameId: string, source: 'human' | 'ai' = 'human'): Array<{ levelId: string; type: string; count: number }> {
    return this.all('SELECT level_id, type, COUNT(*) c FROM gameplay_events WHERE game_id=? AND source=? GROUP BY level_id, type', gameId, source)
      .map((r) => ({ levelId: String(r.level_id ?? ''), type: String(r.type), count: Number(r.c) }));
  }

  recentGameplayEvents(gameId: string, limit = 50): Array<{ id: number; sessionId: string; levelId: string | null; type: string; entityType: string | null; cause: string | null; x: number | null; y: number | null; createdAt: string }> {
    return this.all('SELECT * FROM gameplay_events WHERE game_id=? ORDER BY id DESC LIMIT ?', gameId, limit).map((r) => ({
      id: Number(r.id), sessionId: String(r.session_id), levelId: (r.level_id as string) ?? null, type: String(r.type), entityType: (r.entity_type as string) ?? null,
      cause: (r.cause as string) ?? null, x: (r.x as number) ?? null, y: (r.y as number) ?? null, createdAt: String(r.created_at),
    }));
  }

  /** Most recent recorded actions with the player's position (movement trace). */
  recentPlayerActions(gameId: string, source: 'human' | 'ai' = 'human', limit = 100): Array<{ sessionId: string; levelId: string | null; tick: number; actionId: string; keys: string | null; x: number | null; y: number | null; reward: number | null; createdAt: string }> {
    return this.all('SELECT * FROM player_actions WHERE game_id=? AND source=? ORDER BY id DESC LIMIT ?', gameId, source, limit).map((r) => ({
      sessionId: String(r.session_id), levelId: (r.level_id as string) ?? null, tick: Number(r.tick), actionId: String(r.action_id), keys: (r.keys as string) ?? null,
      x: (r.x as number) ?? null, y: (r.y as number) ?? null, reward: (r.reward as number) ?? null, createdAt: String(r.created_at),
    }));
  }

  actionHistogram(gameId: string, source: 'human' | 'ai' = 'human'): Array<{ actionId: string; count: number }> {
    return this.all('SELECT action_id, COUNT(*) c FROM player_actions WHERE game_id=? AND source=? GROUP BY action_id ORDER BY c DESC', gameId, source)
      .map((r) => ({ actionId: r.action_id, count: r.c }));
  }

  // ── Experiences (RL transitions) ───────────────────────────────────────
  recordExperiences(batch: ExperienceRecord[]): void {
    if (!batch.length) return;
    const stmt = this.db.prepare(
      'INSERT INTO experiences (game_id, level_id, session_id, state_key, action_id, reward, next_state_key, done, outcome, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    const now = nowIso();
    transaction(this.db, () => {
      for (const e of batch) {
        stmt.run(e.gameId, e.levelId, e.sessionId ?? null, e.stateKey, e.actionId, e.reward, e.nextStateKey, e.done ? 1 : 0, e.outcome ?? null, e.source, now);
      }
    });
  }

  listExperiences(gameId: string, levelId: string, opts: { source?: 'human' | 'ai'; limit?: number } = {}): ExperienceRecord[] {
    const p: any[] = [gameId, levelId];
    let sql = 'SELECT * FROM experiences WHERE game_id=? AND level_id=?';
    if (opts.source) { sql += ' AND source=?'; p.push(opts.source); }
    sql += ' ORDER BY id ASC LIMIT ?';
    p.push(opts.limit ?? 100_000);
    return this.all(sql, ...p).map((r) => ({
      gameId: r.game_id, levelId: r.level_id, sessionId: r.session_id ?? undefined, stateKey: r.state_key, actionId: r.action_id,
      reward: r.reward, nextStateKey: r.next_state_key, done: toBool(r.done), outcome: r.outcome ?? undefined, source: r.source,
    }));
  }

  /** Outcome statistics for taking `actionId` in `stateKey` — used by the Verification Agent. */
  experienceOutcomeStats(gameId: string, levelId: string, stateKey: string, actionId: string): { samples: number; deaths: number; completions: number; meanReward: number } {
    const r = this.get(
      `SELECT COUNT(*) n, SUM(CASE WHEN outcome='death' THEN 1 ELSE 0 END) d, SUM(CASE WHEN outcome='complete' THEN 1 ELSE 0 END) c, AVG(reward) m
       FROM experiences WHERE game_id=? AND level_id=? AND state_key=? AND action_id=?`,
      gameId, levelId, stateKey, actionId,
    )!;
    return { samples: r.n ?? 0, deaths: r.d ?? 0, completions: r.c ?? 0, meanReward: r.m ?? 0 };
  }

  /** Highest experience row id for a level/source (the human-learning high-water mark). */
  maxExperienceId(gameId: string, levelId: string, source: 'human' | 'ai'): number {
    return this.get('SELECT MAX(id) m FROM experiences WHERE game_id=? AND level_id=? AND source=?', gameId, levelId, source)?.m ?? 0;
  }

  /** Experiences recorded after a high-water mark (used to replay human learning after a restart). */
  experiencesAfter(gameId: string, levelId: string, afterId: number, source: 'human' | 'ai', limit = 200_000): Array<ExperienceRecord & { id: number }> {
    return this.all('SELECT * FROM experiences WHERE game_id=? AND level_id=? AND source=? AND id>? ORDER BY id ASC LIMIT ?', gameId, levelId, source, afterId, limit).map((r) => ({
      id: r.id, gameId: r.game_id, levelId: r.level_id, sessionId: r.session_id ?? undefined, stateKey: r.state_key, actionId: r.action_id,
      reward: r.reward, nextStateKey: r.next_state_key, done: toBool(r.done), outcome: r.outcome ?? undefined, source: r.source,
    }));
  }

  experienceCounts(gameId: string, levelId?: string): { human: number; ai: number } {
    const rows = levelId
      ? this.all('SELECT source, COUNT(*) c FROM experiences WHERE game_id=? AND level_id=? GROUP BY source', gameId, levelId)
      : this.all('SELECT source, COUNT(*) c FROM experiences WHERE game_id=? GROUP BY source', gameId);
    const out = { human: 0, ai: 0 };
    rows.forEach((r) => (out[r.source as 'human' | 'ai'] = r.c));
    return out;
  }

  deathCauses(gameId: string, levelId?: string): Array<{ levelId: string; cause: string; count: number }> {
    const rows = this.all(
      `SELECT level_id, entity_type, deaths_caused FROM entity_knowledge WHERE game_id=? ${levelId ? 'AND level_id=?' : ''} AND deaths_caused > 0 ORDER BY deaths_caused DESC`,
      ...(levelId ? [gameId, levelId] : [gameId]),
    );
    return rows.map((r) => ({ levelId: r.level_id, cause: r.entity_type, count: r.deaths_caused }));
  }

  // ── Strategies ─────────────────────────────────────────────────────────
  upsertStrategy(s: Omit<StrategyRecord, 'id' | 'updatedAt' | 'count'> & { increment?: number }): void {
    this.run(
      `INSERT INTO strategies (id, game_id, level_id, situation_key, action_id, outcome, description, count, source, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(game_id, level_id, situation_key, action_id, outcome, source) DO UPDATE SET count = count + excluded.count,
         description = excluded.description, updated_at = excluded.updated_at`,
      newId('st'), s.gameId, s.levelId, s.situationKey, s.actionId, s.outcome, s.description, s.increment ?? 1, s.source, nowIso(),
    );
  }

  listStrategies(gameId: string, opts: { levelId?: string; situationKey?: string; outcome?: 'success' | 'failure'; limit?: number } = {}): StrategyRecord[] {
    const p: any[] = [gameId];
    let sql = 'SELECT * FROM strategies WHERE game_id=?';
    if (opts.levelId) { sql += ' AND level_id=?'; p.push(opts.levelId); }
    if (opts.situationKey) { sql += ' AND situation_key=?'; p.push(opts.situationKey); }
    if (opts.outcome) { sql += ' AND outcome=?'; p.push(opts.outcome); }
    sql += ' ORDER BY count DESC LIMIT ?';
    p.push(opts.limit ?? 50);
    return this.all(sql, ...p).map((r) => ({
      id: r.id, gameId: r.game_id, levelId: r.level_id, situationKey: r.situation_key, actionId: r.action_id, outcome: r.outcome,
      description: r.description, count: r.count, source: r.source, updatedAt: r.updated_at,
    }));
  }

  // ── Questions & hints ──────────────────────────────────────────────────
  recordQuestion(q: { gameId: string; sessionId?: string; question: string; intent: string; answer: string; source: KnowledgeSource; confidence: number }): string {
    const id = newId('q');
    this.run('INSERT INTO questions (id, game_id, session_id, question, intent, answer, source, confidence, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, q.gameId, q.sessionId ?? null, q.question, q.intent, q.answer, q.source, q.confidence, nowIso());
    return id;
  }

  listQuestions(gameId: string, limit = 50): Array<{ id: string; question: string; intent: string; answer: string; source: string; confidence: number; createdAt: string }> {
    return this.all('SELECT * FROM questions WHERE game_id=? ORDER BY created_at DESC LIMIT ?', gameId, limit).map((r) => ({
      id: r.id, question: r.question, intent: r.intent, answer: r.answer, source: r.source, confidence: r.confidence, createdAt: r.created_at,
    }));
  }

  recordHint(h: { gameId: string; levelId?: string; sessionId?: string; kind: 'manual' | 'continuous' | 'full'; fingerprint: string; text: string; source: KnowledgeSource; confidence: number }): { id: string; createdAt: string } {
    const id = newId('hint');
    const createdAt = nowIso();
    this.run('INSERT INTO hints (id, game_id, level_id, kind, fingerprint, text, source, confidence, created_at, session_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, h.gameId, h.levelId ?? null, h.kind, h.fingerprint, h.text, h.source, h.confidence, createdAt, h.sessionId ?? null);
    return { id, createdAt };
  }

  /** Whether a hint with this fingerprint was already shown (to this session, if given) within the window. */
  hintShownRecently(gameId: string, fingerprint: string, opts: { sessionId?: string; withinMs: number; kinds?: string[] }): boolean {
    const since = new Date(Date.now() - opts.withinMs).toISOString();
    const kinds = opts.kinds ?? ['continuous'];
    const r = this.get(
      `SELECT COUNT(*) c FROM hints WHERE game_id=? AND fingerprint=? AND created_at>=? AND kind IN (${kinds.map(() => '?').join(',')})${opts.sessionId ? ' AND session_id=?' : ''}`,
      gameId, fingerprint, since, ...kinds, ...(opts.sessionId ? [opts.sessionId] : []),
    );
    return (r?.c ?? 0) > 0;
  }

  listHints(gameId: string, limit = 50): Array<{ id: string; kind: string; text: string; source: string; levelId?: string; createdAt: string }> {
    return this.all('SELECT * FROM hints WHERE game_id=? ORDER BY created_at DESC LIMIT ?', gameId, limit).map((r) => ({
      id: r.id, kind: r.kind, text: r.text, source: r.source, levelId: r.level_id ?? undefined, createdAt: r.created_at,
    }));
  }

  // ── Training runs, episodes, evaluations ───────────────────────────────
  createTrainingRun(r: { gameId: string; levelId: string; config: TrainingConfigDTO; startEpisode: number; resumedFrom?: string }): TrainingRunDTO {
    const id = newId('run');
    this.run('INSERT INTO training_runs (id, game_id, level_id, status, config_json, start_episode, episodes_completed, resumed_from, started_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, r.gameId, r.levelId, 'running', JSON.stringify(r.config), r.startEpisode, r.startEpisode, r.resumedFrom ?? null, nowIso());
    return this.getTrainingRun(id)!;
  }

  updateTrainingRun(id: string, patch: { status?: TrainingRunDTO['status']; stopReason?: string; episodesCompleted?: number; ready?: boolean; bestEvalId?: string; aiTransitions?: number; ended?: boolean }): void {
    const sets: string[] = [];
    const p: any[] = [];
    if (patch.status) { sets.push('status=?'); p.push(patch.status); }
    if (patch.stopReason !== undefined) { sets.push('stop_reason=?'); p.push(patch.stopReason); }
    if (patch.episodesCompleted !== undefined) { sets.push('episodes_completed=?'); p.push(patch.episodesCompleted); }
    if (patch.ready !== undefined) { sets.push('ready=?'); p.push(patch.ready ? 1 : 0); }
    if (patch.bestEvalId !== undefined) { sets.push('best_eval_id=?'); p.push(patch.bestEvalId); }
    if (patch.aiTransitions !== undefined) { sets.push('ai_transitions=?'); p.push(patch.aiTransitions); }
    if (patch.ended) { sets.push('ended_at=?'); p.push(nowIso()); }
    if (!sets.length) return;
    p.push(id);
    this.run(`UPDATE training_runs SET ${sets.join(', ')} WHERE id=?`, ...p);
  }

  getTrainingRun(id: string): TrainingRunDTO | undefined {
    const r = this.get('SELECT * FROM training_runs WHERE id=?', id);
    return r ? this.mapRun(r) : undefined;
  }

  listTrainingRuns(gameId: string, levelId?: string, limit = 50): TrainingRunDTO[] {
    const rows = levelId
      ? this.all('SELECT * FROM training_runs WHERE game_id=? AND level_id=? ORDER BY started_at DESC LIMIT ?', gameId, levelId, limit)
      : this.all('SELECT * FROM training_runs WHERE game_id=? ORDER BY started_at DESC LIMIT ?', gameId, limit);
    return rows.map((r) => this.mapRun(r));
  }

  /** Mark runs left "running" by a previous server process as stopped (crash recovery). */
  recoverInterruptedRuns(): number {
    const res = this.run(`UPDATE training_runs SET status='stopped', stop_reason='server_restart', ended_at=? WHERE status='running'`, nowIso());
    return Number(res.changes);
  }

  private mapRun(r: Row): TrainingRunDTO {
    const best = r.best_eval_id ? this.getEvaluation(r.best_eval_id) : undefined;
    return {
      id: r.id, gameId: r.game_id, levelId: r.level_id, status: r.status, stopReason: r.stop_reason ?? undefined,
      config: JSON.parse(r.config_json), episodesCompleted: r.episodes_completed, aiTransitions: r.ai_transitions, resumedFromCheckpointId: r.resumed_from ?? undefined,
      bestEvaluation: best, readyForUse: toBool(r.ready), startedAt: r.started_at, endedAt: r.ended_at ?? undefined,
    };
  }

  recordEpisodes(runId: string, eps: EpisodeRecordDTO[]): void {
    if (!eps.length) return;
    const stmt = this.db.prepare('INSERT OR REPLACE INTO episodes (run_id, episode, total_reward, steps, outcome, epsilon, progress) VALUES (?,?,?,?,?,?,?)');
    transaction(this.db, () => eps.forEach((e) => stmt.run(runId, e.episode, e.totalReward, e.steps, e.outcome, e.epsilon, e.progress)));
  }

  listEpisodes(runId: string, opts: { sinceEpisode?: number; maxPoints?: number } = {}): EpisodeRecordDTO[] {
    const rows = this.all('SELECT * FROM episodes WHERE run_id=? AND episode > ? ORDER BY episode', runId, opts.sinceEpisode ?? -1);
    const mapped = rows.map((r) => ({ episode: r.episode, totalReward: r.total_reward, steps: r.steps, outcome: r.outcome, epsilon: r.epsilon, progress: r.progress }));
    const max = opts.maxPoints;
    if (!max || mapped.length <= max) return mapped;
    const stride = Math.ceil(mapped.length / max);
    return mapped.filter((_, i) => i % stride === 0 || i === mapped.length - 1);
  }

  recordEvaluation(e: Omit<EvaluationResultDTO, 'id' | 'createdAt'> & { meanProgress: number }): EvaluationResultDTO {
    const id = newId('eval');
    this.run(
      `INSERT INTO evaluations (id, run_id, game_id, level_id, after_episode, episodes, success_rate, mean_reward, reward_std, mean_steps, mean_progress, consistency, passed, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, e.runId, e.gameId, e.levelId, e.afterEpisode, e.episodes, e.successRate, e.meanReward, e.rewardStdDev, e.meanSteps, e.meanProgress, e.consistency, e.passed ? 1 : 0, nowIso(),
    );
    return this.getEvaluation(id)!;
  }

  getEvaluation(id: string): EvaluationResultDTO | undefined {
    const r = this.get('SELECT * FROM evaluations WHERE id=?', id);
    return r ? mapEval(r) : undefined;
  }

  listEvaluations(gameId: string, opts: { runId?: string; levelId?: string; limit?: number } = {}): EvaluationResultDTO[] {
    const p: any[] = [gameId];
    let sql = 'SELECT * FROM evaluations WHERE game_id=?';
    if (opts.runId) { sql += ' AND run_id=?'; p.push(opts.runId); }
    if (opts.levelId) { sql += ' AND level_id=?'; p.push(opts.levelId); }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    p.push(opts.limit ?? 100);
    return this.all(sql, ...p).map(mapEval);
  }

  // ── Checkpoints ────────────────────────────────────────────────────────
  saveCheckpoint(c: Omit<CheckpointDTO, 'id' | 'createdAt' | 'isBest'> & { payload: unknown }): CheckpointDTO {
    const id = newId('ckpt');
    this.run(
      `INSERT INTO checkpoints (id, game_id, level_id, run_id, episode, states, success_rate, mean_reward, consistency, trained, is_best, source, payload_json, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,?)`,
      id, c.gameId, c.levelId, c.runId ?? null, c.episode, c.states, c.successRate, c.meanReward, c.consistency, c.trained ? 1 : 0, c.source, JSON.stringify(c.payload), nowIso(),
    );
    return this.getCheckpoint(id)!;
  }

  markBestCheckpoint(gameId: string, levelId: string, id: string): void {
    transaction(this.db, () => {
      this.run('UPDATE checkpoints SET is_best=0 WHERE game_id=? AND level_id=?', gameId, levelId);
      this.run('UPDATE checkpoints SET is_best=1 WHERE id=? AND game_id=?', id, gameId);
    });
  }

  getCheckpoint(id: string): CheckpointDTO | undefined {
    const r = this.get('SELECT * FROM checkpoints WHERE id=?', id);
    return r ? mapCheckpoint(r) : undefined;
  }

  getCheckpointPayload<T = unknown>(id: string): T | undefined {
    const r = this.get('SELECT payload_json FROM checkpoints WHERE id=?', id);
    return r ? (JSON.parse(r.payload_json) as T) : undefined;
  }

  /** Evaluated snapshots (the rolling human-learning "working" checkpoint is listed only when includeWorking). */
  listCheckpoints(gameId: string, levelId?: string, limit = 100, includeWorking = false): CheckpointDTO[] {
    const kind = includeWorking ? '' : " AND kind='snapshot'";
    const rows = levelId
      ? this.all(`SELECT * FROM checkpoints WHERE game_id=? AND level_id=?${kind} ORDER BY created_at DESC, rowid DESC LIMIT ?`, gameId, levelId, limit)
      : this.all(`SELECT * FROM checkpoints WHERE game_id=?${kind} ORDER BY created_at DESC, rowid DESC LIMIT ?`, gameId, limit);
    return rows.map(mapCheckpoint);
  }

  bestCheckpoint(gameId: string, levelId: string): CheckpointDTO | undefined {
    const r = this.get("SELECT * FROM checkpoints WHERE game_id=? AND level_id=? AND is_best=1 AND kind='snapshot' ORDER BY created_at DESC LIMIT 1", gameId, levelId);
    return r ? mapCheckpoint(r) : undefined;
  }

  latestCheckpoint(gameId: string, levelId: string): CheckpointDTO | undefined {
    const r = this.get("SELECT * FROM checkpoints WHERE game_id=? AND level_id=? AND kind='snapshot' ORDER BY created_at DESC, rowid DESC LIMIT 1", gameId, levelId);
    return r ? mapCheckpoint(r) : undefined;
  }

  /** The single rolling checkpoint holding human-gameplay learning not yet captured by an evaluated snapshot. */
  workingCheckpoint(gameId: string, levelId: string): CheckpointDTO | undefined {
    const r = this.get("SELECT * FROM checkpoints WHERE game_id=? AND level_id=? AND kind='working' LIMIT 1", gameId, levelId);
    return r ? mapCheckpoint(r) : undefined;
  }

  /** Insert or update (in place) the level's working checkpoint — one row per level, never a growing list. */
  upsertWorkingCheckpoint(c: { gameId: string; levelId: string; states: number; episode: number; payload: unknown }): CheckpointDTO {
    const existing = this.workingCheckpoint(c.gameId, c.levelId);
    const now = nowIso();
    if (existing) {
      this.run('UPDATE checkpoints SET states=?, episode=?, payload_json=?, updated_at=? WHERE id=?', c.states, c.episode, JSON.stringify(c.payload), now, existing.id);
      return this.getCheckpoint(existing.id)!;
    }
    const id = newId('ckpt');
    this.run(
      `INSERT INTO checkpoints (id, game_id, level_id, run_id, episode, states, success_rate, mean_reward, consistency, trained, is_best, source, payload_json, created_at, kind, updated_at)
       VALUES (?,?,?,NULL,?,?,0,0,0,0,0,'human_gameplay',?,?,'working',?)`,
      id, c.gameId, c.levelId, c.episode, c.states, JSON.stringify(c.payload), now, now,
    );
    return this.getCheckpoint(id)!;
  }

  deleteWorkingCheckpoint(gameId: string, levelId: string): void {
    this.run("DELETE FROM checkpoints WHERE game_id=? AND level_id=? AND kind='working'", gameId, levelId);
  }

  // ── Level learning status ──────────────────────────────────────────────
  setLevelStatus(gameId: string, levelId: string, status: TrainingStatus, reason: string): void {
    this.run(
      `INSERT INTO level_status (game_id, level_id, status, reason, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(game_id, level_id) DO UPDATE SET status=excluded.status, reason=excluded.reason, updated_at=excluded.updated_at`,
      gameId, levelId, status, reason, nowIso(),
    );
  }

  getLevelStatus(gameId: string, levelId: string): { status: TrainingStatus; reason: string; updatedAt: string } | undefined {
    const r = this.get('SELECT * FROM level_status WHERE game_id=? AND level_id=?', gameId, levelId);
    return r ? { status: r.status, reason: r.reason, updatedAt: r.updated_at } : undefined;
  }

  // ── Workflow runs (observability) ──────────────────────────────────────
  recordWorkflowRun(w: WorkflowRunRecord): void {
    this.run(
      'INSERT OR REPLACE INTO workflow_runs (id, workflow_id, game_id, status, input_json, output_summary, error, steps_json, started_at, duration_ms) VALUES (?,?,?,?,?,?,?,?,?,?)',
      w.id, w.workflowId, w.gameId ?? null, w.status, w.input === undefined ? null : JSON.stringify(w.input).slice(0, 4000), w.outputSummary ?? null,
      w.error ?? null, w.steps ? JSON.stringify(w.steps) : null, w.startedAt, w.durationMs ?? null,
    );
  }

  listWorkflowRuns(opts: { workflowId?: string; gameId?: string; limit?: number } = {}): WorkflowRunRecord[] {
    const p: any[] = [];
    const where: string[] = [];
    if (opts.workflowId) { where.push('workflow_id=?'); p.push(opts.workflowId); }
    if (opts.gameId) { where.push('game_id=?'); p.push(opts.gameId); }
    p.push(opts.limit ?? 100);
    return this.all(`SELECT * FROM workflow_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY started_at DESC LIMIT ?`, ...p).map((r) => ({
      id: r.id, workflowId: r.workflow_id, gameId: r.game_id ?? undefined, status: r.status, input: r.input_json ? safeParse(r.input_json) : undefined,
      outputSummary: r.output_summary ?? undefined, error: r.error ?? undefined, steps: r.steps_json ? JSON.parse(r.steps_json) : undefined,
      startedAt: r.started_at, durationMs: r.duration_ms ?? undefined,
    }));
  }

  workflowStats(): Array<{ workflowId: string; runs: number; failures: number; avgMs: number; lastRunAt: string }> {
    return this.all(
      `SELECT workflow_id, COUNT(*) n, SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END) f, AVG(duration_ms) a, MAX(started_at) l FROM workflow_runs GROUP BY workflow_id`,
    ).map((r) => ({ workflowId: r.workflow_id, runs: r.n, failures: r.f, avgMs: Math.round(r.a ?? 0), lastRunAt: r.l }));
  }

  // ── Memory overview ────────────────────────────────────────────────────
  memoryCounts(gameId?: string): Record<string, number> {
    const tables = ['knowledge', 'entity_knowledge', 'gameplay_sessions', 'player_actions', 'gameplay_events', 'experiences', 'strategies', 'questions', 'hints', 'training_runs', 'evaluations', 'checkpoints'];
    const out: Record<string, number> = {};
    for (const t of tables) {
      const r = gameId ? this.get(`SELECT COUNT(*) c FROM ${t} WHERE game_id=?`, gameId) : this.get(`SELECT COUNT(*) c FROM ${t}`);
      out[t] = r?.c ?? 0;
    }
    return out;
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function mapKnowledge(r: Row): KnowledgeItem {
  return {
    id: r.id, gameId: r.game_id, category: r.category, key: r.key, title: r.title, content: r.content, levelId: r.level_id ?? undefined,
    source: r.source, confidence: r.confidence, tags: r.tags ? String(r.tags).split(' ').filter(Boolean) : [], uses: r.uses,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function mapSession(r: Row): GameplaySession {
  return {
    id: r.id, gameId: r.game_id, levelId: r.level_id ?? undefined, mode: r.mode, startedAt: r.started_at, endedAt: r.ended_at ?? undefined,
    outcome: r.outcome ?? undefined, steps: r.steps, totalReward: r.total_reward, deaths: r.deaths, maxProgress: r.max_progress,
  };
}

function mapEval(r: Row): EvaluationResultDTO {
  return {
    id: r.id, runId: r.run_id, gameId: r.game_id, levelId: r.level_id, afterEpisode: r.after_episode, episodes: r.episodes,
    successRate: r.success_rate, meanReward: r.mean_reward, rewardStdDev: r.reward_std, meanSteps: r.mean_steps,
    consistency: r.consistency, passed: toBool(r.passed), createdAt: r.created_at,
  };
}

function mapCheckpoint(r: Row): CheckpointDTO {
  return {
    id: r.id, gameId: r.game_id, levelId: r.level_id, runId: r.run_id ?? undefined, episode: r.episode, states: r.states,
    successRate: r.success_rate, meanReward: r.mean_reward, consistency: r.consistency, trained: toBool(r.trained),
    isBest: toBool(r.is_best), source: r.source, createdAt: r.created_at, kind: r.kind ?? 'snapshot', updatedAt: r.updated_at ?? r.created_at,
  };
}
