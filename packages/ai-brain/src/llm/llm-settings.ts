import type { MastraModelConfig } from '@mastra/core/llm';

/**
 * LLM configuration, chosen by the Harness per task:
 * - chat: the Super Agent answering the player's questions (quality matters most);
 * - hint: the Hint Agent turning perception + learned knowledge into one short line (latency matters most).
 * Every other agent uses the chat model. Without credentials the platform still answers from perception,
 * game knowledge and the learned RL policy, and says when it is unsure.
 */
export type LlmTask = 'chat' | 'hint';

export interface LlmSettings {
  enabled: boolean;
  /**
   * Default model (chat): Mastra model-router id (e.g. "anthropic/claude-sonnet-5-5") or a model instance.
   * A model instance is used by tests to run the Super Agent / subagent orchestration offline with a scripted model.
   */
  model: string | MastraModelConfig;
  /** Per-task model overrides (falls back to `model`). */
  models?: Partial<Record<LlmTask, string | MastraModelConfig>>;
  reason: string;
  timeoutMs: number;
  /** Per-task time budget (falls back to timeoutMs). */
  timeouts?: Partial<Record<LlmTask, number>>;
}

export const DEFAULT_LLM_MODEL = 'anthropic/claude-sonnet-5-5';
export const DEFAULT_HINT_MODEL = 'anthropic/claude-haiku-5-5';

/** The model the Harness selected for a task. */
export function modelFor(llm: LlmSettings, task: LlmTask): string | MastraModelConfig {
  return llm.models?.[task] ?? llm.model;
}

export function timeoutFor(llm: LlmSettings, task: LlmTask): number {
  return llm.timeouts?.[task] ?? llm.timeoutMs;
}

/** Display name of a model. */
export function modelLabel(model: LlmSettings['model']): string {
  if (typeof model === 'string') return model;
  const m = model as { provider?: string; modelId?: string; id?: string };
  return m.provider && m.modelId ? `${m.provider}/${m.modelId}` : m.id ?? 'custom-model';
}

const PROVIDER_KEY_VARS: Record<string, string> = { moonshotai: 'MOONSHOT_API_KEY', 'moonshotai-cn': 'MOONSHOT_API_KEY' };

const withProvider = (id: string) => (id.includes('/') ? id : `anthropic/${id}`);

/**
 * Settings from the environment:
 *   LLM_MODEL (chat, default anthropic/claude-sonnet-5-5), LLM_HINT_MODEL (default anthropic/claude-haiku-5-5 when the
 *   chat model is Anthropic, else the chat model), LLM_TIMEOUT_MS (45 s), LLM_HINT_TIMEOUT_MS (6 s), LLM_DISABLED=1.
 */
export function resolveLlmSettings(env: NodeJS.ProcessEnv = process.env): LlmSettings {
  const model = env.LLM_MODEL ? withProvider(env.LLM_MODEL) : DEFAULT_LLM_MODEL;
  const provider = model.split('/')[0];
  const hint = env.LLM_HINT_MODEL ? withProvider(env.LLM_HINT_MODEL) : provider === 'anthropic' ? DEFAULT_HINT_MODEL : model;
  const timeoutMs = Number(env.LLM_TIMEOUT_MS ?? 45_000);
  const base = { model, models: { chat: model, hint }, timeoutMs, timeouts: { chat: timeoutMs, hint: Number(env.LLM_HINT_TIMEOUT_MS ?? 6_000) } };
  if (env.LLM_DISABLED === '1') return { ...base, enabled: false, reason: 'Disabled by LLM_DISABLED=1' };
  // Mastra model-router key variables that differ from <PROVIDER>_API_KEY.
  const keyVar = PROVIDER_KEY_VARS[provider] ?? `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`;
  if (!env[keyVar]) return { ...base, enabled: false, reason: `${keyVar} is not set` };
  return { ...base, enabled: true, reason: `chat: ${model}, hints: ${hint}` };
}
