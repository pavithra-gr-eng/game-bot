import { Agent } from '@mastra/core/agent';
import { tracedTools } from '../../orchestration/trace';
import { objectKnowledgeTool, recordKnowledgeTool, searchKnowledgeTool } from '../tools/knowledge-tools';
import { GROUNDING_RULES, modelSetup, withKnowledge, type AgentContext } from './shared';

/** Game facts: controls, enemies, hazards, objects and levels, kept separately per game. */
export function createKnowledgeAgent(c: AgentContext) {
  return new Agent({
    id: 'game-knowledge-agent',
    name: 'Game Knowledge Agent',
    description: 'Stores and retrieves game-specific knowledge (controls, objects, enemies, hazards, levels). Knowledge is isolated per game.',
    instructions: `You are the Game Knowledge Agent. Answer from the game's knowledge: use search-game-knowledge before answering. Record new verified facts with record-game-knowledge.${GROUNDING_RULES}`,
    ...withKnowledge(c),
    ...modelSetup(c.llm, 'chat'),
    tools: tracedTools('knowledgeAgent', { searchKnowledgeTool, recordKnowledgeTool, objectKnowledgeTool }),
  });
}
