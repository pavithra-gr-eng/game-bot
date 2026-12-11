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
  description: 'Capture a frame of the running game. Text frames (mock adapter) are returned as text; image screenshots are NOT returned (too large for the model) — use perceive-situation, which reads the latest screenshot for you.',
  inputSchema: z.object({ gameId: z.string() }),
  outputSchema: z.object({ available: z.boolean(), format: z.string().optional(), data: z.string().optional(), note: z.string().optional() }),
  execute: async ({ gameId }, ctx) => {
    const frame = await brainDeps(ctx).game.captureFrame(gameId);
    if (!frame) return { available: false };
    // Raw image data (base64 PNG of a full-HD window ≈ 500k tokens) overflowed the LLM context window.
    if (frame.format !== 'text') return { available: true, format: frame.format, note: 'Screenshot captured, but image data is not sent to the model. Call perceive-situation for what is on screen.' };
    const MAX = 4000;
    return { available: true, format: frame.format, data: frame.data.length > MAX ? `${frame.data.slice(0, MAX)}\n…(truncated)` : frame.data };
  },
});
