import type { MastraModelConfig } from '@mastra/core/llm';

/**
 * LLM configuration. The LLM is optional: without credentials the platform answers from
 * reinforcement learning and memory only, and clearly states uncertainty otherwise.
 * The LLM never substitutes for RL policy execution.
 */
export interface LlmSettings {
  enabled: boolean;
  /**
   * Mastra model-router id (e.g. "anthropic/claude-opus-5-5") or a model instance. A model instance
   * is used by tests to run the Mastra Super Agent / subagent orchestration offline with a scripted model.
   */
  model: string | MastraModelConfig;
  reason: string;
  timeoutMs: number;
}

export const DEFAULT_LLM_MODEL = 'anthropic/claude-opus-5-5';

/** Display name of the configured model. */
export function modelLabel(model: LlmSettings['model']): string {
  if (typeof model === 'string') return model;
  const m = model as { provider?: string; modelId?: string; id?: string };
  return m.provider && m.modelId ? `${m.provider}/${m.modelId}` : m.id ?? 'custom-model';
}

const PROVIDER_KEY_VARS: Record<string, string> = { moonshotai: 'MOONSHOT_API_KEY', 'moonshotai-cn': 'MOONSHOT_API_KEY' };

export function resolveLlmSettings(env: NodeJS.ProcessEnv = process.env): LlmSettings {
  const model = env.LLM_MODEL ? (env.LLM_MODEL.includes('/') ? env.LLM_MODEL : `anthropic/${env.LLM_MODEL}`) : DEFAULT_LLM_MODEL;
  const timeoutMs = Number(env.LLM_TIMEOUT_MS ?? 45_000);
  if (env.LLM_DISABLED === '1') return { enabled: false, model, reason: 'Disabled by LLM_DISABLED=1', timeoutMs };
  const provider = model.split('/')[0];
  // Mastra model-router key variables that differ from <PROVIDER>_API_KEY.
  const keyVar = PROVIDER_KEY_VARS[provider] ?? `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`;
  if (!env[keyVar]) return { enabled: false, model, reason: `${keyVar} is not set`, timeoutMs };
  return { enabled: true, model, reason: `Using ${model}`, timeoutMs };
}
