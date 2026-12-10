import type { GameAdapter } from '@gaa/game-integration';
import type { RLEnvironment, StepOutcome } from '@gaa/reinforcement-learning';
import type { GameObservation } from '@gaa/shared';

/**
 * Bridges a game adapter to the RL environment contract. This is the only place where the
 * RL system meets the integration layer, which keeps both independent of each other.
 * All actions sent through the bridge are tagged as AI actions.
 */
export class AdapterEnvironment implements RLEnvironment<GameObservation> {
  private launched = false;

  constructor(
    private readonly adapter: GameAdapter,
    private readonly defaultLevelId: string,
  ) {}

  async reset(options?: { seed?: number; levelId?: string }): Promise<GameObservation> {
    if (!this.launched || !this.adapter.isRunning()) {
      await this.adapter.launch();
      this.launched = true;
    }
    return this.adapter.navigateMenu({ type: 'select_level', levelId: options?.levelId ?? this.defaultLevelId, seed: options?.seed }, 'ai');
  }

  async step(actionId: string): Promise<StepOutcome<GameObservation>> {
    const observation = await this.adapter.performAction(actionId, 'ai');
    return { observation, done: observation.done, outcome: observation.outcome };
  }
}
