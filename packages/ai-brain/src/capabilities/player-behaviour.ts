import type { GameEvent, GameManifest } from '@gaa/shared';
import { describeStateFeatures } from '@gaa/reinforcement-learning';
import type { GameMemoryStore } from '../memory/game-memory-store';
import type { HumanTransition } from '../ports';
import { parseKey } from './strategy';

export interface PlayerProfile {
  sessions: number;
  completedLevels: number;
  totalDeaths: number;
  deathCauses: Array<{ levelId: string; cause: string; count: number }>;
  favouriteActions: Array<{ actionId: string; count: number }>;
  bestProgress: Record<string, number>;
}

/** Player Behaviour capability: summarise the human player's recorded gameplay. */
export function analyzePlayer(memory: GameMemoryStore, gameId: string): PlayerProfile {
  const sessions = memory.listSessions(gameId, { mode: 'human', limit: 500 });
  const bestProgress: Record<string, number> = {};
  for (const s of sessions) if (s.levelId) bestProgress[s.levelId] = Math.max(bestProgress[s.levelId] ?? 0, s.maxProgress);
  return {
    sessions: sessions.length,
    completedLevels: sessions.filter((s) => s.outcome === 'success').length,
    totalDeaths: sessions.reduce((a, s) => a + s.deaths, 0),
    deathCauses: memory.deathCauses(gameId),
    favouriteActions: memory.actionHistogram(gameId, 'human').slice(0, 5),
    bestProgress,
  };
}

/**
 * Turn a batch of human gameplay into memory: experiences, object/enemy statistics
 * and successful / unsuccessful strategies. Rejects anything that is not human-sourced.
 */
export function ingestHumanGameplay(
  memory: GameMemoryStore,
  manifest: GameManifest,
  input: {
    gameId: string;
    levelId: string;
    sessionId?: string;
    transitions: HumanTransition[];
    events: GameEvent[];
    seenEntities: Array<{ type: string; kind: string }>;
  },
): { experiences: number; strategies: number; entityUpdates: number; rejected: number } {
  const human = input.transitions.filter((t) => t.source === 'human');
  const rejected = input.transitions.length - human.length;
  memory.recordExperiences(
    human.map((t) => ({
      gameId: input.gameId, levelId: input.levelId, sessionId: input.sessionId, stateKey: t.stateKey, actionId: t.actionId,
      reward: t.reward, nextStateKey: t.nextStateKey, done: t.done, outcome: t.outcome, source: 'human' as const,
    })),
  );

  let entityUpdates = 0;
  const seenTypes = new Map<string, string>();
  input.seenEntities.forEach((e) => seenTypes.set(e.type, e.kind));
  for (const [type, kind] of seenTypes) {
    memory.recordEntityStats(input.gameId, input.levelId, type, kind, { seen: 1 });
    entityUpdates++;
  }
  for (const e of input.events) {
    const type = e.entityType ?? e.cause;
    if (!type) continue;
    const kind = e.entityKind ?? 'unknown';
    if (e.type === 'enemy_encountered') memory.recordEntityStats(input.gameId, input.levelId, type, kind, { encounter: 1 });
    else if (e.type === 'enemy_defeated') memory.recordEntityStats(input.gameId, input.levelId, type, kind, { defeated: 1 });
    else if (e.type === 'player_died') memory.recordEntityStats(input.gameId, input.levelId, type === 'gap' ? 'pit' : type, kind, { deathsCaused: 1 });
    else continue;
    entityUpdates++;
  }

  let strategies = 0;
  const label = (id: string) => manifest.actions.find((a) => a.id === id)?.label ?? id;
  for (const t of human) {
    if (t.outcome !== 'death' && t.outcome !== 'complete') continue;
    const facts = describeStateFeatures(parseKey(t.stateKey)).join(', ').toLowerCase();
    const success = t.outcome === 'complete';
    memory.upsertStrategy({
      gameId: input.gameId, levelId: input.levelId, situationKey: t.stateKey, actionId: t.actionId,
      outcome: success ? 'success' : 'failure', source: 'human',
      description: success ? `"${label(t.actionId)}" finished the level (${facts}).` : `"${label(t.actionId)}" led to a death when: ${facts}.`,
    });
    strategies++;
  }
  return { experiences: human.length, strategies, entityUpdates, rejected };
}
