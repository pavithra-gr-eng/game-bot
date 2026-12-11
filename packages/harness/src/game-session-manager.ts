import type { AdapterRegistry, GameAdapter } from '@gaa/game-integration';
import { ObservationStateEncoder, RewardFunction, type StateEncoder } from '@gaa/reinforcement-learning';
import type { GameManifest, GameObservation } from '@gaa/shared';

export interface GameRuntime {
  gameId: string;
  adapter: GameAdapter;
  manifest: GameManifest;
  encoder: StateEncoder<GameObservation>;
  reward: RewardFunction;
  /** Last observation of the human-facing instance (events stripped), used by the Brain's perception. */
  lastObservation: GameObservation | null;
}

/**
 * Owns the live (human-facing) adapter instance for each registered game and the per-game
 * RL plumbing derived from the adapter's learning hints. Games are fully isolated.
 */
export class GameSessionManager {
  private runtimes = new Map<string, GameRuntime>();

  constructor(private readonly registry: AdapterRegistry) {}

  init(): GameRuntime[] {
    for (const f of this.registry.list()) this.ensure(f.gameId);
    return [...this.runtimes.values()];
  }

  ensure(gameId: string): GameRuntime {
    let rt = this.runtimes.get(gameId);
    if (!rt) {
      const adapter = this.registry.get(gameId).create();
      const hints = adapter.getLearningHints?.() ?? {};
      rt = {
        gameId,
        adapter,
        manifest: adapter.getManifest(),
        encoder: new ObservationStateEncoder({ unit: hints.unit ?? 1, runSpeed: hints.runSpeed, positionTiles: hints.positionTiles }),
        reward: new RewardFunction({ unit: hints.unit ?? 1, ...(hints.rewards ?? {}) }),
        lastObservation: null,
      };
      this.runtimes.set(gameId, rt);
    }
    return rt;
  }

  get(gameId: string): GameRuntime {
    return this.ensure(gameId);
  }

  list(): GameRuntime[] {
    return [...this.runtimes.values()];
  }

  /** Swap the adapter of a game (e.g. mock → real) without touching Harness/Brain code. */
  replaceAdapter(gameId: string): GameRuntime {
    const old = this.runtimes.get(gameId);
    if (old?.adapter.isRunning()) void old.adapter.shutdown();
    this.runtimes.delete(gameId);
    return this.ensure(gameId);
  }

  remember(gameId: string, obs: GameObservation): void {
    this.get(gameId).lastObservation = { ...obs, events: [] };
  }

  async currentObservation(gameId: string): Promise<GameObservation | null> {
    const rt = this.get(gameId);
    if (!rt.adapter.isRunning()) return null;
    return rt.lastObservation ?? null;
  }
}
