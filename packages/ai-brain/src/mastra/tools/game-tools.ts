import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { brainDeps } from './context';

/** Hint Agent: deliver a short message on top of the player's game window (no focus change, no game input). */
export const showHintInGameTool = createTool({
  id: 'show-hint-in-game',
  description: "Show one short, friendly hint on top of the player's game window for a few seconds. It never takes focus from the game and never presses any key.",
  inputSchema: z.object({ gameId: z.string(), text: z.string().min(1).max(160), durationMs: z.number().int().min(1000).max(15000).optional() }),
  outputSchema: z.object({ shown: z.boolean() }),
  execute: async ({ gameId, text, durationMs }, ctx) => ({ shown: await brainDeps(ctx).game.showMessage(gameId, text, durationMs) }),
});
