import { MockPlatformerAdapter, AdapterRegistry, mockPlatformerFactory } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';
import type { RLEnvironment } from '@gaa/reinforcement-learning';
import type { GameObservation } from '@gaa/shared';
import { corridorFactory } from './corridor-adapter';

export const LLM_OFF = { enabled: false, model: 'anthropic/claude-opus-5-5', reason: 'disabled in tests', timeoutMs: 1000 };

export function makeHarness(opts: { withCorridor?: boolean } = {}) {
  const registry = new AdapterRegistry();
  registry.register(mockPlatformerFactory);
  if (opts.withCorridor) registry.register(corridorFactory);
  return new GameAIHarness({ inMemory: true, registry, llm: LLM_OFF }).init();
}

/** Minimal RL environment over a mock training instance (mirrors the Harness bridge). */
export function mockEnv(levelId = 'level-1'): RLEnvironment<GameObservation> {
  const a = new MockPlatformerAdapter().createTrainingInstance({ lives: 1 });
  return {
    async reset(o) {
      if (!a.isRunning()) await a.launch();
      return a.navigateMenu({ type: 'select_level', levelId: o?.levelId ?? levelId, seed: o?.seed }, 'ai');
    },
    async step(id) {
      const observation = await a.performAction(id, 'ai');
      return { observation, done: observation.done, outcome: observation.outcome };
    },
  };
}

/** Fast training config for tests. */
export const FAST_TRAINING = {
  maxEpisodes: 3000,
  evaluationInterval: 50,
  evaluationEpisodes: 10,
  requiredPassingEvaluations: 2,
};
