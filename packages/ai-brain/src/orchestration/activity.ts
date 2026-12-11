/**
 * Live agent activity, recorded by the code that actually runs each agent: the Super Agent marks the agents of
 * its plan as "waiting", each workflow step / tool / LLM call marks its agent "running" while it executes, and
 * "completed" or "failed" when it ends. Nothing here is simulated: an agent shows as running only while its
 * code is executing.
 */
export type AgentRunStatus = 'idle' | 'waiting' | 'running' | 'completed' | 'failed';

export interface AgentActivityState {
  /** Agent registration key, e.g. "perceptionAgent". */
  agent: string;
  status: AgentRunStatus;
  /** What the agent is doing (or did last). */
  task?: string;
  /** The request (Super Agent plan) this belongs to. */
  requestId?: string;
  /** The kind of request: chat, hint, auto-hint, learning. */
  request?: string;
  /** Result detail of the last finished task (e.g. which tool, which model, the error). */
  detail?: string;
  since: string;
  durationMs?: number;
}

export interface AgentActivityEvent extends AgentActivityState {
  at: string;
}

export interface PlannedRequest {
  requestId: string;
  request: string;
  /** Why the Super Agent chose this plan. */
  reason: string;
  workflow: string;
  agents: string[];
  model?: string;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'completed' | 'failed';
}

/** Completed / failed states fall back to idle after this long, so the panel shows what is current. */
const SETTLE_MS = 8_000;

export class AgentActivityMonitor {
  private states = new Map<string, AgentActivityState>();
  private events: AgentActivityEvent[] = [];
  private requests: PlannedRequest[] = [];
  private runningCount = new Map<string, number>();

  constructor(private readonly agentKeys: () => string[]) {}

  private set(agent: string, s: Omit<AgentActivityState, 'agent' | 'since'> & { since?: string }): void {
    const state: AgentActivityState = { agent, since: s.since ?? new Date().toISOString(), ...s };
    this.states.set(agent, state);
    this.events.push({ ...state, at: new Date().toISOString() });
    if (this.events.length > 300) this.events.splice(0, this.events.length - 300);
  }

  /** The Super Agent decided which agents a request needs: they wait until their step starts. */
  plan(p: Omit<PlannedRequest, 'startedAt' | 'status'>): void {
    this.requests.push({ ...p, startedAt: new Date().toISOString(), status: 'running' });
    if (this.requests.length > 50) this.requests.shift();
    for (const a of p.agents) {
      if ((this.runningCount.get(a) ?? 0) > 0) continue; // already busy with another request
      this.set(a, { status: 'waiting', task: `Queued for ${p.request}`, requestId: p.requestId, request: p.request });
    }
  }

  endRequest(requestId: string, ok: boolean): void {
    const r = this.requests.find((x) => x.requestId === requestId);
    if (r) { r.status = ok ? 'completed' : 'failed'; r.endedAt = new Date().toISOString(); }
    // Planned agents that were never needed (e.g. the LLM was not required) go back to idle.
    for (const [agent, s] of this.states) {
      if (s.requestId === requestId && s.status === 'waiting') this.set(agent, { status: 'idle', task: 'Not needed for this request', requestId, request: s.request });
    }
  }

  start(agent: string, task: string, ctx: { requestId?: string; request?: string } = {}): () => void {
    this.runningCount.set(agent, (this.runningCount.get(agent) ?? 0) + 1);
    this.set(agent, { status: 'running', task, requestId: ctx.requestId, request: ctx.request });
    let done = false;
    return () => { if (!done) { done = true; this.runningCount.set(agent, Math.max(0, (this.runningCount.get(agent) ?? 1) - 1)); } };
  }

  finish(agent: string, task: string, ok: boolean, ctx: { requestId?: string; request?: string; startedAt: number; detail?: string }): void {
    if ((this.runningCount.get(agent) ?? 0) > 0) return; // still running another task: keep "running"
    this.set(agent, { status: ok ? 'completed' : 'failed', task, requestId: ctx.requestId, request: ctx.request, detail: ctx.detail, durationMs: Date.now() - ctx.startedAt });
  }

  /** Run fn as `agent` doing `task`. */
  async run<T>(agent: string, task: string, ctx: { requestId?: string; request?: string }, fn: () => Promise<T> | T, detail?: (r: T) => string | undefined): Promise<T> {
    const startedAt = Date.now();
    const release = this.start(agent, task, ctx);
    try {
      const r = await fn();
      release();
      this.finish(agent, task, true, { ...ctx, startedAt, detail: detail?.(r) });
      return r;
    } catch (e) {
      release();
      this.finish(agent, task, false, { ...ctx, startedAt, detail: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  snapshot(): { agents: AgentActivityState[]; requests: PlannedRequest[]; events: AgentActivityEvent[] } {
    const now = Date.now();
    const agents = this.agentKeys().map((agent) => {
      const s = this.states.get(agent);
      if (!s) return { agent, status: 'idle' as const, since: new Date(0).toISOString() };
      if ((s.status === 'completed' || s.status === 'failed') && now - Date.parse(s.since) > SETTLE_MS) return { ...s, status: 'idle' as const };
      return s;
    });
    return { agents, requests: this.requests.slice(-10).reverse(), events: this.events.slice(-40).reverse() };
  }
}

/** RequestContext keys under which the activity monitor and the current request travel with a workflow run. */
export const ACTIVITY_KEY = 'gaa.activity';
export const ACTIVITY_REQUEST_KEY = 'gaa.activity.request';
