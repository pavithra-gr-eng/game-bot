import type { Mastra } from '@mastra/core';
import type { Knowledge } from '@mastra/core/knowledge';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import type { GameManifest } from '@gaa/shared';
import { seedKnowledgeFromManifest } from './capabilities/knowledge';
import { createGameKnowledge, gameScope, KNOWLEDGE_ID, syncGameKnowledge } from './knowledge/game-knowledge';
import { createMastra, WORKFLOW_DESCRIPTORS } from './mastra';
import { AGENT_KEYS, describeAgents, SuperAgentOrchestrator } from './mastra/agents';
import { setHostBrainDeps } from './mastra/tools/context';
import { AgentActivityMonitor } from './orchestration/activity';
import { modelFor, modelLabel } from './llm/llm-settings';
import type { BrainDependencies } from './ports';

export { WORKFLOW_DESCRIPTORS };

export interface AIBrainOptions {
  deps: BrainDependencies;
  /** libsql URL for Mastra conversation memory, e.g. "file:./data/mastra-memory.db" or ":memory:". */
  mastraMemoryUrl: string;
}

/**
 * The AI Brain: the Mastra instance (src/mastra: Super Agent, agents, workflows, tools) plus the Super Agent's
 * orchestrator the Harness talks to, and the live agent-activity monitor. Mastra Studio serves this same instance.
 */
export class AIBrain {
  readonly mastra: Mastra;
  readonly superAgent: SuperAgentOrchestrator;
  readonly conversationMemory: Memory;
  readonly activity: AgentActivityMonitor;
  private readonly mastraStorage: LibSQLStore;
  /** Mastra Knowledge: one game:<gameId> scope per game, synced from the knowledge database. */
  readonly knowledge: Knowledge;

  constructor(readonly options: AIBrainOptions) {
    const { deps } = options;
    this.activity = deps.activity ??= new AgentActivityMonitor(() => AGENT_KEYS);
    // One LibSQL store backs agent conversation memory, Mastra's workflow run snapshots and Knowledge.
    this.mastraStorage = new LibSQLStore({ id: 'gaa-mastra-store', url: options.mastraMemoryUrl });
    this.conversationMemory = new Memory({ storage: this.mastraStorage, options: { lastMessages: 12 } });
    this.knowledge = createGameKnowledge(this.mastraStorage, options.mastraMemoryUrl);
    this.mastra = createMastra({
      llm: deps.llm, storage: this.mastraStorage, conversationMemory: this.conversationMemory, knowledge: this.knowledge,
      defaultGameId: () => this.defaultGameId(),
    });
    this.superAgent = new SuperAgentOrchestrator(this.mastra, deps);
    // Requests that reach this Mastra instance without the Harness's context (Mastra Studio) use this brain's game.
    setHostBrainDeps(deps);
  }

  /** Release the Mastra storage connection (conversation memory / workflow snapshots). */
  async close(): Promise<void> {
    await this.mastraStorage.close().catch(() => undefined);
  }

  /** The first real (non-mock) registered game, else the first game: the default for requests without one. */
  defaultGameId(): string | undefined {
    const ids = this.deps.game.listGameIds();
    return ids.find((id) => !this.deps.game.getManifest(id).isMock) ?? ids[0];
  }

  /** Write a game's knowledge (documentation + what was learned from play) into Mastra Knowledge. Idempotent. */
  async syncKnowledge(gameId: string) {
    const manifest = this.deps.game.getManifest(gameId);
    return syncGameKnowledge(this.knowledge, this.deps.memory, manifest, (g, l) => {
      try { return this.deps.policy.getLevelStatus(g, l); } catch { return undefined; }
    });
  }

  get deps(): BrainDependencies {
    return this.options.deps;
  }

  /** Register a game in memory and seed its knowledge from the adapter manifest. */
  registerGame(manifest: GameManifest, adapterId: string): number {
    this.deps.memory.registerGame(manifest, adapterId);
    return seedKnowledgeFromManifest(this.deps.memory, manifest);
  }

  /** Registered agents with their live activity and the model the Harness selected for each. */
  agents() {
    const registered = Object.keys(this.mastra.listAgents());
    const live = this.activity.snapshot();
    return {
      agents: describeAgents().map((a) => ({
        ...a,
        registered: registered.includes(a.key),
        model: this.deps.llm.enabled ? modelLabel(modelFor(this.deps.llm, a.llmTask)) : null,
        activity: live.agents.find((s) => s.agent === a.key)!,
      })),
      requests: live.requests,
      events: live.events,
    };
  }

  status() {
    const registeredWorkflows = Object.keys(this.mastra.listWorkflows());
    const stats = this.deps.memory.workflowStats();
    return {
      framework: 'mastra',
      knowledge: { id: KNOWLEDGE_ID, scopes: this.deps.game.listGameIds().map(gameScope) },
      superAgent: this.superAgent.status(),
      agents: describeAgents().map((a) => ({ ...a, registered: Object.keys(this.mastra.listAgents()).includes(a.key) })),
      workflows: WORKFLOW_DESCRIPTORS.map((w) => ({ ...w, registered: registeredWorkflows.includes(w.key), stats: stats.find((s) => s.workflowId === w.id) ?? null })),
    };
  }
}
