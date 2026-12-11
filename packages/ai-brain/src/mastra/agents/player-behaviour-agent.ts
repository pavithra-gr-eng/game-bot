import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { playerProfileTool, previousQuestionsTool } from '../tools/player-tools';
import { GROUNDING_RULES, modelSetup, type AgentContext } from './shared';

/** The player's recorded play: where and how they die, habits, progress. */
export function createPlayerBehaviourAgent(c: AgentContext) {
  return new Agent({
    id: 'player-behaviour-agent',
    name: 'Player Behaviour Agent',
    description: "Analyses the human player's recorded gameplay: deaths and their causes, habits and progress.",
    instructions: `You are the Player Behaviour Agent. Analyse the player's recorded gameplay and point out patterns (where they die and why, what they over-use).${GROUNDING_RULES}`,
    ...modelSetup(c.llm, 'chat'),
    tools: tracedTools('playerBehaviourAgent', { playerProfileTool, previousQuestionsTool }),
  });
}
