import type { Mastra } from '@mastra/core';
import { Agent } from '@mastra/core/agent';
import type { MastraMemory } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { AppError, newId, type ChatResponse, type HintResponse } from '@gaa/shared';
import { BRAIN_CONTEXT_KEY, type BrainDependencies } from '../../ports';
import { classifyIntent, sourcePlanFor } from '../../orchestration/intent';
import { ACTIVITY_REQUEST_KEY } from '../../orchestration/activity';
import { modelFor, modelLabel } from '../../llm/llm-settings';
import type { Intent } from '../workflows/consult';
import { GROUNDING_RULES, modelSetup, withKnowledge, type AgentContext } from './shared';

/**
 * The Super Agent (Mastra agent "superAgent"). It writes the answers to the player's questions and may delegate to
 * the specialised agents through Mastra's agent-* tools. Which agents run for a request is decided by the
 * SuperAgentOrchestrator below; the Super Agent's LLM is only used when the request needs language reasoning.
 */
export function createSuperAgent(c: AgentContext & { subagents: Record<string, Agent>; memory?: MastraMemory }) {
  return new Agent({
    ...withKnowledge(c),
    id: 'super-agent',
    name: 'Super Agent',
    description: 'Central agent of the AI Harness. Understands player requests and the live game situation, delegates to specialised agents and composes the answer.',
    instructions: `You are the Super Agent of a gaming-buddy assistant. The player is playing a game right now and asks you something.
You are given the CURRENT GAME SITUATION (from the latest screenshot), KNOWN GAME FACTS, and WHAT WAS LEARNED from watching the player play. Use them first: answer about what is on screen now, not in general.
If you need more, delegate: current situation → agent-perceptionAgent; game facts → agent-knowledgeAgent; best move → agent-strategyAgent (then agent-verificationAgent); what was learned from play → agent-rlLearningAgent; the player's deaths and habits → agent-playerBehaviourAgent. Always pass the gameId you were given.
Answer in at most 3 short sentences, like a friendly gaming buddy.${GROUNDING_RULES}`,
    ...modelSetup(c.llm, 'chat'),
    agents: c.subagents,
    memory: c.memory,
  });
}

export type BrainRequest =
  | { kind: 'chat'; gameId: string; sessionId?: string; message: string }
  | { kind: 'hint'; gameId: string; mode: 'manual' | 'continuous'; previousFingerprint?: string; sessionId?: string }
  | { kind: 'gameplay'; payload: Record<string, unknown> & { gameId: string } };

export interface BrainPlan {
  workflowKey: 'answerQuestion' | 'situationalHint' | 'learnFromGameplay';
  workflowId: string;
  /** Short label of the request (shown in the agents panel). */
  request: string;
  reason: string;
  /** The agents the Super Agent decided this request needs, in execution order. */
  agents: string[];
  /** The model the Harness selected for the LLM part of this request (if any). */
  model?: string;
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

/** Agents a question needs, by intent (the Super Agent always coordinates). */
function agentsForIntent(intent: Intent, sourcePlan: Array<'rl_policy' | 'memory' | 'llm'>): string[] {
  const a = ['superAgent', 'perceptionAgent'];
  if (sourcePlan.includes('rl_policy')) a.push('strategyAgent', 'verificationAgent');
  if (sourcePlan.includes('memory')) a.push('knowledgeAgent');
  if (intent === 'why_died' || intent === 'stuck') a.push('playerBehaviourAgent');
  if (intent === 'learned' || intent === 'why_died' || intent === 'stuck') a.push('rlLearningAgent');
  return [...new Set(a)];
}

/**
 * The Super Agent's controller. For every request it decides which workflow runs, which agents take part and which
 * LLM is used (from the Harness's per-task configuration), records that plan as live agent activity, runs the Mastra
 * workflow with the Harness's dependencies, and returns the result to the Harness.
 */
export class SuperAgentOrchestrator {
  private traces: WorkflowTrace[] = [];
  private stats = { requests: 0, failures: 0, lastRequestAt: undefined as string | undefined };

  constructor(
    private readonly mastra: Mastra,
    private readonly deps: BrainDependencies,
  ) {}

  plan(req: BrainRequest): BrainPlan {
    const llm = this.deps.llm;
    switch (req.kind) {
      case 'chat': {
        const intent = classifyIntent(req.message);
        const sourcePlan = sourcePlanFor(intent);
        return {
          workflowKey: 'answerQuestion', workflowId: 'answer-question', intent, sourcePlan,
          request: `chat: "${req.message.slice(0, 60)}"`,
          agents: agentsForIntent(intent, sourcePlan),
          model: llm.enabled ? modelLabel(modelFor(llm, 'chat')) : undefined,
          reason: `Question classified as "${intent}": ${sourcePlan.join(' → ')}${llm.enabled ? `; the Super Agent answers with ${modelLabel(modelFor(llm, 'chat'))}` : ' (no LLM configured)'}.`,
        };
      }
      case 'hint':
        return {
          workflowKey: 'situationalHint', workflowId: 'situational-hint',
          request: req.mode === 'continuous' ? 'automatic hint' : 'Get Hint',
          agents: ['superAgent', 'perceptionAgent', 'strategyAgent', 'verificationAgent', 'knowledgeAgent', 'hintAgent'],
          model: llm.enabled ? modelLabel(modelFor(llm, 'hint')) : undefined,
          reason: req.mode === 'continuous'
            ? 'Automatic hint: fresh perception, learned policy and game knowledge; nothing is shown if nothing changed.'
            : `Hint for the current screen: perception → learned policy → knowledge → Hint Agent${llm.enabled ? ` (${modelLabel(modelFor(llm, 'hint'))})` : ''} → shown on the game window.`,
        };
      case 'gameplay':
        return {
          workflowKey: 'learnFromGameplay', workflowId: 'learn-from-gameplay', request: 'learning from your play',
          agents: ['superAgent', 'rlLearningAgent', 'playerBehaviourAgent'],
          reason: 'Recorded human gameplay: Q-learning updates, gameplay memory, persisted policy.',
        };
    }
  }

  async chat(req: Extract<BrainRequest, { kind: 'chat' }>): Promise<ChatResponse> {
    const plan = this.plan(req);
    const r = await this.run<any>(plan, req.gameId, {
      gameId: req.gameId, sessionId: req.sessionId, question: req.message, intent: plan.intent, sourcePlan: plan.sourcePlan,
    });
    return { ...r.result, workflow: plan.workflowId, runId: r.runId, plan: { agents: plan.agents, reason: plan.reason, model: plan.model } };
  }

  async hint(req: Extract<BrainRequest, { kind: 'hint' }>): Promise<HintResponse> {
    const plan = this.plan(req);
    const r = await this.run<HintResponse>(plan, req.gameId, { gameId: req.gameId, kind: req.mode, previousFingerprint: req.previousFingerprint, sessionId: req.sessionId });
    return r.result;
  }

  async learnFromGameplay(req: Extract<BrainRequest, { kind: 'gameplay' }>): Promise<any> {
    return (await this.run(this.plan(req), req.payload.gameId, req.payload)).result;
  }

  private async run<T>(plan: BrainPlan, gameId: string | undefined, inputData: unknown): Promise<{ runId: string; result: T }> {
    this.stats.requests++;
    this.stats.lastRequestAt = new Date().toISOString();
    const workflow = this.mastra.getWorkflow(plan.workflowKey as any);
    const runId = newId('wfr');
    const requestContext = new RequestContext();
    requestContext.set(BRAIN_CONTEXT_KEY, this.deps);
    requestContext.set(ACTIVITY_REQUEST_KEY, { requestId: runId, request: plan.request });
    const activity = this.deps.activity;
    activity?.plan({ requestId: runId, request: plan.request, reason: plan.reason, workflow: plan.workflowId, agents: plan.agents, model: plan.model });
    // The Super Agent coordinates the whole request.
    const releaseSuper = activity?.start('superAgent', `Coordinating ${plan.request}: ${plan.workflowId}`, { requestId: runId, request: plan.request });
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
      releaseSuper?.();
      activity?.finish('superAgent', `${plan.request}: ${plan.workflowId} ${status === 'success' ? 'done' : 'failed'}`, status === 'success', { requestId: runId, request: plan.request, startedAt: startedAt.getTime(), detail: error ?? `${durationMs} ms` });
      activity?.endRequest(runId, status === 'success');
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
    }
  }

  recentTraces(limit = 50): WorkflowTrace[] {
    return this.traces.slice(-limit).reverse();
  }

  status() {
    const llm = this.deps.llm;
    return {
      ...this.stats,
      llm: { enabled: llm.enabled, reason: llm.reason, models: { chat: modelLabel(modelFor(llm, 'chat')), hint: modelLabel(modelFor(llm, 'hint')) } },
    };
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
