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
  /**
   * Player speed (tiles per second) from which the player counts as running. When set, a `speed` feature
   * (stop / walk / run) is added: long jumps need a run-up.
   */
  runSpeed?: number;
  /**
   * Where the player is, in buckets of this many tiles (x, y). Adds `pos_x` / `pos_y` features so places that look
   * alike (same nearby terrain and enemies) but need different moves are told apart. Position features are
   * optional refinements: {@link generalStateKey} removes them, and policies fall back to the general key.
   */
  positionTiles?: { x: number; y: number };
}

type Bucket = 'none' | 'near' | 'mid' | 'far';

export class ObservationStateEncoder implements StateEncoder<GameObservation> {
  readonly id = 'observation-features';
  /** v2: what the threat ahead is (stompable or not), gap width, wall height and player speed. */
  readonly version = 2;
  private readonly o: Required<Omit<ObservationEncoderOptions, 'runSpeed' | 'positionTiles'>> & Pick<ObservationEncoderOptions, 'runSpeed' | 'positionTiles'>;

  constructor(options: ObservationEncoderOptions = {}) {
    this.o = {
      unit: options.unit ?? 1,
      nearTiles: options.nearTiles ?? 1.5,
      midTiles: options.midTiles ?? 3,
      farTiles: options.farTiles ?? 5,
      sameLevelTiles: options.sameLevelTiles ?? 1.5,
      runSpeed: options.runSpeed,
      positionTiles: options.positionTiles,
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
    if (this.o.runSpeed) {
      const v = Math.abs(p.velocity.x) / u;
      features.speed = v < 1 ? 'stop' : v < this.o.runSpeed ? 'walk' : 'run';
    }

    const aheadOf = (kinds: EntityKind[], dir: 1 | -1 = 1) =>
      nearestEntity(obs.entities, kinds, p.position.x, dir, u, (e) => this.sameLevel(e, p.position.y));
    const ahead = (kinds: EntityKind[], dir: 1 | -1 = 1) => aheadOf(kinds, dir)?.dist ?? null;

    const threat = aheadOf(['enemy', 'hazard']);
    features.threatAhead = this.bucket(threat?.dist ?? null);
    // Can it be stomped? (hazards and enemies marked stompable=false must be jumped over or avoided)
    if (features.threatAhead !== 'none') features.threatStompable = threat!.entity.kind === 'enemy' && threat!.entity.stompable !== false ? 1 : 0;
    features.threatBehind = this.bucket(ahead(['enemy', 'hazard'], -1), true);
    const gap = nearestEntity(obs.entities, ['gap'], p.position.x, 1, u, () => true);
    features.gapAhead = this.bucket(gap?.dist ?? null);
    if (features.gapAhead !== 'none') features.gapWide = (gap!.entity.size?.w ?? 1) / u > 2 ? 1 : 0;
    const obstacle = aheadOf(['obstacle', 'block']);
    features.obstacleAhead = this.bucket(obstacle?.dist ?? null);
    if (features.obstacleAhead !== 'none') features.obstacleTall = (obstacle!.entity.size?.h ?? 1) / u >= 3 ? 1 : 0;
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
    if (this.o.positionTiles) {
      features[`${POSITION_PREFIX}x`] = Math.floor(p.position.x / u / this.o.positionTiles.x);
      features[`${POSITION_PREFIX}y`] = Math.floor(p.position.y / u / this.o.positionTiles.y);
    }
    // Ground shape ahead, when the adapter reports it: pit / down / flat / step / high / wall per probed column.
    obs.terrain?.forEach((h, i) => { features[`t${i + 1}`] = terrainBucket(h); });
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
  return nearestEntity(entities, kinds, px, dir, unit, filter)?.dist ?? null;
}

function nearestEntity(
  entities: GameEntity[],
  kinds: EntityKind[],
  px: number,
  dir: 1 | -1,
  unit: number,
  filter: (e: GameEntity) => boolean,
): { dist: number; entity: GameEntity } | null {
  let best: { dist: number; entity: GameEntity } | null = null;
  for (const e of entities) {
    if (!kinds.includes(e.kind) || e.active === false || !filter(e)) continue;
    const width = e.size?.w ?? 0;
    // Distance from the player to the nearest edge of the entity in the given direction.
    const edge = dir === 1 ? e.position.x : e.position.x + width;
    const d = ((edge - px) * dir) / unit;
    if (d < -0.5) continue;
    const dist = Math.max(0, d);
    if (best === null || dist < best.dist) best = { dist, entity: e };
  }
  return best;
}

/** Feature-name prefix of position refinements (removed by generalStateKey). */
export const POSITION_PREFIX = 'pos_';

/** The state key without position refinements: the general situation, shared by every place that looks alike. */
export function generalStateKey(key: string): string {
  if (!key.includes(POSITION_PREFIX)) return key;
  return key.split('|').filter((p) => !p.startsWith(POSITION_PREFIX)).join('|');
}

function terrainBucket(h: number | null): string {
  if (h === null) return 'pit';
  if (h <= -1) return 'down';
  if (h === 0) return 'flat';
  if (h === 1) return 'step';
  if (h <= 4) return 'high';
  return 'wall';
}

const BUCKET_VALUE: Record<string, number> = { none: 0, far: 0.33, mid: 0.66, near: 1, still: 0, rise: 1, fall: -1, stop: 0, walk: 0.5, run: 1, pit: -1, down: -0.5, flat: 0, step: 0.33, high: 0.66, wall: 1 };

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
  if (features.threatAhead && features.threatAhead !== 'none' && features.threatStompable !== undefined) facts.push(String(features.threatStompable) === '1' ? 'The threat ahead can be stomped' : 'The threat ahead cannot be stomped: jump over or avoid it');
  if (features.gapAhead && features.gapAhead !== 'none') facts.push(`${String(features.gapWide) === '1' ? 'Wide gap' : 'Gap'} ahead (${features.gapAhead})`);
  if (features.obstacleAhead && features.obstacleAhead !== 'none') facts.push(`${String(features.obstacleTall) === '1' ? 'Tall wall' : 'Obstacle'} ahead (${features.obstacleAhead})`);
  if (features.speed === 'run') facts.push('Running');
  if (on('itemAhead')) facts.push('Collectible nearby');
  facts.push(on('ground') ? 'On the ground' : `In the air (${features.vy})`);
  if (on('powered')) facts.push('Powered up');
  return facts;
}
