import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { analyzePlayer } from '../../capabilities/player-behaviour';
import { brainDeps } from './context';

export const playerProfileTool = createTool({
  id: 'get-player-profile',
  description: "Summarise the human player's recorded gameplay for a game: sessions, deaths and their causes, favourite actions, best progress per level.",
  inputSchema: z.object({ gameId: z.string() }),
  outputSchema: z.object({
    sessions: z.number(), completedLevels: z.number(), totalDeaths: z.number(),
    deathCauses: z.array(z.object({ levelId: z.string(), cause: z.string(), count: z.number() })),
    favouriteActions: z.array(z.object({ actionId: z.string(), count: z.number() })),
    bestProgress: z.record(z.string(), z.number()),
  }),
  execute: async ({ gameId }, ctx) => analyzePlayer(brainDeps(ctx).memory, gameId),
});

export const recentHintsTool = createTool({
  id: 'get-recent-hints',
  description: 'List hints recently shown to the player for a game (to avoid repeating them).',
  inputSchema: z.object({ gameId: z.string(), limit: z.number().int().min(1).max(50).optional() }),
  outputSchema: z.object({ hints: z.array(z.object({ text: z.string(), kind: z.string(), source: z.string(), createdAt: z.string() })) }),
  execute: async ({ gameId, limit }, ctx) => ({
    hints: brainDeps(ctx).memory.listHints(gameId, limit ?? 10).map((h) => ({ text: h.text, kind: h.kind, source: h.source, createdAt: h.createdAt })),
  }),
});

export const previousQuestionsTool = createTool({
  id: 'get-previous-questions',
  description: 'List questions the player previously asked about this game and the answers given.',
  inputSchema: z.object({ gameId: z.string(), limit: z.number().int().min(1).max(50).optional() }),
  outputSchema: z.object({ questions: z.array(z.object({ question: z.string(), answer: z.string(), source: z.string() })) }),
  execute: async ({ gameId, limit }, ctx) => ({
    questions: brainDeps(ctx).memory.listQuestions(gameId, limit ?? 10).map((q) => ({ question: q.question, answer: q.answer, source: q.source })),
  }),
});
