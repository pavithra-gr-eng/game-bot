import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Persistent store for application data, agent memory, training experiences and checkpoints.
 * Uses Node's built-in SQLite (no native build step). Every game-related table is keyed by
 * game_id so each game's knowledge and learning data stay isolated.
 */
export type Db = DatabaseSync;

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS games (
     game_id TEXT PRIMARY KEY, name TEXT NOT NULL, adapter_id TEXT NOT NULL, is_mock INTEGER NOT NULL,
     manifest_json TEXT NOT NULL, registered_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS knowledge (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, category TEXT NOT NULL, key TEXT NOT NULL,
     title TEXT NOT NULL, content TEXT NOT NULL, level_id TEXT, source TEXT NOT NULL,
     confidence REAL NOT NULL, tags TEXT NOT NULL DEFAULT '', uses INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(game_id, category, key))`,
  `CREATE INDEX IF NOT EXISTS idx_knowledge_game ON knowledge(game_id, category)`,
  `CREATE TABLE IF NOT EXISTS entity_knowledge (
     game_id TEXT NOT NULL, level_id TEXT NOT NULL, entity_type TEXT NOT NULL, kind TEXT NOT NULL,
     seen_count INTEGER NOT NULL DEFAULT 0, encounter_count INTEGER NOT NULL DEFAULT 0,
     defeated_count INTEGER NOT NULL DEFAULT 0, deaths_caused INTEGER NOT NULL DEFAULT 0,
     first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, PRIMARY KEY (game_id, level_id, entity_type))`,
  `CREATE TABLE IF NOT EXISTS gameplay_sessions (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, level_id TEXT, mode TEXT NOT NULL,
     started_at TEXT NOT NULL, ended_at TEXT, outcome TEXT, steps INTEGER NOT NULL DEFAULT 0,
     total_reward REAL NOT NULL DEFAULT 0, deaths INTEGER NOT NULL DEFAULT 0, max_progress REAL NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_game ON gameplay_sessions(game_id, started_at)`,
  `CREATE TABLE IF NOT EXISTS player_actions (
     id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, game_id TEXT NOT NULL, level_id TEXT,
     tick INTEGER NOT NULL, action_id TEXT NOT NULL, source TEXT NOT NULL, state_key TEXT, reward REAL,
     created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_actions_session ON player_actions(session_id)`,
  `CREATE TABLE IF NOT EXISTS experiences (
     id INTEGER PRIMARY KEY AUTOINCREMENT, game_id TEXT NOT NULL, level_id TEXT NOT NULL, session_id TEXT,
     state_key TEXT NOT NULL, action_id TEXT NOT NULL, reward REAL NOT NULL, next_state_key TEXT NOT NULL,
     done INTEGER NOT NULL, outcome TEXT, source TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_exp_state ON experiences(game_id, level_id, state_key, action_id)`,
  `CREATE TABLE IF NOT EXISTS strategies (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, level_id TEXT NOT NULL, situation_key TEXT NOT NULL,
     action_id TEXT NOT NULL, outcome TEXT NOT NULL, description TEXT NOT NULL, count INTEGER NOT NULL,
     source TEXT NOT NULL, updated_at TEXT NOT NULL,
     UNIQUE(game_id, level_id, situation_key, action_id, outcome, source))`,
  `CREATE TABLE IF NOT EXISTS questions (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, session_id TEXT, question TEXT NOT NULL, intent TEXT NOT NULL,
     answer TEXT NOT NULL, source TEXT NOT NULL, confidence REAL NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS hints (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, level_id TEXT, kind TEXT NOT NULL, fingerprint TEXT NOT NULL,
     text TEXT NOT NULL, source TEXT NOT NULL, confidence REAL NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS training_runs (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, level_id TEXT NOT NULL, status TEXT NOT NULL, stop_reason TEXT,
     config_json TEXT NOT NULL, episodes_completed INTEGER NOT NULL DEFAULT 0, start_episode INTEGER NOT NULL DEFAULT 0,
     resumed_from TEXT, ready INTEGER NOT NULL DEFAULT 0, best_eval_id TEXT, ai_transitions INTEGER NOT NULL DEFAULT 0,
     started_at TEXT NOT NULL, ended_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS episodes (
     run_id TEXT NOT NULL, episode INTEGER NOT NULL, total_reward REAL NOT NULL, steps INTEGER NOT NULL,
     outcome TEXT NOT NULL, epsilon REAL NOT NULL, progress REAL NOT NULL, PRIMARY KEY (run_id, episode))`,
  `CREATE TABLE IF NOT EXISTS evaluations (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL, game_id TEXT NOT NULL, level_id TEXT NOT NULL,
     after_episode INTEGER NOT NULL, episodes INTEGER NOT NULL, success_rate REAL NOT NULL, mean_reward REAL NOT NULL,
     reward_std REAL NOT NULL, mean_steps REAL NOT NULL, mean_progress REAL NOT NULL, consistency REAL NOT NULL,
     passed INTEGER NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS checkpoints (
     id TEXT PRIMARY KEY, game_id TEXT NOT NULL, level_id TEXT NOT NULL, run_id TEXT, episode INTEGER NOT NULL,
     states INTEGER NOT NULL, success_rate REAL NOT NULL, mean_reward REAL NOT NULL, consistency REAL NOT NULL,
     trained INTEGER NOT NULL, is_best INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, payload_json TEXT NOT NULL,
     created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_ckpt_level ON checkpoints(game_id, level_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS level_status (
     game_id TEXT NOT NULL, level_id TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
     updated_at TEXT NOT NULL, PRIMARY KEY (game_id, level_id))`,
  `CREATE TABLE IF NOT EXISTS workflow_runs (
     id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, game_id TEXT, status TEXT NOT NULL, input_json TEXT,
     output_summary TEXT, error TEXT, steps_json TEXT, started_at TEXT NOT NULL, duration_ms INTEGER)`,
];

export function openDatabase(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // Several processes share this file (API server, Mastra Studio, a restarting watcher): wait for locks instead of failing.
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) db.exec(m);
  // Additive column migrations (idempotent).
  ensureColumn(db, 'checkpoints', 'kind', "TEXT NOT NULL DEFAULT 'snapshot'");
  ensureColumn(db, 'checkpoints', 'updated_at', 'TEXT');
  ensureColumn(db, 'hints', 'session_id', 'TEXT');
  // Player position (tiles) at each recorded action, and gameplay events (coins, deaths, restarts...).
  ensureColumn(db, 'player_actions', 'x', 'REAL');
  ensureColumn(db, 'player_actions', 'y', 'REAL');
  ensureColumn(db, 'player_actions', 'keys', 'TEXT');
  db.exec('CREATE TABLE IF NOT EXISTS gameplay_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, game_id TEXT NOT NULL, level_id TEXT, tick INTEGER NOT NULL, type TEXT NOT NULL, source TEXT NOT NULL, entity_type TEXT, cause TEXT, x REAL, y REAL, created_at TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_game ON gameplay_events(game_id, type, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_hints_recent ON hints(game_id, kind, created_at)');
  return db;
}

function ensureColumn(db: Db, table: string, column: string, decl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Run a function inside a transaction. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
