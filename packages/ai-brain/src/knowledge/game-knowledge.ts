import { createHash } from 'node:crypto';
import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { ModelRouterEmbeddingModel } from '@mastra/core/llm';
import { LibSQLVector } from '@mastra/libsql';
import type { GameManifest } from '@gaa/shared';
import type { GameMemoryStore, KnowledgeItem } from '../memory/game-memory-store';

/**
 * Mastra Knowledge for the games: one `game:<gameId>` scope per game, so one game's pages never reach
 * another game's runs. Pages are written from the platform's own knowledge base (adapter documentation,
 * controls, objects, hazards, levels) and from what was learned from gameplay (observed objects, deaths,
 * strategies, RL status). Agents read it with Mastra's knowledge tools (keyword + vector search);
 * Studio browses it through KNOWLEDGE_ROUTES.
 */
export const KNOWLEDGE_ID = 'game-knowledge';
export const gameScope = (gameId: string) => `game:${gameId}`;

/**
 * Offline embedder for Knowledge's vector search: feature-hashed word, word-stem and character-trigram
 * counts, L2-normalised. It needs no API key and no download, so search by similarity works out of the box;
 * it matches shared words and word parts (e.g. "stomping" ~ "stomp"), not true synonyms. Set
 * KNOWLEDGE_EMBEDDER to a Mastra model-router id (e.g. openai/text-embedding-3-small) to use a real model.
 */
const DIMS = 384;
const STOP = new Set('the a an and or of to in on at is are be it this that for with as by from how do i you my what which can'.split(' '));
function hashIndex(token: string): [number, number] {
  const h = createHash('md5').update(token).digest();
  return [h.readUInt32LE(0) % DIMS, h[4] & 1 ? 1 : -1];
}
export function hashedEmbedding(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
  const add = (t: string, w: number) => { const [i, s] = hashIndex(t); v[i] += s * w; };
  for (const w of words) {
    add(`w:${w}`, 1);
    if (w.length > 4) add(`s:${w.slice(0, 5)}`, 0.6);
    const p = `#${w}#`;
    for (let i = 0; i + 3 <= p.length; i++) add(`c:${p.slice(i, i + 3)}`, 0.25);
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}
export const localEmbedder = {
  specificationVersion: 'v3' as const,
  provider: 'gaa-local',
  modelId: `hashed-ngrams-${DIMS}`,
  maxEmbeddingsPerCall: 512,
  supportsParallelCalls: true,
  async doEmbed({ values }: { values: string[] }) {
    return { embeddings: values.map(hashedEmbedding), warnings: [] };
  },
};

export function createGameKnowledge(storage: any, vectorUrl: string): Knowledge {
  const embedderId = process.env.KNOWLEDGE_EMBEDDER;
  return new Knowledge({
    id: KNOWLEDGE_ID,
    description: 'Per-game knowledge: documentation, controls, objects, hazards, levels, learned gameplay and RL strategies.',
    storage,
    vector: new LibSQLVector({ id: 'gaa-knowledge-vector', url: vectorUrl }),
    embedder: (embedderId ? new ModelRouterEmbeddingModel(embedderId as any) : localEmbedder) as any,
    scopes: {
      // Memory's identity scopes (agents with Memory hold resource:/thread:), without a shared tenant scope.
      ...knowledgeMemoryScopes({ org: false }),
      'game:$gameId': {
        description: 'Everything known about one game. Each game has its own scope; games never share pages.',
        access: [{ principal: 'self', role: 'viewer' }],
      },
    },
    tools: { read: { maxTokens: 1500 } },
  });
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'item';

export interface KnowledgePageSpec { path: string; name: string; description: string; body: string }

/** Optional RL view of a level (status, states, transitions), supplied by the Harness's policy registry. */
export type LevelRlStatus = (gameId: string, levelId: string) => { status: string; reason: string; states: number; humanTransitions: number; aiTransitions: number } | undefined;

/** Build the pages for one game from the knowledge database. Pure: easy to test, and re-runs are idempotent. */
export function buildGamePages(memory: GameMemoryStore, manifest: GameManifest, rl?: LevelRlStatus): KnowledgePageSpec[] {
  const g = manifest.gameId;
  const items = memory.listKnowledge(g);
  const pages: KnowledgePageSpec[] = [];
  const byCat = (c: KnowledgeItem['category']) => items.filter((k) => k.category === c);
  const line = (k: KnowledgeItem) => `- **${k.title}**: ${k.content}${k.source !== 'adapter' ? ` _(learned: ${k.source})_` : ''}`;

  const overview = byCat('overview');
  pages.push({ path: 'guide', name: `${manifest.name} guide`, description: `What ${manifest.name} is and how to start playing it`, body: overview.map((k) => `## ${k.title}\n${k.content}`).join('\n\n') });
  const controls = byCat('control');
  if (controls.length) pages.push({ path: 'guide/controls', name: 'Controls and keys', description: `Which keys do what in ${manifest.name} (move, jump, run, menus)`, body: controls.map(line).join('\n') });

  const section = (cat: KnowledgeItem['category'], folder: string, folderName: string, folderDesc: string) => {
    const list = byCat(cat).filter((k) => !k.levelId);
    if (!list.length) return;
    pages.push({ path: folder, name: folderName, description: folderDesc, body: list.map((k) => `- [[${gameScope(g)}#${folder}/${slug(k.key.replace(/^object:/, ''))}]] ${k.title}`).join('\n') });
    for (const k of list) {
      pages.push({ path: `${folder}/${slug(k.key.replace(/^object:/, ''))}`, name: k.title, description: k.content.slice(0, 160), body: `${k.content}\n\nCategory: ${cat}. Source: ${k.source}. Tags: ${k.tags.join(', ') || '-'}.` });
    }
  };
  section('enemy', 'enemies', 'Enemies', `Every enemy in ${manifest.name} and how to deal with it`);
  section('obstacle', 'hazards', 'Hazards and obstacles', `Spikes, pits, blocks and other obstacles in ${manifest.name}, and how to get past them`);
  section('object', 'objects', 'Objects and items', `Coins, power-ups, blocks and other objects in ${manifest.name}`);

  const tips = items.filter((k) => ['strategy', 'hint', 'general', 'objective'].includes(k.category) && !k.levelId);
  if (tips.length) pages.push({ path: 'tips', name: 'Tips and strategies', description: `General tips for ${manifest.name}, including what was learned from play`, body: tips.map(line).join('\n') });

  const deaths = memory.deathCauses(g);
  for (const l of manifest.levels) {
    const levelItems = items.filter((k) => k.levelId === l.id);
    const seen = memory.listEntityKnowledge(g, l.id);
    const strategies = memory.listStrategies(g, { levelId: l.id, limit: 12 });
    const st = rl?.(g, l.id);
    const parts = [
      `Level ${l.index} of ${manifest.name}: **${l.name}**.`,
      l.description ? l.description : '',
      `Objective: ${l.objective}`,
      l.features?.length ? `Features: ${l.features.join(', ')}.` : '',
      levelItems.filter((k) => k.category !== 'level').length ? `## Notes\n${levelItems.filter((k) => k.category !== 'level').map(line).join('\n')}` : '',
      seen.length ? `## Seen during play\n${seen.map((e) => `- ${e.entityType} (${e.kind}): seen ${e.seenCount}×, caused ${e.deathsCaused} death(s)`).join('\n')}` : '',
      deaths.filter((d) => d.levelId === l.id).length ? `## Where players died\n${deaths.filter((d) => d.levelId === l.id).map((d) => `- ${d.cause}: ${d.count} death(s)`).join('\n')}` : '',
      strategies.length ? `## Learned strategies\n${strategies.map((s) => `- ${s.description} (${s.outcome}, ${s.count}×, from ${s.source})`).join('\n')}` : '',
      st ? `## Reinforcement learning\nStatus: ${st.status}. ${st.reason} States: ${st.states}; human transitions: ${st.humanTransitions}; AI transitions: ${st.aiTransitions}.` : '',
    ].filter(Boolean);
    pages.push({ path: `levels/${slug(l.id)}`, name: `Level ${l.index}: ${l.name}`, description: `${l.index === 1 ? "The first level. " : ""}${l.name}: objective, enemies and features${seen.length || strategies.length ? ', and what was learned from play' : ''}`, body: parts.join('\n\n') });
  }
  if (manifest.levels.length) pages.push({ path: 'levels', name: 'Levels', description: `All ${manifest.levels.length} levels of ${manifest.name} in order`, body: manifest.levels.map((l) => `${l.index}. [[${gameScope(g)}#levels/${slug(l.id)}]] ${l.name}`).join('\n') });
  return pages;
}

/** Write a game's pages into Mastra Knowledge. Unchanged pages are skipped (and not re-embedded). */
export async function syncGameKnowledge(knowledge: Knowledge, memory: GameMemoryStore, manifest: GameManifest, rl?: LevelRlStatus) {
  const pages = buildGamePages(memory, manifest, rl);
  // Parents first: a path's missing parents are created empty, so write folders before their children.
  pages.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  const counts = { created: 0, updated: 0, unchanged: 0 };
  for (const p of pages) {
    const r = await knowledge.upsertPage({ scope: gameScope(manifest.gameId), path: p.path, name: p.name, description: p.description, body: p.body, author: 'sync:game-memory' });
    counts[r.status]++;
  }
  return { gameId: manifest.gameId, pages: pages.length, ...counts };
}
