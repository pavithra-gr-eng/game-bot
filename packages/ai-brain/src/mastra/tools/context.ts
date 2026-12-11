import type { RequestContext } from '@mastra/core/request-context';
import { AppError } from '@gaa/shared';
import { BRAIN_CONTEXT_KEY, type BrainDependencies } from '../../ports';
import { ACTIVITY_REQUEST_KEY } from '../../orchestration/activity';

/**
 * Dependencies of the AI Brain hosted in this process. The Harness passes its dependencies explicitly through
 * Mastra's RequestContext; requests that reach the same Mastra instance from elsewhere (Mastra Studio, the Mastra
 * HTTP API) carry no context, and fall back to these so agents, tools and workflows still use the real game.
 */
let hostDeps: BrainDependencies | undefined;
export function setHostBrainDeps(deps: BrainDependencies): void {
  hostDeps = deps;
}

/** Resolve Brain dependencies: from the RequestContext when given, else from the Brain hosted in this process. */
export function brainDeps(ctx: { requestContext?: RequestContext<any> } | undefined): BrainDependencies {
  const deps = (ctx?.requestContext?.get(BRAIN_CONTEXT_KEY) as BrainDependencies | undefined) ?? hostDeps;
  if (!deps) throw new AppError('Brain dependencies missing from request context', 'BRAIN_CONTEXT_MISSING', 500);
  return deps;
}

/** The Super Agent request a workflow run belongs to (set by the orchestrator). */
export function currentRequest(rc: RequestContext<any> | undefined): { requestId?: string; request?: string } {
  return (rc?.get(ACTIVITY_REQUEST_KEY) as { requestId?: string; request?: string } | undefined) ?? { request: 'studio' };
}

/** Run a workflow step as one agent: the agent is shown as running this task while fn executes. */
export async function asAgent<T>(rc: RequestContext<any>, agent: string, task: string, fn: () => Promise<T> | T, detail?: (r: T) => string | undefined): Promise<T> {
  const act = brainDeps({ requestContext: rc }).activity;
  return act ? act.run(agent, task, currentRequest(rc), fn, detail) : fn();
}

/**
 * Invoke a Mastra tool from a workflow step with the same RequestContext, and unwrap
 * validation errors into exceptions so the workflow fails loudly instead of silently.
 */
export async function callTool<TOut>(tool: { id: string; execute?: (input: any, ctx?: any) => Promise<any> }, input: unknown, requestContext: RequestContext<any>): Promise<TOut> {
  if (!tool.execute) throw new Error(`Tool ${tool.id} has no execute function`);
  const out = await tool.execute(input, { requestContext });
  if (out && typeof out === 'object' && 'error' in out && (out as any).error === true) {
    throw new AppError(`Tool ${tool.id} failed: ${(out as any).message ?? 'validation error'}`, 'TOOL_FAILED', 500);
  }
  return out as TOut;
}
