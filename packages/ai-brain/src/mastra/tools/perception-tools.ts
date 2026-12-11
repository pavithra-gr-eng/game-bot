import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { perceive } from '../../capabilities/perception';
import { brainDeps } from './context';

export const situationSchema = z.object({
  available: z.boolean(),
  levelId: z.string().optional(),
  screen: z.string().optional(),
  description: z.string(),
  facts: z.array(z.string()),
  stateKey: z.string().optional(),
  tags: z.array(z.string()),
});

export const nearbySchema = z.array(
  z.object({
    id: z.string(), kind: z.string(), type: z.string(), name: z.string(), dx: z.number(), dy: z.number(),
    direction: z.enum(['ahead', 'behind', 'here']), howToHandle: z.string().optional(), description: z.string().optional(),
  }),
);

export const perceiveSituationTool = createTool({
  id: 'perceive-situation',
  description: 'Observe the current game and describe the situation: level, nearby enemies/obstacles/gaps/items, and the encoded RL state key.',
  inputSchema: z.object({ gameId: z.string() }),
  outputSchema: z.object({ situation: situationSchema, nearby: nearbySchema }),
  execute: async ({ gameId }, ctx) => {
    const d = brainDeps(ctx);
    const manifest = d.game.getManifest(gameId);
    const obs = await d.game.getObservation(gameId);
    return perceive(manifest, obs, d.policy.getEncoder(gameId));
  },
});

export const captureFrameTool = createTool({
  id: 'capture-game-frame',
  description: 'Capture a screenshot/frame of the running game (text frames for the mock adapter).',
  inputSchema: z.object({ gameId: z.string() }),
  outputSchema: z.object({ available: z.boolean(), format: z.string().optional(), data: z.string().optional() }),
  execute: async ({ gameId }, ctx) => {
    const frame = await brainDeps(ctx).game.captureFrame(gameId);
    return frame ? { available: true, format: frame.format, data: frame.data } : { available: false };
  },
});
