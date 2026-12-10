import type { EntityKind, GameEntity, GameObservation } from '@gaa/shared';
import type { EncodedState, StateEncoder } from '../core/types';

/**
 * Game-agnostic state encoder over the generic GameObservation schema.
 *
 * It does not know about any specific game: it only reasons about entity *kinds*
 * (enemy, gap, obstacle, collectible, ...) relative to the player, discretised into
 * distance buckets so a tabular Q-learner can generalise across positions.
 * Adapters may tune distances through `unit` (size of one game "tile").
 */
export interface ObservationEncoderOptions {
  /** Game units per tile. Distances are measured in tiles. */
  unit?: number;
  /** Bucket edges in tiles for "near" / "mid" / "far". */
  nearTiles?: number;
  midTiles?: number;
  farTiles?: number;
  /** Vertical tolerance (tiles) to consider an entity at the player's height. */
  sameLevelTiles?: number;
}

type Bucket = 'none' | 'near' | 'mid' | 'far';

export class ObservationStateEncoder implements StateEncoder<GameObservation> {
  readonly id = 'observation-features';
  readonly version = 1;
  private readonly o: Required<ObservationEncoderOptions>;

  constructor(options: ObservationEncoderOptions = {}) {
    this.o = {
      unit: options.unit ?? 1,
      nearTiles: options.nearTiles ?? 1.5,
      midTiles: options.midTiles ?? 3,
      farTiles: options.farTiles ?? 5,
      sameLevelTiles: options.sameLevelTiles ?? 1.5,
    };
  }

  encode(obs: GameObservation): EncodedState {
    const features: Record<string, string | number | boolean> = {};
    if (obs.screen !== 'playing' || !obs.player) {
      features.screen = obs.screen;
      features.outcome = obs.outcome ?? 'none';
      return this.finish(features);
    }
    const p = obs.player;
    const u = this.o.unit;
    features.ground = p.onGround ? 1 : 0;
    features.vy = p.onGround ? 'still' : p.velocity.y < 0 ? 'rise' : 'fall';
    features.powered = p.powered ? 1 : 0;

    const ahead = (kinds: EntityKind[], dir: 1 | -1 = 1) =>
      nearestHorizontal(obs.entities, kinds, p.position.x, dir, u, (e) => this.sameLevel(e, p.position.y));

    features.threatAhead = this.bucket(ahead(['enemy', 'hazard']));
    features.threatBehind = this.bucket(ahead(['enemy', 'hazard'], -1), true);
    features.gapAhead = this.bucket(
      nearestHorizontal(obs.entities, ['gap'], p.position.x, 1, u, () => true),
    );
    features.obstacleAhead = this.bucket(ahead(['obstacle', 'block']));
    // Enemies standing on top / below matter for stomping and avoidance.
    features.enemyBelow = obs.entities.some(
      (e) =>
        e.kind === 'enemy' &&
        e.active !== false &&
        Math.abs(e.position.x - p.position.x) / u <= 1 &&
        (e.position.y - p.position.y) / u > 0.5 &&
        (e.position.y - p.position.y) / u <= 2.5,
    )
      ? 1
      : 0;
    const collectible = nearestHorizontal(obs.entities, ['collectible', 'powerup'], p.position.x, 1, u, () => true);
    features.itemAhead = collectible !== null && collectible <= this.o.midTiles ? 1 : 0;
    return this.finish(features);
  }

  private sameLevel(e: GameEntity, playerY: number): boolean {
    return Math.abs(e.position.y - playerY) / this.o.unit <= this.o.sameLevelTiles;
  }

  private bucket(dist: number | null, nearOnly = false): Bucket {
    if (dist === null) return 'none';
    if (dist <= this.o.nearTiles) return 'near';
    if (nearOnly) return 'none';
    if (dist <= this.o.midTiles) return 'mid';
    if (dist <= this.o.farTiles) return 'far';
    return 'none';
  }

  private finish(features: Record<string, string | number | boolean>): EncodedState {
    const keys = Object.keys(features).sort();
    const key = keys.map((k) => `${k}=${features[k]}`).join('|');
    return { key, features, vector: toVector(features) };
  }
}

function nearestHorizontal(
  entities: GameEntity[],
  kinds: EntityKind[],
  px: number,
  dir: 1 | -1,
  unit: number,
  filter: (e: GameEntity) => boolean,
): number | null {
  let best: number | null = null;
  for (const e of entities) {
    if (!kinds.includes(e.kind) || e.active === false || !filter(e)) continue;
    const width = e.size?.w ?? 0;
    // Distance from the player to the nearest edge of the entity in the given direction.
    const edge = dir === 1 ? e.position.x : e.position.x + width;
    const d = ((edge - px) * dir) / unit;
    if (d < -0.5) continue;
    const dist = Math.max(0, d);
    if (best === null || dist < best) best = dist;
  }
  return best;
}

const BUCKET_VALUE: Record<string, number> = { none: 0, far: 0.33, mid: 0.66, near: 1, still: 0, rise: 1, fall: -1 };

/** Numeric vector for function approximators (DQN). Stable ordering by feature name. */
export function toVector(features: Record<string, string | number | boolean>): number[] {
  return Object.keys(features)
    .sort()
    .map((k) => {
      const v = features[k];
      if (typeof v === 'number') return v;
      if (typeof v === 'boolean') return v ? 1 : 0;
      return BUCKET_VALUE[v] ?? 0;
    });
}

/** Human-readable explanation of a state key, used by hint/chat generation. */
export function describeStateFeatures(features: Record<string, string | number | boolean>): string[] {
  const on = (k: string) => String(features[k]) === '1' || features[k] === true;
  const facts: string[] = [];
  if (features.screen) {
    facts.push(`Screen: ${features.screen}`);
    return facts;
  }
  if (features.threatAhead && features.threatAhead !== 'none') facts.push(`Enemy or hazard ahead (${features.threatAhead})`);
  if (features.threatBehind === 'near') facts.push('Enemy or hazard close behind');
  if (on('enemyBelow')) facts.push('Enemy directly below');
  if (features.gapAhead && features.gapAhead !== 'none') facts.push(`Gap ahead (${features.gapAhead})`);
  if (features.obstacleAhead && features.obstacleAhead !== 'none') facts.push(`Obstacle ahead (${features.obstacleAhead})`);
  if (on('itemAhead')) facts.push('Collectible nearby');
  facts.push(on('ground') ? 'On the ground' : `In the air (${features.vy})`);
  if (on('powered')) facts.push('Powered up');
  return facts;
}
