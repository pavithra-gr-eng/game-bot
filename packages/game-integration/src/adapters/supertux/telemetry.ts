import type { GameEntity, GameEvent, GameObservation } from '@gaa/shared';
import { BADGUYS, terrainObstacles, TILE, type LevelModel } from './level';

/** One telemetry record published by the bridge script. Positions are world pixels. */
export interface Telemetry {
  life: number;
  ack: number;
  tick: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  coins: number;
  bonus: string;
  action: string;
  /** Badguys still present in the sector: index into the level's badguy names, with position when near. */
  badguys: Array<{ index: number; x?: number; y?: number }>;
}

const TEL_RE = /\(gaa_tel "([^"]*)"\)/;

export function parseTelemetry(line: string): Telemetry | null {
  const f = line.split(';');
  if (f.length < 11) return null;
  const n = (s: string) => Number(s);
  const t: Telemetry = {
    life: n(f[0]), ack: n(f[1]), tick: n(f[2]), x: n(f[3]), y: n(f[4]), vx: n(f[5]), vy: n(f[6]), coins: n(f[7]), bonus: f[8], action: f[9], badguys: [],
  };
  if ([t.life, t.ack, t.x, t.y].some((v) => Number.isNaN(v))) return null;
  for (const tok of f[10].trim().split(/\s+/).filter(Boolean)) {
    const [i, x, y] = tok.split(',').map(Number);
    if (Number.isNaN(i)) continue;
    t.badguys.push(x === undefined || Number.isNaN(x) ? { index: i } : { index: i, x, y });
  }
  return t;
}

/** Extract the telemetry line from a SuperTux save-game file. */
export function telemetryFromSavegame(src: string): Telemetry | null {
  const m = src.match(TEL_RE);
  return m ? parseTelemetry(m[1].replace(/\\"/g, '"')) : null;
}

export const isDeathAction = (action: string) => action === 'gameover';

/**
 * Builds generic GameObservations (tile units) from telemetry + the parsed level, and derives game events
 * from consecutive records: coins, power-ups, defeated enemies, death, level completion.
 */
export class TelemetryTracker {
  private prev?: Telemetry;
  private collectedCoins = new Set<string>();
  private gone = new Set<number>();
  private tick = 0;

  constructor(private readonly gameId: string, private readonly levelId: string, private readonly level: LevelModel) {}

  reset(): void {
    this.prev = undefined;
    this.collectedCoins.clear();
    this.gone.clear();
  }

  get goalX(): number {
    return this.level.goalX ?? (this.level.widthTiles - 3) * TILE;
  }

  /** Build the observation for a new record. `died` lets the caller report deaths seen out of band (restart). */
  observe(t: Telemetry, opts: { died?: boolean } = {}): GameObservation {
    this.tick++;
    const events: GameEvent[] = [];
    const prev = this.prev && this.prev.life === t.life ? this.prev : undefined;
    const tileX = t.x / TILE;
    const tileY = t.y / TILE;
    const dead = opts.died || isDeathAction(t.action) || t.y > this.level.heightTiles * TILE;
    const complete = !dead && t.x >= this.goalX;

    if (prev) {
      if (t.coins > prev.coins) {
        events.push({ type: 'coin_collected', tick: this.tick, value: t.coins - prev.coins, entityKind: 'collectible', entityType: 'coin' });
        // Mark the nearest static coin as collected so it is no longer reported.
        let best: { id: string; d: number } | undefined;
        for (const e of this.level.entities) {
          if (e.type !== 'coin' || this.collectedCoins.has(e.id)) continue;
          const d = Math.hypot(e.px.x - t.x, e.px.y - t.y);
          if (d < 96 && (!best || d < best.d)) best = { id: e.id, d };
        }
        if (best) this.collectedCoins.add(best.id);
      }
      if (t.bonus !== prev.bonus && t.bonus !== 'none' && prev.bonus === 'none') {
        events.push({ type: 'powerup_collected', tick: this.tick, entityKind: 'powerup', entityType: t.bonus });
      }
      const now = new Set(t.badguys.map((b) => b.index));
      for (const b of prev.badguys) {
        if (now.has(b.index) || this.gone.has(b.index)) continue;
        this.gone.add(b.index);
        const name = this.level.badguyNames[b.index] ?? `badguy_${b.index}`;
        const type = name.replace(/^gaa_/, '').replace(/_\d+$/, '');
        if (b.x !== undefined && Math.abs(b.x - t.x) < 400) events.push({ type: 'enemy_defeated', tick: this.tick, entityId: name, entityType: type, entityKind: BADGUYS[type]?.kind ?? 'enemy' });
      }
      if (t.x > prev.x + 1) events.push({ type: 'progress', tick: this.tick, value: (t.x - prev.x) / TILE });
    }
    if (dead) {
      const cause = this.deathCause(t);
      events.push({ type: 'player_died', tick: this.tick, ...cause });
    }
    if (complete) events.push({ type: 'level_complete', tick: this.tick });
    this.prev = t;

    const entities: GameEntity[] = [];
    const near = (x: number) => Math.abs(x - t.x) < 30 * TILE;
    for (const e of this.level.entities) {
      if (BADGUYS[e.type] && e.kind !== 'hazard') continue; // live positions come from telemetry
      if (e.type === 'coin' && this.collectedCoins.has(e.id)) continue;
      if (!near(e.px.x) && e.kind !== 'gap') continue;
      const { px: _px, ...rest } = e;
      entities.push(rest);
    }
    for (const b of t.badguys) {
      if (b.x === undefined || b.y === undefined) continue;
      const name = this.level.badguyNames[b.index] ?? `badguy_${b.index}`;
      const type = name.replace(/^gaa_/, '').replace(/_\d+$/, '');
      const info = BADGUYS[type];
      entities.push({ id: name, kind: info?.kind ?? 'enemy', type, position: { x: b.x / TILE, y: b.y / TILE }, behaviour: info?.behaviour, active: true });
    }
    // Walls / terrain steps that block Tux (from the collision grid).
    entities.push(...terrainObstacles(this.level, { x: t.x, y: t.y, w: 32, h: t.bonus !== 'none' ? 62 : 32 }));

    const onGround = !/jump|fall|buttjump|gameover/.test(t.action) && Math.abs(t.vy) < 1;
    return {
      gameId: this.gameId,
      tick: this.tick,
      screen: dead ? 'game_over' : complete ? 'level_complete' : 'playing',
      levelId: this.levelId,
      player: {
        position: { x: tileX, y: tileY },
        velocity: { x: t.vx / TILE, y: t.vy / TILE },
        onGround,
        facing: /left/.test(t.action) ? 'left' : 'right',
        powered: t.bonus !== 'none',
        alive: !dead,
      },
      entities,
      coins: t.coins,
      progress: Math.max(0, Math.min(1, t.x / this.goalX)),
      events,
      done: dead || complete,
      outcome: dead ? 'failure' : complete ? 'success' : undefined,
    };
  }

  private deathCause(t: Telemetry): { cause: string; entityType?: string; entityKind?: GameEntity['kind'] } {
    if (t.y > this.level.heightTiles * TILE - TILE) return { cause: 'fell into a pit', entityType: 'pit', entityKind: 'gap' };
    let best: { type: string; d: number; kind: GameEntity['kind'] } | undefined;
    for (const b of this.prev?.badguys ?? []) {
      if (b.x === undefined || b.y === undefined) continue;
      const d = Math.hypot(b.x - t.x, b.y - t.y);
      const type = (this.level.badguyNames[b.index] ?? '').replace(/^gaa_/, '').replace(/_\d+$/, '');
      if (d < 64 && (!best || d < best.d)) best = { type, d, kind: BADGUYS[type]?.kind ?? 'enemy' };
    }
    if (best) return { cause: `touched a ${best.type}`, entityType: best.type, entityKind: best.kind };
    for (const e of this.level.entities) {
      if (e.type === 'spikes' && Math.abs(e.px.x - t.x) < 48 && Math.abs(e.px.y - t.y) < 64) return { cause: 'touched spikes', entityType: 'spikes', entityKind: 'hazard' };
    }
    return { cause: 'unknown' };
  }
}
