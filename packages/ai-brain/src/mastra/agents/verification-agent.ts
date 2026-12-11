import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { verifyActionTool } from '../tools/rl-tools';
import { GROUNDING_RULES, modelSetup, type AgentContext } from './shared';

/** Checks a suggested action against the game's controls and recorded outcomes before it is recommended. */
export function createVerificationAgent(c: AgentContext) {
  return new Agent({
    id: 'verification-agent',
    name: 'Verification Agent',
    description: 'Checks that suggested actions are valid for the game and not known to get the player killed.',
    instructions: `You are the Verification Agent. Verify suggested actions with verify-action and report problems clearly.${GROUNDING_RULES}`,
    ...modelSetup(c.llm, 'chat'),
    tools: tracedTools('verificationAgent', { verifyActionTool }),
  });
}
