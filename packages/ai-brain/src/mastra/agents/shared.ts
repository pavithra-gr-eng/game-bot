import type { Knowledge } from '@mastra/core/knowledge';
import { modelFor, type LlmSettings, type LlmTask } from '../../llm/llm-settings';

export const GROUNDING_RULES = `
Rules:
- Only state facts that come from tool results or the context you are given. Never invent controls, levels, enemies or mechanics.
- If the information is uncertain or missing, say so plainly instead of guessing.
- Keep answers short and practical: the player is in the middle of a game.
- The AI never plays the game and never presses keys: it only watches the human play and learns from it.`;

/**
 * Per-model call options. Kimi (Moonshot, Anthropic-compatible API) thinks by default, which makes tool-using
 * agent calls slow enough to time out: answers here are short and grounded in tool results, so thinking is turned off.
 */
export function modelCallOptions(model: unknown): any {
  const id = typeof model === 'string' ? model : '';
  if (!id.startsWith('moonshotai')) return {};
  const thinking = { type: 'disabled' };
  return { providerOptions: { anthropic: { thinking }, moonshotai: { thinking } } };
}

/** Model + call options the Harness configured for a task. */
export function modelSetup(llm: LlmSettings, task: LlmTask) {
  const model = modelFor(llm, task);
  return { model, defaultOptions: modelCallOptions(model) };
}

export interface AgentContext {
  llm: LlmSettings;
  /** Mastra Knowledge with one scope per game (agents that read game documentation). */
  knowledge?: Knowledge;
}

export const withKnowledge = (c: AgentContext) => (c.knowledge ? { knowledge: c.knowledge } : {});
