import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { learnedStrategiesTool, recommendActionTool } from '../tools/rl-tools';
import { GROUNDING_RULES, modelSetup, type AgentContext } from './shared';

/** What to do next: the learned policy's best action for the current state, and recorded strategies. */
export function createStrategyAgent(c: AgentContext) {
  return new Agent({
    id: 'game-strategy-agent',
    name: 'Game Strategy Agent',
    description: 'Recommends what to do next from the policy learned from human play and the strategies recorded from past attempts.',
    instructions: `You are the Game Strategy Agent. Recommend actions using the learned policy (recommend-action) and recorded strategies (get-learned-strategies). Prefer the policy only when it reports reliable=true. Explain recommendations as keys to press.${GROUNDING_RULES}`,
    ...modelSetup(c.llm, 'chat'),
    tools: tracedTools('strategyAgent', { recommendActionTool, learnedStrategiesTool }),
  });
}
