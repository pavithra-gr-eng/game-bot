/**
 * Mastra configuration and registration for the Game AI Harness.
 *
 *   agents/     Super Agent + the specialised agents it coordinates (one file each)
 *   workflows/  answer-question, situational-hint, learn-from-gameplay (run by the Super Agent's orchestrator)
 *   tools/      the tools the agents use (perception, knowledge, learned policy, player history, in-game hints)
 *
 * Mastra Studio (apps/studio) serves this same instance, built by the Harness.
 */
import { Mastra } from '@mastra/core';
import type { Knowledge } from '@mastra/core/knowledge';
import { MASTRA_SCOPES_KEY } from '@mastra/core/request-context';
import { KNOWLEDGE_ROUTES } from '@mastra/server/server-adapter';
import { ConsoleLogger } from '@mastra/core/logger';
import type { LibSQLStore } from '@mastra/libsql';
import type { Memory } from '@mastra/memory';
import { gameScope, KNOWLEDGE_ID } from '../knowledge/game-knowledge';
import type { LlmSettings } from '../llm/llm-settings';
import { createSubagents, createSuperAgent } from './agents';
import { answerQuestionWorkflow } from './workflows/answer-question';
import { learnFromGameplayWorkflow } from './workflows/learn-from-gameplay';
import { situationalHintWorkflow } from './workflows/situational-hint';

export const WORKFLOWS = {
  answerQuestion: answerQuestionWorkflow,
  situationalHint: situationalHintWorkflow,
  learnFromGameplay: learnFromGameplayWorkflow,
};

export const WORKFLOW_DESCRIPTORS = [
  { key: 'answerQuestion', id: 'answer-question', description: 'Chat: live screen + learned policy + game knowledge → Super Agent answer', steps: ['perceive-situation', 'consult-rl-policy', 'consult-memory', 'consult-llm', 'compose-answer'] },
  { key: 'situationalHint', id: 'situational-hint', description: 'Get Hint / automatic hints → one friendly line on the game window', steps: ['perceive-situation', 'consult-policy-and-knowledge', 'write-hint', 'deliver-hint'] },
  { key: 'learnFromGameplay', id: 'learn-from-gameplay', description: "Learn from the human's play (Q-updates, memory, persisted policy)", steps: ['guard-human-source', 'update-rl-policy', 'store-gameplay-memory', 'persist-learned-policy'] },
] as const;

export interface CreateMastraOptions {
  llm: LlmSettings;
  storage: LibSQLStore;
  conversationMemory: Memory;
  knowledge: Knowledge;
  /** Game requests from Studio carry no game: the game whose knowledge scope they get. */
  defaultGameId: () => string | undefined;
}

export function createMastra(o: CreateMastraOptions): Mastra {
  const subagents = createSubagents({ llm: o.llm, knowledge: o.knowledge });
  const superAgent = createSuperAgent({ llm: o.llm, knowledge: o.knowledge, subagents, memory: o.conversationMemory });
  return new Mastra({
    agents: { superAgent, ...subagents },
    workflows: WORKFLOWS,
    storage: o.storage,
    knowledge: { [KNOWLEDGE_ID]: o.knowledge },
    server: {
      // Studio's Knowledge page (browse + search the per-game pages).
      apiRoutes: [...KNOWLEDGE_ROUTES] as any,
      // Requests from Studio carry no game: give each run the scope of one game only, so games never mix.
      // Choose the game with the x-game-id header or STUDIO_GAME_ID; default: the first real (non-mock) game.
      middleware: [
        async (c: any, next: () => Promise<void>) => {
          const rc = c.get('requestContext');
          if (rc && !rc.get(MASTRA_SCOPES_KEY)) {
            const gameId = c.req.header('x-game-id') ?? process.env.STUDIO_GAME_ID ?? o.defaultGameId();
            if (gameId) rc.set(MASTRA_SCOPES_KEY, [gameScope(gameId)]);
          }
          await next();
        },
      ],
    },
    logger: new ConsoleLogger({ name: 'Mastra', level: (process.env.MASTRA_LOG_LEVEL as any) ?? 'warn' }),
  });
}
