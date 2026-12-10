import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { recommendFromPolicy, summarizePolicy } from '../capabilities/strategy';
import { verifyAction } from '../capabilities/verification';
import { brainDeps } from './context';

// ── RL Training Agent tools ───────────────────────────────────────────────
export const trainingStatusTool = createTool({
  id: 'get-training-status',
  description: 'Get the reinforcement-learning status of every level of a game (not trained / training / learning / evaluation / trained checkpoint available / continuing learning), with evaluation evidence.',
  inputSchema: z.object({ gameId: z.string() }),
  outputSchema: z.object({
    activeRunId: z.string().optional(),
    levels: z.array(z.object({ levelId: z.string(), name: z.string(), status: z.string(), reason: z.string(), states: z.number(), humanTransitions: z.number(), aiTransitions: z.number(), bestSuccessRate: z.number().optional() })),
  }),
  execute: async ({ gameId }, ctx) => {
    const d = brainDeps(ctx);
    const manifest = d.game.getManifest(gameId);
    return {
      activeRunId: d.training.getActiveRun(gameId)?.id,
      levels: manifest.levels.map((l) => {
        const s = d.policy.getLevelStatus(gameId, l.id);
        const best = d.memory.bestCheckpoint(gameId, l.id);
        return { levelId: l.id, name: l.name, status: s.status, reason: s.reason, states: s.states, humanTransitions: s.humanTransitions, aiTransitions: s.aiTransitions, bestSuccessRate: best?.successRate };
      }),
    };
  },
});

const configSchema = z.object({
  learningRate: z.number().min(0.0001).max(1),
  discountFactor: z.number().min(0).max(1),
  epsilonStart: z.number().min(0).max(1),
  epsilonMin: z.number().min(0).max(1),
  epsilonDecay: z.number().min(0.5).max(1),
  maxEpisodes: z.number().int().min(1).max(100_000),
  maxStepsPerEpisode: z.number().int().min(1).max(10_000),
  evaluationInterval: z.number().int().min(1),
  evaluationEpisodes: z.number().int().min(1).max(500),
  targetSuccessRate: z.number().min(0).max(1),
  minConsistency: z.number().min(0).max(1),
  requiredPassingEvaluations: z.number().int().min(1).max(50),
  patience: z.number().int().min(0),
  executionMode: z.enum(['headless', 'accelerated', 'frame-step', 'realtime']),
  speed: z.number().min(0.1).max(16),
}).partial();

export const startTrainingTool = createTool({
  id: 'start-training',
  description: 'Start (or continue from a checkpoint) Q-learning training for one level of a game on an isolated training instance.',
  inputSchema: z.object({
    gameId: z.string(), levelId: z.string(), config: configSchema.optional(), resumeFromCheckpointId: z.string().optional(),
    /** Only meaningful with an explicit user grant; the Harness refuses otherwise. */
    allowLiveControl: z.boolean().optional(),
  }),
  outputSchema: z.object({ runId: z.string(), status: z.string(), resumedFromCheckpointId: z.string().optional() }),
  execute: async ({ gameId, levelId, config, resumeFromCheckpointId, allowLiveControl }, ctx) => {
    const run = await brainDeps(ctx).training.startTraining({ gameId, levelId, config, resumeFromCheckpointId, allowLiveControl });
    return { runId: run.id, status: run.status, resumedFromCheckpointId: run.resumedFromCheckpointId };
  },
});

export const stopTrainingTool = createTool({
  id: 'stop-training',
  description: 'Stop the active training run of a game. Progress is checkpointed.',
  inputSchema: z.object({ gameId: z.string() }),
  outputSchema: z.object({ stopped: z.boolean() }),
  execute: async ({ gameId }, ctx) => ({ stopped: await brainDeps(ctx).training.stopTraining(gameId) }),
});

export const listCheckpointsTool = createTool({
  id: 'list-checkpoints',
  description: 'List saved policy checkpoints for a game (optionally one level) with their evaluation metrics.',
  inputSchema: z.object({ gameId: z.string(), levelId: z.string().optional() }),
  outputSchema: z.object({
    checkpoints: z.array(z.object({ id: z.string(), levelId: z.string(), episode: z.number(), successRate: z.number(), consistency: z.number(), trained: z.boolean(), isBest: z.boolean(), source: z.string(), createdAt: z.string() })),
  }),
  execute: async ({ gameId, levelId }, ctx) => ({
    checkpoints: brainDeps(ctx).memory.listCheckpoints(gameId, levelId, 50).map((c) => ({
      id: c.id, levelId: c.levelId, episode: c.episode, successRate: c.successRate, consistency: c.consistency, trained: c.trained, isBest: c.isBest, source: c.source, createdAt: c.createdAt,
    })),
  }),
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
