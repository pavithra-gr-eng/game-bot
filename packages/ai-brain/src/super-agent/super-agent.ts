import type { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import { AppError, newId, type ChatResponse, type FullGameHints, type HintResponse } from '@gaa/shared';
import { BRAIN_CONTEXT_KEY, type BrainDependencies } from '../ports';
import type { Intent } from '../workflows/consult';
import { classifyIntent, sourcePlanFor } from './intent';
import { modelLabel } from '../llm/llm-settings';

export type BrainRequest =
  | { kind: 'chat'; gameId: string; sessionId?: string; message: string }
  | { kind: 'hint'; gameId: string; mode: 'manual' | 'continuous'; previousFingerprint?: string; sessionId?: string }
  | { kind: 'full_hints'; gameId: string }
  | { kind: 'gameplay'; payload: Record<string, unknown> & { gameId: string } }
  | { kind: 'training'; action: 'start' | 'stop'; gameId: string; levelId?: string; config?: Record<string, number | string>; resumeFromCheckpointId?: string; resume?: boolean; allowLiveControl?: boolean };

export interface BrainPlan {
  workflowKey: 'answerQuestion' | 'situationalHint' | 'fullGameHints' | 'learnFromGameplay' | 'trainingControl';
  workflowId: string;
  reason: string;
  intent?: Intent;
  sourcePlan?: Array<'rl_policy' | 'memory' | 'llm'>;
}

export interface WorkflowTrace {
  runId: string;
  workflowId: string;
  gameId?: string;
  status: string;
  startedAt: string;
  durationMs: number;
  steps: Array<{ id: string; status: string }>;
  plan: BrainPlan;
  error?: string;
}

/**
 * Super Agent orchestrator. It understands the request, decides which workflow (and which
 * knowledge sources) should handle it, runs the Mastra workflow with the Harness-provided
 * dependencies, and returns the result to the Harness. LLM-mode reasoning happens inside the
 * Mastra Super Agent (registered as "superAgent"), which the workflows call only when needed.
 */
export class SuperAgentOrchestrator {
  private traces: WorkflowTrace[] = [];
  private stats = { requests: 0, failures: 0, lastRequestAt: undefined as string | undefined };

  constructor(
    private readonly mastra: Mastra,
    private readonly deps: BrainDependencies,
  ) {}

  plan(req: BrainRequest): BrainPlan {
    switch (req.kind) {
      case 'chat': {
        const intent = classifyIntent(req.message);
        const sourcePlan = sourcePlanFor(intent);
        return {
          workflowKey: 'answerQuestion', workflowId: 'answer-question', intent, sourcePlan,
          reason: `Question classified as "${intent}"; consult ${sourcePlan.join(' → ')}.`,
        };
      }
      case 'hint':
        return { workflowKey: 'situationalHint', workflowId: 'situational-hint', reason: `${req.mode} hint requested for the current situation.` };
      case 'full_hints':
        return { workflowKey: 'fullGameHints', workflowId: 'full-game-hints', reason: 'Full game guide requested.' };
      case 'gameplay':
        return { workflowKey: 'learnFromGameplay', workflowId: 'learn-from-gameplay', reason: 'Learn from recorded human gameplay.' };
      case 'training':
        return { workflowKey: 'trainingControl', workflowId: 'training-control', reason: `Training command: ${req.action}.` };
    }
  }

  async chat(req: Extract<BrainRequest, { kind: 'chat' }>): Promise<ChatResponse> {
    const plan = this.plan(req);
    const r = await this.run<any>(plan, req.gameId, {
      gameId: req.gameId, sessionId: req.sessionId, question: req.message, intent: plan.intent, sourcePlan: plan.sourcePlan,
    });
    return { ...r.result, workflow: plan.workflowId, runId: r.runId };
  }

  async hint(req: Extract<BrainRequest, { kind: 'hint' }>): Promise<HintResponse> {
    const r = await this.run<HintResponse>(this.plan(req), req.gameId, { gameId: req.gameId, kind: req.mode, previousFingerprint: req.previousFingerprint, sessionId: req.sessionId });
    return r.result;
  }

  async fullHints(req: Extract<BrainRequest, { kind: 'full_hints' }>): Promise<FullGameHints> {
    const r = await this.run<FullGameHints>(this.plan(req), req.gameId, { gameId: req.gameId });
    return r.result;
  }

  async learnFromGameplay(req: Extract<BrainRequest, { kind: 'gameplay' }>): Promise<any> {
    return (await this.run(this.plan(req), req.payload.gameId, req.payload)).result;
  }

  async training(req: Extract<BrainRequest, { kind: 'training' }>): Promise<any> {
    const { kind: _k, ...input } = req;
    return (await this.run(this.plan(req), req.gameId, input)).result;
  }

  private async run<T>(plan: BrainPlan, gameId: string | undefined, inputData: unknown): Promise<{ runId: string; result: T }> {
    this.stats.requests++;
    this.stats.lastRequestAt = new Date().toISOString();
    const workflow = this.mastra.getWorkflow(plan.workflowKey as any);
    const requestContext = new RequestContext();
    requestContext.set(BRAIN_CONTEXT_KEY, this.deps);
    const runId = newId('wfr');
    const startedAt = new Date();
    let status = 'failed';
    let steps: Array<{ id: string; status: string }> = [];
    let error: string | undefined;
    try {
      const run = await workflow.createRun({ runId });
      const res: any = await run.start({ inputData: inputData as any, requestContext });
      status = res.status;
      steps = Object.entries(res.steps ?? {}).map(([id, s]: [string, any]) => ({ id, status: s?.status ?? 'unknown' }));
      if (res.status !== 'success') {
        const e = res.error;
        error = e instanceof Error ? e.message : typeof e === 'string' ? e : e?.message ?? `Workflow ended with status ${res.status}`;
        const appErr = e instanceof AppError ? e : e && typeof e.status === 'number' && typeof e.code === 'string' ? new AppError(error!, e.code, e.status, e.details) : undefined;
        throw appErr ?? new AppError(error!, 'WORKFLOW_FAILED', inferStatus(error!));
      }
      return { runId, result: res.result as T };
    } catch (e) {
      this.stats.failures++;
      error = error ?? (e instanceof Error ? e.message : String(e));
      this.deps.logger.error(`Workflow ${plan.workflowId} failed`, { runId, error });
      throw e instanceof AppError ? e : new AppError(error, 'WORKFLOW_FAILED', inferStatus(error));
    } finally {
      const durationMs = Date.now() - startedAt.getTime();
      const trace: WorkflowTrace = { runId, workflowId: plan.workflowId, gameId, status, startedAt: startedAt.toISOString(), durationMs, steps, plan, error };
      this.traces.push(trace);
      if (this.traces.length > 300) this.traces.shift();
      // High-frequency gameplay batches are traced in memory only, to keep the DB lean.
      if (plan.workflowKey !== 'learnFromGameplay' || status !== 'success') {
        this.deps.memory.recordWorkflowRun({
          id: runId, workflowId: plan.workflowId, gameId, status, input: summarizeInput(inputData), outputSummary: plan.reason, error, steps,
          startedAt: trace.startedAt, durationMs,
        });
      }
      this.deps.logger.debug(`Workflow ${plan.workflowId} ${status}`, { runId, durationMs });
    }
  }

  recentTraces(limit = 50): WorkflowTrace[] {
    return this.traces.slice(-limit).reverse();
  }

  status() {
    return { ...this.stats, llm: { enabled: this.deps.llm.enabled, model: modelLabel(this.deps.llm.model), reason: this.deps.llm.reason } };
  }
}

function summarizeInput(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const o = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[k] = Array.isArray(v) ? `[${v.length} items]` : v;
  return out;
}

function inferStatus(msg: string): number {
  if (/already running|CONFLICT|not running/i.test(msg)) return 409;
  if (/not found|unknown|required|invalid/i.test(msg)) return 400;
  return 500;
}
