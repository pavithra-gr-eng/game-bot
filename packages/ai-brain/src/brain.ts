import { Mastra } from '@mastra/core';
import type { Knowledge } from '@mastra/core/knowledge';
import { MASTRA_SCOPES_KEY } from '@mastra/core/request-context';
import { KNOWLEDGE_ROUTES } from '@mastra/server/server-adapter';
import { ConsoleLogger } from '@mastra/core/logger';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import type { GameManifest } from '@gaa/shared';
import { createSubagents, createSuperAgent, describeAgents } from './agents/agents';
import { seedKnowledgeFromManifest } from './capabilities/knowledge';
import { createGameKnowledge, gameScope, KNOWLEDGE_ID, syncGameKnowledge } from './knowledge/game-knowledge';
import type { BrainDependencies } from './ports';
import { SuperAgentOrchestrator } from './super-agent/super-agent';
import { setHostBrainDeps } from './tools/context';
import { answerQuestionWorkflow } from './workflows/answer-question';
import { fullGameHintsWorkflow } from './workflows/full-game-hints';
import { learnFromGameplayWorkflow } from './workflows/learn-from-gameplay';
import { situationalHintWorkflow } from './workflows/situational-hint';
import { trainingControlWorkflow } from './workflows/training-control';

export interface AIBrainOptions {
  deps: BrainDependencies;
  /** libsql URL for Mastra conversation memory, e.g. "file:./data/mastra-memory.db" or ":memory:". */
  mastraMemoryUrl: string;
}

export const WORKFLOW_DESCRIPTORS = [
  { key: 'answerQuestion', id: 'answer-question', description: 'Answer player questions: RL policy → memory → LLM → uncertainty', steps: ['perceive-situation', 'consult-rl-policy', 'consult-memory', 'consult-llm', 'compose-answer'] },
  { key: 'situationalHint', id: 'situational-hint', description: 'Manual / continuous situational hints with dedupe', steps: ['perceive-situation', 'consult-rl-and-memory', 'draft-hint', 'finalize-hint'] },
  { key: 'fullGameHints', id: 'full-game-hints', description: 'Per-level game guide from memory and RL', steps: ['gather-learning-data', 'assemble-guide'] },
  { key: 'learnFromGameplay', id: 'learn-from-gameplay', description: 'Learn from human gameplay (Q-updates, memory, evaluation, checkpoints)', steps: ['guard-human-source', 'update-rl-policy', 'store-gameplay-memory', 'evaluate-learning-progress'] },
  { key: 'trainingControl', id: 'training-control', description: 'Start/continue/stop RL training', steps: ['assess-training-request', 'execute-training-command'] },
] as const;

/**
 * The AI Brain: Mastra instance (Super Agent, subagents, workflows, memory) plus the
 * Super Agent orchestrator the Harness talks to. Mastra Studio (apps/studio) serves this same instance.
 */
export class AIBrain {
  readonly mastra: Mastra;
  readonly superAgent: SuperAgentOrchestrator;
  readonly conversationMemory: Memory;
  private readonly mastraStorage: LibSQLStore;
  /** Mastra Knowledge: one game:<gameId> scope per game, synced from the knowledge database. */
  readonly knowledge: Knowledge;

  constructor(readonly options: AIBrainOptions) {
    const { deps } = options;
    const workflows = {
      answerQuestion: answerQuestionWorkflow,
      situationalHint: situationalHintWorkflow,
      fullGameHints: fullGameHintsWorkflow,
      learnFromGameplay: learnFromGameplayWorkflow,
      trainingControl: trainingControlWorkflow,
    };
    // One LibSQL store backs both agent conversation memory and Mastra's workflow run snapshots.
    const mastraStorage = new LibSQLStore({ id: 'gaa-mastra-store', url: options.mastraMemoryUrl });
    this.mastraStorage = mastraStorage;
    this.conversationMemory = new Memory({ storage: mastraStorage, options: { lastMessages: 12 } });
    this.knowledge = createGameKnowledge(mastraStorage, options.mastraMemoryUrl);
    const subagents = createSubagents(deps.llm, this.knowledge);
    const superAgent = createSuperAgent(deps.llm, subagents, { trainingControl: trainingControlWorkflow, fullGameHints: fullGameHintsWorkflow }, this.conversationMemory, this.knowledge);
    this.mastra = new Mastra({
      agents: { superAgent, ...subagents },
      workflows,
      storage: mastraStorage,
      knowledge: { [KNOWLEDGE_ID]: this.knowledge },
      server: {
        // Studio's Knowledge page (browse + search the per-game pages).
        apiRoutes: [...KNOWLEDGE_ROUTES] as any,
        // Requests from Studio carry no game: give each run the scope of one game only, so games never mix.
        // Choose the game with the x-game-id header or STUDIO_GAME_ID; default: the first real (non-mock) game.
        middleware: [
          async (c: any, next: () => Promise<void>) => {
            const rc = c.get('requestContext');
            if (rc && !rc.get(MASTRA_SCOPES_KEY)) {
              const gameId = c.req.header('x-game-id') ?? process.env.STUDIO_GAME_ID ?? this.defaultGameId();
              if (gameId) rc.set(MASTRA_SCOPES_KEY, [gameScope(gameId)]);
            }
            await next();
          },
        ],
      },
      logger: new ConsoleLogger({ name: 'Mastra', level: (process.env.MASTRA_LOG_LEVEL as any) ?? 'warn' }),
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

  status() {
    const registeredAgents = Object.keys(this.mastra.listAgents());
    const registeredWorkflows = Object.keys(this.mastra.listWorkflows());
    const stats = this.deps.memory.workflowStats();
    return {
      framework: 'mastra',
      studioConnected: false,
      knowledge: { id: KNOWLEDGE_ID, scopes: this.deps.game.listGameIds().map(gameScope), vectorSearch: process.env.KNOWLEDGE_EMBEDDER ?? 'local hashed n-gram embedder' },
      superAgent: this.superAgent.status(),
      agents: describeAgents().map((a) => ({ ...a, registered: registeredAgents.includes(a.key) })),
      workflows: WORKFLOW_DESCRIPTORS.map((w) => ({
        ...w,
        registered: registeredWorkflows.includes(w.key),
        stats: stats.find((s) => s.workflowId === w.id) ?? null,
      })),
      memory: {
        store: 'sqlite (node:sqlite)',
        conversationStore: `libsql (${this.options.mastraMemoryUrl.startsWith('file:') ? 'file' : 'in-memory'})`,
        counts: this.deps.memory.memoryCounts(),
      },
    };
  }
}
