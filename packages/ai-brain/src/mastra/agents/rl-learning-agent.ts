import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { learningStatusTool, policyInsightsTool } from '../tools/rl-tools';
import { GROUNDING_RULES, modelSetup, type AgentContext } from './shared';

/** Reinforcement learning from the HUMAN's play: Q-updates from observed transitions, persisted policy, what it learned. */
export function createRlLearningAgent(c: AgentContext) {
  return new Agent({
    id: 'rl-learning-agent',
    name: 'RL Learning Agent',
    description: "Learns a Q-learning policy from the human player's observed gameplay and reports what it has learned per level.",
    instructions: `You are the RL Learning Agent. You learn only from watching the human play (never by playing yourself). Report what was learned with get-learning-status and get-policy-insights.${GROUNDING_RULES}`,
    ...modelSetup(c.llm, 'chat'),
    tools: tracedTools('rlLearningAgent', { learningStatusTool, policyInsightsTool }),
  });
}
