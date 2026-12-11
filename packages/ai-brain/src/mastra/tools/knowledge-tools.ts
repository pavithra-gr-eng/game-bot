import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { lookupKnowledge } from '../../capabilities/knowledge';
import { brainDeps } from './context';

const CATEGORIES = ['overview', 'control', 'object', 'enemy', 'obstacle', 'level', 'objective', 'strategy', 'hint', 'general'] as const;

export const knowledgeItemSchema = z.object({
  id: z.string(), category: z.string(), title: z.string(), content: z.string(), levelId: z.string().optional(),
  source: z.string(), confidence: z.number(), score: z.number(),
});

export const searchKnowledgeTool = createTool({
  id: 'search-game-knowledge',
  description: "Search this game's persistent knowledge memory (controls, objects, enemies, obstacles, levels, strategies). Results are isolated per game.",
  inputSchema: z.object({
    gameId: z.string(),
    query: z.string(),
    categories: z.array(z.enum(CATEGORIES)).optional(),
    levelId: z.string().optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  outputSchema: z.object({ items: z.array(knowledgeItemSchema), topScore: z.number() }),
  execute: async ({ gameId, query, categories, levelId, limit }, ctx) => {
    const r = lookupKnowledge(brainDeps(ctx).memory, gameId, query, { categories: categories as any, levelId, limit });
    return {
      topScore: r.topScore,
      items: r.items.map((k) => ({ id: k.id, category: k.category, title: k.title, content: k.content, levelId: k.levelId, source: k.source, confidence: k.confidence, score: k.score })),
    };
  },
});

export const recordKnowledgeTool = createTool({
  id: 'record-game-knowledge',
  description: "Store a new fact in this game's knowledge memory (e.g. something learned from the player or verified gameplay).",
  inputSchema: z.object({
    gameId: z.string(),
    category: z.enum(CATEGORIES),
    key: z.string().min(1),
    title: z.string().min(1),
    content: z.string().min(1),
    levelId: z.string().optional(),
    source: z.enum(['observed', 'rl', 'user', 'llm']),
    confidence: z.number().min(0).max(1),
    tags: z.array(z.string()).optional(),
  }),
  outputSchema: z.object({ id: z.string() }),
  execute: async (input, ctx) => {
    const { gameId, ...k } = input;
    return { id: brainDeps(ctx).memory.upsertKnowledge(gameId, k).id };
  },
});

export const objectKnowledgeTool = createTool({
  id: 'get-object-knowledge',
  description: 'Get learned statistics about objects and enemies in a game: how often they were seen, encountered, defeated, and how many deaths they caused.',
  inputSchema: z.object({ gameId: z.string(), levelId: z.string().optional() }),
  outputSchema: z.object({
    entities: z.array(z.object({ levelId: z.string(), entityType: z.string(), kind: z.string(), seenCount: z.number(), encounterCount: z.number(), defeatedCount: z.number(), deathsCaused: z.number() })),
  }),
  execute: async ({ gameId, levelId }, ctx) => ({
    entities: brainDeps(ctx).memory.listEntityKnowledge(gameId, levelId).map(({ gameId: _g, firstSeen: _f, lastSeen: _l, ...rest }) => rest),
  }),
});
