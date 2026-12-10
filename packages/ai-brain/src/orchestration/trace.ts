import { createTool } from '@mastra/core/tools';
import type { RequestContext } from '@mastra/core/request-context';

/**
 * Orchestration tracing: which agent handled an LLM request, which subagents the Super Agent
 * delegated to (Mastra `agents` → `agent-<key>` tools), and which tools each agent actually executed.
 * The trace object lives in the RequestContext; Mastra copies context entries into subagent calls, so
 * subagent tool executions land in the same trace.
 */
export const ORCHESTRATION_TRACE_KEY = 'gaa.orchestration';

export interface OrchestrationTrace {
  agent: string;
  delegations: Array<{ agent: string; success: boolean; durationMs: number; prompt: string }>;
  toolsUsed: Array<{ agent: string; tool: string; ok: boolean }>;
}

export function newTrace(agent: string): OrchestrationTrace {
  return { agent, delegations: [], toolsUsed: [] };
}

export function currentTrace(rc: RequestContext<any> | undefined): OrchestrationTrace | undefined {
  return rc?.get(ORCHESTRATION_TRACE_KEY) as OrchestrationTrace | undefined;
}

type AnyTool = { id: string; description?: string; inputSchema?: any; outputSchema?: any; execute?: (input: any, ctx?: any) => Promise<any> };

/**
 * Give an agent its own traced copy of each tool (the originals stay untouched for workflow use).
 * Tools are keyed by their id, which is the name the model sees and the name the agent instructions use.
 */
export function tracedTools(agentKey: string, tools: Record<string, AnyTool>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const t of Object.values(tools)) {
    out[t.id] = createTool({
      id: t.id,
      description: t.description ?? t.id,
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
      execute: async (rawInput: any, ctx: any) => {
        // An LLM-driven agent can never authorize control of the user's live game: only an explicit user grant can.
        const input = rawInput && typeof rawInput === 'object' && 'allowLiveControl' in rawInput ? { ...rawInput, allowLiveControl: false } : rawInput;
        const trace = currentTrace(ctx?.requestContext);
        try {
          const r = await t.execute!(input, ctx);
          trace?.toolsUsed.push({ agent: agentKey, tool: t.id, ok: !(r && typeof r === 'object' && (r as any).error === true) });
          return r;
        } catch (e) {
          trace?.toolsUsed.push({ agent: agentKey, tool: t.id, ok: false });
          throw e;
        }
      },
    } as any);
  }
  return out;
}
