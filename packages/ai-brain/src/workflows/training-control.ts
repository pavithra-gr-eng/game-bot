import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { AppError } from '@gaa/shared';
import { brainDeps, callTool } from '../tools/context';
import { startTrainingTool, stopTrainingTool } from '../tools/rl-tools';

const inputSchema = z.object({
  action: z.enum(['start', 'stop']),
  gameId: z.string(),
  levelId: z.string().optional(),
  config: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  allowLiveControl: z.boolean().optional(),
  resumeFromCheckpointId: z.string().optional(),
  /** When true (default) training continues from the level's best/latest checkpoint if one exists. */
  resume: z.boolean().optional(),
});

const decided = inputSchema.extend({ decision: z.string() });

export const trainingControlOutput = z.object({
  action: z.enum(['start', 'stop']),
  runId: z.string().optional(),
  resumedFromCheckpointId: z.string().optional(),
  stopped: z.boolean().optional(),
  message: z.string(),
});

const assessStep = createStep({
  id: 'assess-training-request',
  description: 'RL Training Agent validates the request and decides whether to continue from a checkpoint.',
  inputSchema,
  outputSchema: decided,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    if (i.action === 'stop') return { ...i, decision: 'Stop the active training run.' };
    if (!i.levelId) throw new AppError('levelId is required to start training', 'BAD_REQUEST', 400);
    const manifest = d.game.getManifest(i.gameId);
    if (!manifest.levels.some((l) => l.id === i.levelId)) throw new AppError(`Unknown level ${i.levelId}`, 'BAD_REQUEST', 400);
    const active = d.training.getActiveRun(i.gameId);
    if (active) throw new AppError(`Training already running for ${i.gameId} (${active.id})`, 'CONFLICT', 409);
    if (i.resumeFromCheckpointId) return { ...i, decision: `Continue from checkpoint ${i.resumeFromCheckpointId}.` };
    if (i.resume !== false) {
      const ckpt = d.memory.bestCheckpoint(i.gameId, i.levelId) ?? d.memory.latestCheckpoint(i.gameId, i.levelId);
      if (ckpt) return { ...i, resumeFromCheckpointId: ckpt.id, decision: `Continue learning from ${ckpt.isBest ? 'best' : 'latest'} checkpoint ${ckpt.id} (episode ${ckpt.episode}).` };
    }
    return { ...i, decision: 'Start training from scratch (no checkpoint).' };
  },
});

const executeStep = createStep({
  id: 'execute-training-command',
  inputSchema: decided,
  outputSchema: trainingControlOutput,
  execute: async ({ inputData: i, requestContext }) => {
    if (i.action === 'stop') {
      const r = await callTool<{ stopped: boolean }>(stopTrainingTool, { gameId: i.gameId }, requestContext);
      return { action: 'stop' as const, stopped: r.stopped, message: r.stopped ? 'Training stopped; progress was checkpointed.' : 'No training run was active.' };
    }
    const r = await callTool<{ runId: string; resumedFromCheckpointId?: string }>(
      startTrainingTool,
      { gameId: i.gameId, levelId: i.levelId, config: i.config as any, resumeFromCheckpointId: i.resumeFromCheckpointId, allowLiveControl: i.allowLiveControl },
      requestContext,
    );
    return { action: 'start' as const, runId: r.runId, resumedFromCheckpointId: r.resumedFromCheckpointId, message: i.decision };
  },
});

export const trainingControlWorkflow = createWorkflow({
  id: 'training-control',
  description: 'Start, continue or stop reinforcement-learning training for a level.',
  inputSchema,
  outputSchema: trainingControlOutput,
})
  .then(assessStep)
  .then(executeStep)
  .commit();
