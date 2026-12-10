import { Agent } from '@mastra/core/agent';
import type { Knowledge } from '@mastra/core/knowledge';
import type { MastraMemory } from '@mastra/core/memory';
import type { LlmSettings } from '../llm/llm-settings';
import { captureFrameTool, perceiveSituationTool } from '../tools/perception-tools';
import { objectKnowledgeTool, recordKnowledgeTool, searchKnowledgeTool } from '../tools/knowledge-tools';
import {
  learnedStrategiesTool,
  listCheckpointsTool,
  policyInsightsTool,
  recommendActionTool,
  startTrainingTool,
  stopTrainingTool,
  trainingStatusTool,
  verifyActionTool,
} from '../tools/rl-tools';
import { playerProfileTool, previousQuestionsTool, recentHintsTool } from '../tools/player-tools';
import { tracedTools } from '../orchestration/trace';

const GROUNDING_RULES = `
Rules:
- Only state facts that come from tool results or the context you are given. Never invent controls, levels, enemies or mechanics.
- If the information is uncertain or missing, say so plainly instead of guessing.
- Keep answers short and practical: the player is in the middle of a game.
- Never claim the AI is "trained" unless the training status tool says a trained checkpoint is available.`;

export interface AgentDescriptor {
  id: string;
  key: string;
  name: string;
  role: string;
  tools: string[];
}

/** Specialised subagents. Each owns the tools for its responsibility. */
/**
 * Per-model call options. Kimi K2.6 (Moonshot, Anthropic-compatible API) thinks by default, which makes tool-using
 * agent calls slow enough to time out: answers here are short and grounded in tool results, so thinking is turned off.
 */
export function modelCallOptions(llm: LlmSettings): any {
  const id = typeof llm.model === 'string' ? llm.model : '';
  if (!id.startsWith('moonshotai')) return {};
  const thinking = { type: 'disabled' };
  return { providerOptions: { anthropic: { thinking }, moonshotai: { thinking } } };
}

/** Agents that read the game's Mastra Knowledge (per-game scope): perception, knowledge, hint (guide) and the Super Agent. */
export function createSubagents(llm: LlmSettings, knowledge?: Knowledge) {
  const kn = knowledge ? { knowledge } : {};
  const model = llm.model;
  const perceptionAgent = new Agent({
    id: 'game-perception-agent',
    ...kn,
    name: 'Game Perception Agent',
    description: 'Understands the current game screen: player state, enemies, obstacles, gaps, items and the encoded RL state.',
    instructions: `You are the Game Perception Agent. You interpret the current game situation using the perception tools and describe what is around the player.${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('perceptionAgent', { perceiveSituationTool, captureFrameTool }),
  });
  const knowledgeAgent = new Agent({
    id: 'game-knowledge-agent',
    ...kn,
    name: 'Game Knowledge Agent',
    description: "Stores and retrieves game-specific knowledge (controls, objects, enemies, obstacles, levels). Knowledge is isolated per game.",
    instructions: `You are the Game Knowledge Agent. Answer using the game's knowledge memory. Use search-game-knowledge before answering. Record new verified facts with record-game-knowledge.${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('knowledgeAgent', { searchKnowledgeTool, recordKnowledgeTool, objectKnowledgeTool }),
  });
  const rlTrainingAgent = new Agent({
    id: 'rl-training-agent',
    name: 'RL Training Agent',
    description: 'Coordinates Q-learning training runs, checkpoints and training status per level.',
    instructions: `You are the RL Training Agent. You coordinate reinforcement-learning training (Q-learning). You can report status, start or stop training and list checkpoints. A level counts as trained only when evaluation criteria were met.${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('rlTrainingAgent', { trainingStatusTool, startTrainingTool, stopTrainingTool, listCheckpointsTool }),
  });
  const strategyAgent = new Agent({
    id: 'game-strategy-agent',
    name: 'Game Strategy Agent',
    description: 'Knows routes, actions and strategies: queries the learned RL policy and recorded successful/unsuccessful strategies.',
    instructions: `You are the Game Strategy Agent. Recommend actions using the learned RL policy (recommend-action) and recorded strategies. Prefer the RL policy when it reports reliable=true. Explain recommendations in terms of keys to press.${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('strategyAgent', { recommendActionTool, policyInsightsTool, learnedStrategiesTool }),
  });
  const playerBehaviourAgent = new Agent({
    id: 'player-behaviour-agent',
    name: 'Player Behaviour Agent',
    description: "Learns from the human player's gameplay: deaths, causes, habits and progress.",
    instructions: `You are the Player Behaviour Agent. Analyse the player's recorded gameplay and point out patterns (where they die, what they over-use).${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('playerBehaviourAgent', { playerProfileTool, previousQuestionsTool }),
  });
  const hintAgent = new Agent({
    id: 'hint-agent',
    ...kn,
    name: 'Hint Agent',
    description: 'Generates short, situation-specific hints from perception, RL policy and game memory.',
    instructions: `You are the Hint Agent. Produce ONE short hint (max 2 sentences) for the player's current situation. Use the situation, policy recommendation and knowledge you are given. Avoid repeating recent hints. If you are not sure, say what is uncertain.${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('hintAgent', { perceiveSituationTool, recommendActionTool, searchKnowledgeTool, recentHintsTool }),
  });
  const verificationAgent = new Agent({
    id: 'verification-agent',
    name: 'Verification Agent',
    description: 'Checks that suggested actions and strategies are valid for the game and not known to fail.',
    instructions: `You are the Verification Agent. Verify suggested actions with verify-action and report problems clearly.${GROUNDING_RULES}`,
    model,
    defaultOptions: modelCallOptions(llm),
    tools: tracedTools('verificationAgent', { verifyActionTool }),
  });
  return { perceptionAgent, knowledgeAgent, rlTrainingAgent, strategyAgent, playerBehaviourAgent, hintAgent, verificationAgent };
}

export type Subagents = ReturnType<typeof createSubagents>;

/** The Super Agent: central intelligent agent of the Brain, supervising the subagents and workflows. */
export function createSuperAgent(llm: LlmSettings, subagents: Subagents, workflows: Record<string, any>, memory?: MastraMemory, knowledge?: Knowledge) {
  return new Agent({
    ...(knowledge ? { knowledge } : {}),
    id: 'super-agent',
    name: 'Super Agent',
    description: 'Central agent of the AI Brain. Understands player requests and the game situation, delegates to specialised agents and workflows, and decides which knowledge source to trust.',
    instructions: `You are the Super Agent of a game-assistance AI. You help a player who is currently playing a game.
Source priority: 1) a reliable learned RL policy, 2) the game's knowledge (search it with knowledge_search / knowledge_read; it holds this game's documentation, controls, enemies, hazards, levels and what was learned from play), 3) your own reasoning. If information is uncertain, say so.
Delegate to specialised agents with the agent-* tools: current situation → agent-perceptionAgent; game facts → agent-knowledgeAgent; best move → agent-strategyAgent (then agent-verificationAgent to validate it); training status → agent-rlTrainingAgent; player habits → agent-playerBehaviourAgent; hints → agent-hintAgent. Always pass the gameId you were given to subagents. Never start or stop training unless the player explicitly asked for it. You can never authorize control of the player's live game.${GROUNDING_RULES}`,
    model: llm.model,
    defaultOptions: modelCallOptions(llm),
    agents: subagents,
    workflows,
    memory,
  });
}

export function describeAgents(): AgentDescriptor[] {
  return [
    { id: 'super-agent', key: 'superAgent', name: 'Super Agent', role: 'Understands requests, selects workflows and knowledge sources, coordinates subagents', tools: ['agent-* delegation', 'workflow-* delegation'] },
    { id: 'game-perception-agent', key: 'perceptionAgent', name: 'Game Perception Agent', role: 'Situation understanding from observations/frames', tools: ['perceive-situation', 'capture-game-frame'] },
    { id: 'game-knowledge-agent', key: 'knowledgeAgent', name: 'Game Knowledge Agent', role: 'Game-specific knowledge storage and retrieval', tools: ['search-game-knowledge', 'record-game-knowledge', 'get-object-knowledge'] },
    { id: 'rl-training-agent', key: 'rlTrainingAgent', name: 'RL Training Agent', role: 'Coordinates Q-learning training, checkpoints and status', tools: ['get-training-status', 'start-training', 'stop-training', 'list-checkpoints'] },
    { id: 'game-strategy-agent', key: 'strategyAgent', name: 'Game Strategy Agent', role: 'RL policy queries, routes and strategies', tools: ['recommend-action', 'get-policy-insights', 'get-learned-strategies'] },
    { id: 'player-behaviour-agent', key: 'playerBehaviourAgent', name: 'Player Behaviour Agent', role: "Learns from the player's gameplay", tools: ['get-player-profile', 'get-previous-questions'] },
    { id: 'hint-agent', key: 'hintAgent', name: 'Hint Agent', role: 'Situation-specific hints', tools: ['perceive-situation', 'recommend-action', 'search-game-knowledge', 'get-recent-hints'] },
    { id: 'verification-agent', key: 'verificationAgent', name: 'Verification Agent', role: 'Validates suggested actions/strategies', tools: ['verify-action'] },
  ];
}
