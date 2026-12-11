import { createHintAgent } from './hint-agent';
import { createKnowledgeAgent } from './knowledge-agent';
import { createPerceptionAgent } from './perception-agent';
import { createPlayerBehaviourAgent } from './player-behaviour-agent';
import { createRlLearningAgent } from './rl-learning-agent';
import { createStrategyAgent } from './strategy-agent';
import { createVerificationAgent } from './verification-agent';
import type { AgentContext } from './shared';

export { createSuperAgent, SuperAgentOrchestrator } from './super-agent';
export type { BrainRequest, BrainPlan, WorkflowTrace } from './super-agent';
export { GROUNDING_RULES, modelCallOptions, type AgentContext } from './shared';

/** The specialised agents the Super Agent coordinates. Each owns the tools of its responsibility. */
export function createSubagents(c: AgentContext) {
  return {
    perceptionAgent: createPerceptionAgent(c),
    knowledgeAgent: createKnowledgeAgent(c),
    rlLearningAgent: createRlLearningAgent(c),
    strategyAgent: createStrategyAgent(c),
    playerBehaviourAgent: createPlayerBehaviourAgent(c),
    hintAgent: createHintAgent(c),
    verificationAgent: createVerificationAgent(c),
  };
}

export type Subagents = ReturnType<typeof createSubagents>;
export type AgentKey = 'superAgent' | keyof Subagents;

export interface AgentDescriptor {
  id: string;
  key: AgentKey;
  name: string;
  role: string;
  tools: string[];
  /** Which LLM task setting this agent's model comes from. */
  llmTask: 'chat' | 'hint';
}

export const AGENTS: AgentDescriptor[] = [
  { id: 'super-agent', key: 'superAgent', name: 'Super Agent', role: 'Decides which agents, tools and LLM handle each request and composes the answer', tools: ['agent-* delegation'], llmTask: 'chat' },
  { id: 'game-perception-agent', key: 'perceptionAgent', name: 'Game Perception Agent', role: 'Reads the latest game screenshot: enemies, hazards, gaps, items, progress', tools: ['perceive-situation', 'capture-game-frame'], llmTask: 'chat' },
  { id: 'game-knowledge-agent', key: 'knowledgeAgent', name: 'Game Knowledge Agent', role: 'Game facts: controls, enemies, hazards, objects, levels', tools: ['search-game-knowledge', 'record-game-knowledge', 'get-object-knowledge'], llmTask: 'chat' },
  { id: 'rl-learning-agent', key: 'rlLearningAgent', name: 'RL Learning Agent', role: "Learns a Q-learning policy from the human's play and reports what it learned", tools: ['get-learning-status', 'get-policy-insights'], llmTask: 'chat' },
  { id: 'game-strategy-agent', key: 'strategyAgent', name: 'Game Strategy Agent', role: 'Best next move from the learned policy and recorded strategies', tools: ['recommend-action', 'get-learned-strategies'], llmTask: 'chat' },
  { id: 'player-behaviour-agent', key: 'playerBehaviourAgent', name: 'Player Behaviour Agent', role: "The player's deaths, causes, habits and progress", tools: ['get-player-profile', 'get-previous-questions'], llmTask: 'chat' },
  { id: 'hint-agent', key: 'hintAgent', name: 'Hint Agent', role: 'Writes the short hint shown on top of the game window', tools: ['search-game-knowledge', 'get-recent-hints', 'show-hint-in-game'], llmTask: 'hint' },
  { id: 'verification-agent', key: 'verificationAgent', name: 'Verification Agent', role: 'Checks a suggested move is valid and not known to be deadly', tools: ['verify-action'], llmTask: 'chat' },
];

export const AGENT_KEYS: AgentKey[] = AGENTS.map((a) => a.key);

export function describeAgents(): AgentDescriptor[] {
  return AGENTS;
}
