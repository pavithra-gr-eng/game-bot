import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { recommendFromPolicy, summarizePolicy } from '../../capabilities/strategy';
import { verifyAction } from '../../capabilities/verification';
import { brainDeps } from './context';

// ── RL Learning Agent tools ───────────────────────────────────────────────
export const learningStatusTool = createTool({
  id: 'get-learning-status',
  description: "What the reinforcement-learning policy has learned from the HUMAN player's gameplay, per level: learned states, human transitions, deaths and completions recorded. (The AI never plays the game itself.)",
  inputSchema: z.object({ gameId: z.string(), levelId: z.string().optional() }),
  outputSchema: z.object({
    levels: z.array(z.object({ levelId: z.string(), name: z.string(), status: z.string(), reason: z.string(), states: z.number(), humanTransitions: z.number(), deaths: z.number(), completions: z.number() })),
  }),
  execute: async ({ gameId, levelId }, ctx) => {
    const d = brainDeps(ctx);
    const manifest = d.game.getManifest(gameId);
    const events = d.memory.gameplayEventCountsByLevel(gameId, 'human');
    return {
      levels: manifest.levels
        .filter((l) => (levelId ? l.id === levelId : true))
        .map((l) => {
          const s = d.policy.getLevelStatus(gameId, l.id);
          const ev = events.filter((e) => e.levelId === l.id);
          const count = (t: string) => ev.filter((e) => e.type === t).reduce((a, e) => a + e.count, 0);
          return { levelId: l.id, name: l.name, status: s.status, reason: s.reason, states: s.states, humanTransitions: s.humanTransitions, deaths: count('player_died'), completions: count('level_complete') };
        })
        .filter((l) => levelId || l.humanTransitions > 0),
    };
  },
});

// ── Game Strategy Agent tools ─────────────────────────────────────────────
export const recommendActionTool = createTool({
  id: 'recommend-action',
  description: 'Ask the learned Q-learning policy for the best action in a given encoded game state, with reliability information. This is RL policy execution, not LLM reasoning.',
  inputSchema: z.object({ gameId: z.string(), levelId: z.string(), stateKey: z.string() }),
  outputSchema: z.object({
    available: z.boolean(), reliable: z.boolean(), reason: z.string(), actionId: z.string().optional(), label: z.string().optional(),
    keys: z.array(z.string()).optional(), qValue: z.number().optional(), margin: z.number().optional(), visits: z.number().optional(),
    bestVisits: z.number().optional(), confidence: z.number(),
  }),
  execute: async ({ gameId, levelId, stateKey }, ctx) => {
    const d = brainDeps(ctx);
    return recommendFromPolicy(d.game.getManifest(gameId), d.policy.getPolicy(gameId, levelId), stateKey);
  },
});

export const policyInsightsTool = createTool({
  id: 'get-policy-insights',
  description: 'Summarise what the learned policy does in signature situations (gap ahead, enemy ahead, wall ahead...) for a level.',
  inputSchema: z.object({ gameId: z.string(), levelId: z.string() }),
  outputSchema: z.object({ insights: z.array(z.object({ situation: z.string(), actionId: z.string(), label: z.string(), keys: z.array(z.string()), visits: z.number() })) }),
  execute: async ({ gameId, levelId }, ctx) => {
    const d = brainDeps(ctx);
    return { insights: summarizePolicy(d.game.getManifest(gameId), d.policy.getPolicy(gameId, levelId)) };
  },
});

export const learnedStrategiesTool = createTool({
  id: 'get-learned-strategies',
  description: 'Get recorded successful and unsuccessful strategies (from human gameplay and RL) for a level or a specific state.',
  inputSchema: z.object({ gameId: z.string(), levelId: z.string().optional(), stateKey: z.string().optional(), outcome: z.enum(['success', 'failure']).optional() }),
  outputSchema: z.object({ strategies: z.array(z.object({ levelId: z.string(), actionId: z.string(), outcome: z.string(), description: z.string(), count: z.number(), source: z.string() })) }),
  execute: async ({ gameId, levelId, stateKey, outcome }, ctx) => ({
    strategies: brainDeps(ctx).memory.listStrategies(gameId, { levelId, situationKey: stateKey, outcome, limit: 20 }).map((s) => ({
      levelId: s.levelId, actionId: s.actionId, outcome: s.outcome, description: s.description, count: s.count, source: s.source,
    })),
  }),
});

// ── Verification Agent tools ──────────────────────────────────────────────
export const verifyActionTool = createTool({
  id: 'verify-action',
  description: "Verify a suggested action: it must exist in the game's controls and must not have a high recorded death rate in this situation.",
  inputSchema: z.object({ gameId: z.string(), levelId: z.string().optional(), stateKey: z.string().optional(), actionId: z.string() }),
  outputSchema: z.object({ verified: z.boolean(), notes: z.array(z.string()), samples: z.number(), deathRate: z.number() }),
  execute: async (input, ctx) => {
    const d = brainDeps(ctx);
    return verifyAction(d.memory, d.game.getManifest(input.gameId), input);
  },
});
