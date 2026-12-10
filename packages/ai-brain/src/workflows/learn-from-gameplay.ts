import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { ingestHumanGameplay } from '../capabilities/player-behaviour';
import { brainDeps } from '../tools/context';

const transitionSchema = z.object({
  stateKey: z.string(), actionId: z.string(), reward: z.number(), nextStateKey: z.string(), done: z.boolean(),
  outcome: z.enum(['death', 'complete', 'timeout']).optional(), source: z.enum(['human', 'ai']), tick: z.number(),
});
const eventSchema = z.object({
  type: z.string(), tick: z.number(), entityId: z.string().optional(), entityType: z.string().optional(), entityKind: z.string().optional(),
  cause: z.string().optional(), value: z.number().optional(), data: z.record(z.string(), z.unknown()).optional(),
});

const inputSchema = z.object({
  gameId: z.string(),
  levelId: z.string(),
  sessionId: z.string().optional(),
  transitions: z.array(transitionSchema),
  events: z.array(eventSchema),
  seenEntities: z.array(z.object({ type: z.string(), kind: z.string() })),
  episodeEnded: z.boolean(),
  outcome: z.enum(['success', 'failure']).optional(),
});

const guarded = inputSchema.extend({ rejected: z.number() });
const updated = guarded.extend({ policyUpdates: z.number(), policySkipped: z.number() });
const stored = updated.extend({ experiences: z.number(), strategies: z.number(), entityUpdates: z.number() });

export const learnOutputSchema = z.object({
  rejectedNonHuman: z.number(),
  policyUpdates: z.number(),
  policySkipped: z.number(),
  experiences: z.number(),
  strategies: z.number(),
  entityUpdates: z.number(),
  evaluated: z.boolean(),
  evaluation: z
    .object({ successRate: z.number(), meanReward: z.number(), consistency: z.number(), passed: z.boolean(), consecutivePasses: z.number(), ready: z.boolean() })
    .optional(),
  evaluationNote: z.string(),
  workingCheckpointId: z.string().optional(),
  checkpointId: z.string().optional(),
  humanExperienceMark: z.number(),
  status: z.string(),
});

const guardStep = createStep({
  id: 'guard-human-source',
  description: 'Reject any transition not produced by the human player (AI actions must never be recorded as human).',
  inputSchema,
  outputSchema: guarded,
  execute: async ({ inputData, requestContext }) => {
    const human = inputData.transitions.filter((t) => t.source === 'human');
    const rejected = inputData.transitions.length - human.length;
    if (rejected) brainDeps({ requestContext }).logger.warn('Rejected non-human transitions in gameplay learning', { rejected, gameId: inputData.gameId });
    return { ...inputData, transitions: human, rejected };
  },
});

const policyStep = createStep({
  id: 'update-rl-policy',
  description: 'RL Training Agent applies off-policy Q-learning updates from the human transitions.',
  inputSchema: guarded,
  outputSchema: updated,
  execute: async ({ inputData, requestContext }) => {
    const r = brainDeps({ requestContext }).policy.learnFromHuman(inputData.gameId, inputData.levelId, inputData.transitions);
    return { ...inputData, policyUpdates: r.applied, policySkipped: r.skipped };
  },
});

const memoryStep = createStep({
  id: 'store-gameplay-memory',
  description: 'Player Behaviour Agent stores experiences, object/enemy encounters and strategies.',
  inputSchema: updated,
  outputSchema: stored,
  execute: async ({ inputData, requestContext }) => {
    const d = brainDeps({ requestContext });
    const r = ingestHumanGameplay(d.memory, d.game.getManifest(inputData.gameId), {
      gameId: inputData.gameId, levelId: inputData.levelId, sessionId: inputData.sessionId,
      transitions: inputData.transitions, events: inputData.events as any, seenEntities: inputData.seenEntities,
    });
    return { ...inputData, experiences: r.experiences, strategies: r.strategies, entityUpdates: r.entityUpdates };
  },
});

const evaluateStep = createStep({
  id: 'evaluate-learning-progress',
  description:
    'RL Training Agent persists the human-learned policy (rolling working checkpoint + experience mark) and, at episode end, evaluates it on an isolated instance with the training readiness criteria.',
  inputSchema: stored,
  outputSchema: learnOutputSchema,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    const base = {
      rejectedNonHuman: i.rejected, policyUpdates: i.policyUpdates, policySkipped: i.policySkipped,
      experiences: i.experiences, strategies: i.strategies, entityUpdates: i.entityUpdates,
    };
    const commit = i.policyUpdates > 0 ? d.policy.commitHumanLearning(i.gameId, i.levelId, i.episodeEnded) : { humanMark: 0, workingCheckpointId: undefined };
    if (!i.episodeEnded || i.policyUpdates === 0) {
      return {
        ...base, evaluated: false, evaluationNote: i.episodeEnded ? 'No new policy updates to evaluate.' : 'Evaluation runs at the end of an episode.',
        workingCheckpointId: commit.workingCheckpointId, humanExperienceMark: commit.humanMark, status: d.policy.getLevelStatus(i.gameId, i.levelId).status,
      };
    }
    const cfg = d.training.defaultConfig(i.gameId);
    const p = await d.policy.evaluateHumanProgress(i.gameId, i.levelId, {
      maxEpisodes: cfg.maxEpisodes, targetSuccessRate: cfg.targetSuccessRate, minConsistency: cfg.minConsistency,
      requiredPassingEvaluations: cfg.requiredPassingEvaluations, patience: 0,
    });
    return {
      ...base,
      evaluated: p.evaluated,
      evaluation: p.evaluated
        ? { successRate: p.successRate!, meanReward: p.meanReward!, consistency: p.consistency!, passed: !!p.passed, consecutivePasses: p.consecutivePasses ?? 0, ready: !!p.ready }
        : undefined,
      evaluationNote: p.reason,
      workingCheckpointId: p.checkpointId ? undefined : commit.workingCheckpointId,
      checkpointId: p.checkpointId,
      humanExperienceMark: commit.humanMark,
      status: d.policy.getLevelStatus(i.gameId, i.levelId).status,
    };
  },
});

export const learnFromGameplayWorkflow = createWorkflow({
  id: 'learn-from-gameplay',
  description: "Learn from the human player's gameplay: Q-updates, experiences, object knowledge, strategies, evaluation and checkpoints.",
  inputSchema,
  outputSchema: learnOutputSchema,
})
  .then(guardStep)
  .then(policyStep)
  .then(memoryStep)
  .then(evaluateStep)
  .commit();
