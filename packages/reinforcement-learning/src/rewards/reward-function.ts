import type { GameEvent, GameObservation } from '@gaa/shared';

/**
 * Configurable reward shaping over generic game events.
 * Games can override any value through their integration config.
 */
export interface RewardConfig {
  /** Reward per tile of forward progress (positive x). */
  progressPerUnit: number;
  /** Penalty per tile moved backwards. */
  regressPerUnit: number;
  coin: number;
  collectible: number;
  powerup: number;
  enemyDefeated: number;
  checkpoint: number;
  blockHit: number;
  levelComplete: number;
  death: number;
  /** Applied every step to encourage efficient play. */
  stepPenalty: number;
  unit: number;
}

export const DEFAULT_REWARD_CONFIG: RewardConfig = {
  progressPerUnit: 1,
  regressPerUnit: 0.5,
  coin: 2,
  collectible: 2,
  powerup: 5,
  enemyDefeated: 5,
  checkpoint: 5,
  blockHit: 0.5,
  levelComplete: 50,
  death: -50,
  stepPenalty: -0.1,
  unit: 1,
};

export interface RewardBreakdown {
  total: number;
  parts: Record<string, number>;
}

export class RewardFunction {
  readonly config: RewardConfig;

  constructor(config: Partial<RewardConfig> = {}) {
    this.config = { ...DEFAULT_REWARD_CONFIG, ...config };
  }

  compute(prev: GameObservation | undefined, next: GameObservation): RewardBreakdown {
    const c = this.config;
    const parts: Record<string, number> = { step: c.stepPenalty };
    if (prev?.player && next.player && next.player.alive) {
      const dx = (next.player.position.x - prev.player.position.x) / c.unit;
      if (dx > 0) parts.progress = dx * c.progressPerUnit;
      else if (dx < 0) parts.regress = dx * c.regressPerUnit;
    }
    for (const e of next.events) this.applyEvent(e, parts);
    const total = Object.values(parts).reduce((a, b) => a + b, 0);
    return { total, parts };
  }

  private applyEvent(e: GameEvent, parts: Record<string, number>): void {
    const c = this.config;
    const add = (k: string, v: number) => (parts[k] = (parts[k] ?? 0) + v);
    switch (e.type) {
      case 'coin_collected': add('coin', c.coin); break;
      case 'collectible_collected': add('collectible', c.collectible); break;
      case 'powerup_collected': add('powerup', c.powerup); break;
      case 'enemy_defeated': add('enemyDefeated', c.enemyDefeated); break;
      case 'checkpoint_reached': add('checkpoint', c.checkpoint); break;
      case 'block_hit': add('blockHit', c.blockHit); break;
      case 'level_complete': add('levelComplete', c.levelComplete); break;
      case 'player_died': add('death', c.death); break;
      default: break;
    }
  }
}
