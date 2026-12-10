import type { GameManifest } from '@gaa/shared';
import type { GameMemoryStore, KnowledgeCategory, KnowledgeItem } from '../memory/game-memory-store';
import { prettyKey } from './perception';

/**
 * Game Knowledge capability: seeds a game's memory from its adapter manifest
 * (source "adapter") and retrieves relevant knowledge for a query.
 */
export function seedKnowledgeFromManifest(memory: GameMemoryStore, manifest: GameManifest): number {
  const g = manifest.gameId;
  let n = 0;
  const put = (category: KnowledgeCategory, key: string, title: string, content: string, tags: string[] = [], levelId?: string) => {
    memory.upsertKnowledge(g, { category, key, title, content, tags, levelId, source: 'adapter', confidence: 0.95 });
    n++;
  };
  put('overview', 'overview', `About ${manifest.name}`, manifest.description, ['game', manifest.genre]);
  put('overview', 'how-to-start', 'How to start the game', manifest.howToStart, ['start', 'begin', 'menu']);
  for (const c of manifest.controls) {
    const keys = c.bindings.map((b) => (b.device === 'keyboard' ? prettyKey(b.key ?? '') : `mouse ${b.button ?? ''} ${b.kind ?? ''}`.trim()));
    put('control', `control:${c.id}`, `${c.label} (${keys.join(' / ')})`, `${c.meaning}. Keys: ${keys.join(' or ')}.`, ['key', 'control', c.id, c.category]);
  }
  for (const o of manifest.objects) {
    const cat: KnowledgeCategory = o.kind === 'enemy' ? 'enemy' : ['gap', 'hazard', 'obstacle', 'block'].includes(o.kind) ? 'obstacle' : 'object';
    put(cat, `object:${o.type}`, o.name, `${o.description}${o.howToHandle ? ' How to handle it: ' + o.howToHandle : ''}`, [o.kind, o.type]);
  }
  for (const l of manifest.levels) {
    put('level', `level:${l.id}`, `Level ${l.index}: ${l.name}`, `${l.description ?? ''} Objective: ${l.objective}${l.features?.length ? ' Features: ' + l.features.join(', ') + '.' : ''}`, ['level', 'objective'], l.id);
  }
  return n;
}

export function controlsSummary(manifest: GameManifest): string {
  return manifest.controls
    .filter((c) => c.category !== 'camera')
    .map((c) => `${c.bindings.map((b) => (b.device === 'keyboard' ? prettyKey(b.key ?? '') : `Mouse ${b.button ?? ''}`)).join('/')}: ${c.meaning}`)
    .join('; ');
}

export interface KnowledgeLookup {
  items: Array<KnowledgeItem & { score: number }>;
  topScore: number;
}

export function lookupKnowledge(
  memory: GameMemoryStore,
  gameId: string,
  query: string,
  opts: { categories?: KnowledgeCategory[]; levelId?: string; limit?: number } = {},
): KnowledgeLookup {
  const items = memory.searchKnowledge(gameId, query, opts);
  return { items, topScore: items[0]?.score ?? 0 };
}
