import { createHash } from 'node:crypto';
import { MASTRA_SCOPES_KEY, type RequestContext } from '@mastra/core/request-context';
import { gameScope } from '../knowledge/game-knowledge';
import { z } from 'zod';
import { brainDeps } from '../tools/context';
import { modelLabel } from '../llm/llm-settings';
import { newTrace, ORCHESTRATION_TRACE_KEY, type OrchestrationTrace } from '../orchestration/trace';
import { nearbySchema, situationSchema } from '../tools/perception-tools';

export { situationSchema, nearbySchema };

export const sourceEnum = z.enum(['rl_policy', 'memory', 'llm', 'uncertain']);

export const rlConsultSchema = z.object({
  consulted: z.boolean(),
  used: z.boolean(),
  reason: z.string(),
  recommendation: z
    .object({
      actionId: z.string(), label: z.string(), keys: z.array(z.string()), qValue: z.number(), margin: z.number(),
      visits: z.number(), confidence: z.number(),
    })
    .optional(),
  verification: z.object({ verified: z.boolean(), notes: z.array(z.string()) }).optional(),
});

export const memoryConsultSchema = z.object({
  consulted: z.boolean(),
  sufficient: z.boolean(),
  reason: z.string(),
  text: z.string().optional(),
  confidence: z.number(),
  snippets: z.array(z.string()),
});

export const orchestrationSchema = z.object({
  agent: z.string(),
  delegations: z.array(z.object({ agent: z.string(), success: z.boolean(), durationMs: z.number(), prompt: z.string() })),
  toolsUsed: z.array(z.object({ agent: z.string(), tool: z.string(), ok: z.boolean() })),
});

export const llmConsultSchema = z.object({
  consulted: z.boolean(),
  used: z.boolean(),
  reason: z.string(),
  text: z.string().optional(),
  orchestration: orchestrationSchema.optional(),
});

export type RlConsult = z.infer<typeof rlConsultSchema>;
export type MemoryConsult = z.infer<typeof memoryConsultSchema>;
export type LlmConsult = z.infer<typeof llmConsultSchema>;

export function fingerprint(...parts: Array<string | undefined>): string {
  return createHash('sha1').update(parts.map((p) => p ?? '').join('|')).digest('hex').slice(0, 16);
}

/**
 * Ask a registered Mastra agent to generate text, with a timeout. Returns null text on any failure so the
 * workflow can fall back to stating uncertainty instead of crashing. The returned orchestration trace lists
 * the subagents the agent delegated to and the tools each of them executed.
 */
export async function generateWithAgent(
  mastra: any,
  agentKey: string,
  prompt: string,
  requestContext: RequestContext<any>,
  opts: { gameId?: string; threadId?: string; resourceId?: string; maxSteps?: number } = {},
): Promise<{ text: string | null; error?: string; orchestration: OrchestrationTrace; model: string }> {
  const deps = brainDeps({ requestContext });
  const trace = newTrace(agentKey);
  const model = modelLabel(deps.llm.model);
  if (!deps.llm.enabled) return { text: null, error: deps.llm.reason, orchestration: trace, model };
  // Knowledge: this run reads only this game's scope (game:<gameId>), never another game's pages.
  if (opts.gameId) requestContext.set(MASTRA_SCOPES_KEY, [gameScope(opts.gameId)]);
  const prev = requestContext.get(ORCHESTRATION_TRACE_KEY);
  requestContext.set(ORCHESTRATION_TRACE_KEY, trace);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const agent = mastra?.getAgent(agentKey);
    if (!agent) return { text: null, error: `Agent ${agentKey} not registered`, orchestration: trace, model };
    const call = agent.generate(prompt, {
      requestContext,
      maxSteps: opts.maxSteps ?? 4,
      ...(opts.threadId && opts.resourceId ? { memory: { thread: opts.threadId, resource: opts.resourceId } } : {}),
      delegation: {
        onDelegationComplete: (c: any) => {
          trace.delegations.push({ agent: agentKeyFromId(mastra, c.primitiveId), success: c.success !== false && !c.error, durationMs: Number(c.duration ?? 0), prompt: String(c.prompt ?? '').slice(0, 300) });
        },
      },
    });
    const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`LLM timed out after ${deps.llm.timeoutMs}ms`)), deps.llm.timeoutMs); });
    const res = await Promise.race([call, timeout]);
    const text = String(res?.text ?? '').trim();
    return text ? { text, orchestration: trace, model } : { text: null, error: 'LLM returned an empty response', orchestration: trace, model };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.logger.warn('LLM generation failed', { agentKey, error: msg });
    return { text: null, error: msg, orchestration: trace, model };
  } finally {
    if (timer) clearTimeout(timer);
    requestContext.set(ORCHESTRATION_TRACE_KEY, prev);
  }
}

/** Map a Mastra agent id (e.g. game-perception-agent) back to its registration key. */
function agentKeyFromId(mastra: any, id: string): string {
  try {
    for (const [key, a] of Object.entries<any>(mastra?.listAgents?.() ?? {})) if (a?.id === id) return key;
  } catch { /* fall through */ }
  return id;
}

export function contextBlock(situation: z.infer<typeof situationSchema>, snippets: string[], extra: string[] = []): string {
  return [
    'CURRENT GAME SITUATION:',
    situation.available ? `${situation.description}\n- ${situation.facts.join('\n- ')}` : situation.description,
    snippets.length ? `\nKNOWN GAME FACTS (from memory):\n- ${snippets.join('\n- ')}` : '\nKNOWN GAME FACTS: none found in memory.',
    ...extra,
  ].join('\n');
}
