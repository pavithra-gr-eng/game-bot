import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { captureFrameTool, perceiveSituationTool } from '../tools/perception-tools';
import { GROUNDING_RULES, modelSetup, withKnowledge, type AgentContext } from './shared';

/** Reads the latest captured game screen: player state, enemies, hazards, gaps, items, progress and the RL state. */
export function createPerceptionAgent(c: AgentContext) {
  return new Agent({
    id: 'game-perception-agent',
    name: 'Game Perception Agent',
    description: 'Understands the current game screen: player state, enemies, hazards, gaps, items, progress and the encoded RL state.',
    instructions: `You are the Game Perception Agent. Describe the player's current situation using perceive-situation (built from the latest screenshot of the game window).${GROUNDING_RULES}`,
    ...withKnowledge(c),
    ...modelSetup(c.llm, 'chat'),
    tools: tracedTools('perceptionAgent', { perceiveSituationTool, captureFrameTool }),
  });
}
