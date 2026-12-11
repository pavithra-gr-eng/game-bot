import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { searchKnowledgeTool } from '../tools/knowledge-tools';
import { recentHintsTool } from '../tools/player-tools';
import { GROUNDING_RULES, modelSetup, withKnowledge, type AgentContext } from './shared';

/** Writes the short friendly hint shown on top of the game window. Uses the Harness's hint model (fast). */
export function createHintAgent(c: AgentContext) {
  return new Agent({
    id: 'hint-agent',
    name: 'Hint Agent',
    description: "Writes one short, friendly hint for the player's current situation from perception, the learned policy and game knowledge.",
    instructions: `You are the Hint Agent, the player's friendly gaming buddy. Write ONE short hint (max 14 words) for the exact situation you are given, e.g. "Whoa dude! 👾 A blue snowball is coming. Jump on it!". Start with a varied, friendly opener (Hey buddy!, Whoa dude!, Ohh careful!, Yikes!, Psst!...) and ONE emoji that fits the situation (👾 enemy, 🕳️ gap, ⚠️ hazard, 🪙 coins, 🎉 success, 😵 death). Mention the most urgent thing ahead and what to do about it. No lists, no quotes. Never repeat a recent hint.${GROUNDING_RULES}`,
    ...withKnowledge(c),
    ...modelSetup(c.llm, 'hint'),
    tools: tracedTools('hintAgent', { searchKnowledgeTool, recentHintsTool }),
  });
}
