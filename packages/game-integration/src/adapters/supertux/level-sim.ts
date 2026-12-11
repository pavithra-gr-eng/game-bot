import type { GameEntity, GameEvent, GameObservation } from '@gaa/shared';
import { BADGUYS, TILE, terrainObstacles, terrainProfile, UNSTOMPABLE, type LevelModel } from './level';
import { TileFlag } from './tileset';

/**
 * Offline SuperTux level simulator for RL training from the level files (no game, no input to any window).
 *
 * The world is the real level: its collision grid (solid / one-way / hurting tiles), pits, coins, enemies at their
 * spawn points and the goal, all parsed from the game's own .stl file. Tux physics approximate SuperTux 0.7
 * (walk 230 px/s, run 320 px/s, gravity 1000 px/s², jump 520/580 px/s, releasing jump cuts the jump, a new jump
 * needs the key released first). Walking enemies patrol and turn at walls (some at ledges); stomping kills
 * stompable enemies; touching an enemy from the side, a hurting tile or falling out of the level is a death.
 *
 * Observations use exactly the schema the live SuperTux adapter produces (positions in tiles, entities near the
 * player, terrain obstacles), so a policy trained here is used directly for the player's live hints.
 */
export interface LevelSimOptions {
  /** Duration of one decision step (the action is held for this long). */
  stepMs?: number;
  /**
   * Training curriculum: start episodes at a random standable spot between the spawn and the goal (with this
   * probability), so long levels are covered quickly. Evaluation uses 0 (always the real spawn).
   */
  randomStartProb?: number;
}

const DT = 1 / 60;
const GRAVITY = 1000;
const MAX_FALL = 1000;
const WALK_MAX = 230;
const RUN_MAX = 320;
const WALK_KICK = 100;
const ACCEL_WALK = 300;
const ACCEL_RUN = 400;
const TURN_ACCEL = 900;
const FRICTION = 600;
const JUMP_V = 520;
const RUN_JUMP_V = 580;
const STOMP_BOUNCE = 300;
const ENEMY_SPEED = 80;
const W = 31;
const H = 31;
const NO_STOMP = UNSTOMPABLE;
/** Enemies that stay where they are (or only bob / jump in place). */
const STATIC_ENEMIES = new Set(['jumpy', 'flyingsnowball', 'zeekling', 'owl', 'skydive', 'stalactite', 'iceflame', 'flame', 'ghostflame', 'yeti', 'fish']);
/** Walkers that turn around at ledges instead of walking off. */
const LEDGE_TURNERS = new Set(['smartball', 'mriceblock', 'captainsnowball', 'crystallo']);

/** Control set of each SuperTux action id (mirrors SUPERTUX_ACTIONS). */
const ACTION_CONTROLS: Record<string, { dir: -1 | 0 | 1; jump: boolean; run: boolean }> = {
  idle: { dir: 0, jump: false, run: false },
  right: { dir: 1, jump: false, run: false },
  left: { dir: -1, jump: false, run: false },
  jump: { dir: 0, jump: true, run: false },
  right_jump: { dir: 1, jump: true, run: false },
  left_jump: { dir: -1, jump: true, run: false },
  run_right: { dir: 1, jump: false, run: true },
  run_right_jump: { dir: 1, jump: true, run: true },
  duck: { dir: 0, jump: false, run: false },
};

export interface SimSnapshot {
  x: number; y: number; vx: number; vy: number; onGround: boolean; jumpHeld: boolean; jumping: boolean; facing: 'left' | 'right';
  enemies: SimEnemy[]; collected: string[]; passed: string[]; tick: number; finished: 'success' | 'failure' | undefined;
}

interface SimEnemy { id: string; type: string; kind: GameEntity['kind']; x: number; y: number; vx: number; vy: number; alive: boolean; awake: boolean; static: boolean; behaviour?: string }

export class SuperTuxLevelSim {
  private readonly stepMs: number;
  private readonly randomStartProb: number;
  private rng = mulberry32(1);
  private x = 0; private y = 0; private vx = 0; private vy = 0;
  private onGround = false;
  private jumpHeld = false;
  private jumping = false;
  private facing: 'left' | 'right' = 'right';
  private enemies: SimEnemy[] = [];
  private collected = new Set<string>();
  private passedCheckpoints = new Set<string>();
  private tick = 0;
  private finished: 'success' | 'failure' | undefined;
  private readonly goalX: number;
  private readonly bottom: number;

  constructor(readonly levelId: string, readonly model: LevelModel, o: LevelSimOptions = {}) {
    this.stepMs = o.stepMs ?? 250;
    this.randomStartProb = o.randomStartProb ?? 0;
    this.goalX = model.goalX ?? (model.widthTiles - 3) * TILE;
    this.bottom = model.heightTiles * TILE;
  }

  /** Suggested episode length: enough steps to walk the whole level about 1.6 times. */
  get maxSteps(): number {
    return Math.ceil(((this.goalX - this.model.spawn.x) / WALK_MAX / (this.stepMs / 1000)) * 1.6) + 40;
  }

  /** Progress through the level in [0,1] (spawn → goal). */
  progress(obs: GameObservation): number {
    if (!obs.player) return 0;
    const span = Math.max(1, this.goalX - this.model.spawn.x);
    return Math.max(0, Math.min(1, (obs.player.position.x * TILE - this.model.spawn.x) / span));
  }

  async reset(options?: { seed?: number; levelId?: string }): Promise<GameObservation> {
    this.rng = mulberry32(options?.seed ?? 1);
    this.vx = 0; this.vy = 0; this.jumpHeld = false; this.jumping = false; this.facing = 'right';
    this.collected = new Set(); this.passedCheckpoints = new Set(); this.tick = 0; this.finished = undefined;
    const start = this.randomStartProb > 0 && this.rng() < this.randomStartProb ? this.randomStart() : undefined;
    if (start) { this.x = start.x; this.y = start.y; } else { this.x = this.model.spawn.x; this.y = this.model.spawn.y - H; this.dropToGround(); }
    this.enemies = this.model.entities
      .filter((e) => BADGUYS[e.type])
      .map((e) => ({
        id: e.id, type: e.type, kind: e.kind, x: e.px.x, y: e.px.y - (e.kind === 'hazard' ? 0 : 1), vx: -ENEMY_SPEED, vy: 0, alive: true, awake: false,
        static: STATIC_ENEMIES.has(e.type) || e.kind === 'hazard', behaviour: e.behaviour,
      }));
    // Enemies far behind a random start are irrelevant; enemies the start overlaps are removed (unfair spawn deaths).
    for (const en of this.enemies) if (Math.abs(en.x - this.x) < 3 * TILE && Math.abs(en.y - this.y) < 3 * TILE) en.alive = false;
    this.onGround = this.grounded();
    return this.observe([{ type: 'level_started', tick: 0 }]);
  }

  async step(actionId: string): Promise<{ observation: GameObservation; done: boolean; outcome?: 'success' | 'failure' }> {
    if (this.finished) return { observation: this.observe([]), done: true, outcome: this.finished };
    const c = ACTION_CONTROLS[actionId] ?? ACTION_CONTROLS.idle;
    const events: GameEvent[] = [];
    const ticks = Math.max(1, Math.round(this.stepMs / 1000 / DT));
    // A jump needs the key pressed (not held over from the previous step).
    const pressed = c.jump && !this.jumpHeld;
    for (let i = 0; i < ticks && !this.finished; i++) {
      this.tick++;
      this.updateTux(c, pressed && i === 0, events);
      if (this.finished) break;
      this.updateEnemies();
      this.interact(events);
    }
    this.jumpHeld = c.jump;
    return { observation: this.observe(events), done: !!this.finished, outcome: this.finished };
  }

  /** Full simulator state (for search: try actions from a state, then come back). */
  snapshot(): SimSnapshot {
    return {
      x: this.x, y: this.y, vx: this.vx, vy: this.vy, onGround: this.onGround, jumpHeld: this.jumpHeld, jumping: this.jumping, facing: this.facing,
      enemies: this.enemies.map((e) => ({ ...e })), collected: [...this.collected], passed: [...this.passedCheckpoints], tick: this.tick, finished: this.finished,
    };
  }

  restore(s: SimSnapshot): void {
    this.x = s.x; this.y = s.y; this.vx = s.vx; this.vy = s.vy; this.onGround = s.onGround; this.jumpHeld = s.jumpHeld; this.jumping = s.jumping; this.facing = s.facing;
    this.enemies = s.enemies.map((e) => ({ ...e })); this.collected = new Set(s.collected); this.passedCheckpoints = new Set(s.passed); this.tick = s.tick; this.finished = s.finished;
  }

  /** Tux's world position in pixels (for search heuristics). */
  get position(): { x: number; y: number } { return { x: this.x, y: this.y }; }

  /**
   * Find a sequence of actions that finishes the level from the real start (beam search over the deterministic
   * simulator, furthest progress first). Returns the best sequence found and whether it reaches the goal.
   */
  async planRoute(actions: string[], o: { beamWidth?: number; maxSteps?: number } = {}): Promise<{ actions: string[]; success: boolean; progress: number }> {
    const beam = o.beamWidth ?? 300;
    const maxSteps = o.maxSteps ?? this.maxSteps;
    await this.reset({ seed: 1 });
    type Node = { snap: SimSnapshot; path: string[]; score: number };
    let frontier: Node[] = [{ snap: this.snapshot(), path: [], score: this.x }];
    let best: Node = frontier[0];
    for (let step = 0; step < maxSteps && frontier.length; step++) {
      const next = new Map<string, Node>();
      for (const n of frontier) {
        for (const a of actions) {
          this.restore(n.snap);
          const r = await this.step(a);
          if (r.outcome === 'failure') continue;
          const path = [...n.path, a];
          if (r.outcome === 'success') return { actions: path, success: true, progress: 1 };
          const score = this.x - 0.02 * path.length * TILE;
          // One node per coarse physical state: positions within a few pixels and similar speeds are equivalent.
          const key = `${Math.round(this.x / 6)},${Math.round(this.y / 6)},${Math.round(this.vx / 60)},${Math.round(this.vy / 120)},${this.jumpHeld ? 1 : 0}`;
          const old = next.get(key);
          if (!old || old.score < score) next.set(key, { snap: this.snapshot(), path, score });
        }
      }
      frontier = [...next.values()].sort((a, b) => b.score - a.score).slice(0, beam);
      if (frontier[0] && frontier[0].snap.x > best.snap.x) best = frontier[0];
    }
    const span = Math.max(1, this.goalX - this.model.spawn.x);
    return { actions: best.path, success: false, progress: Math.max(0, Math.min(1, (best.snap.x - this.model.spawn.x) / span)) };
  }

  // ── Tux ─────────────────────────────────────────────────────────────────
  private updateTux(c: { dir: -1 | 0 | 1; jump: boolean; run: boolean }, pressJump: boolean, events: GameEvent[]): void {
    const max = c.run ? RUN_MAX : WALK_MAX;
    if (c.dir) {
      this.facing = c.dir > 0 ? 'right' : 'left';
      if (Math.sign(this.vx) === -c.dir) this.vx += c.dir * TURN_ACCEL * DT;
      else if (Math.abs(this.vx) < WALK_KICK) this.vx = c.dir * WALK_KICK;
      else this.vx += c.dir * (c.run ? ACCEL_RUN : ACCEL_WALK) * DT;
      if (Math.abs(this.vx) > max) this.vx = Math.sign(this.vx) * Math.max(max, Math.abs(this.vx) - FRICTION * DT);
    } else {
      const f = Math.min(Math.abs(this.vx), FRICTION * DT);
      this.vx -= Math.sign(this.vx) * f;
    }
    if (pressJump && this.onGround) {
      this.vy = -(Math.abs(this.vx) >= RUN_MAX - 20 ? RUN_JUMP_V : JUMP_V);
      this.onGround = false;
      this.jumping = true;
    } else if (!c.jump && this.jumping && this.vy < 0) {
      this.vy = 0; // releasing jump early cuts the jump, as in SuperTux
      this.jumping = false;
    }
    this.vy = Math.min(MAX_FALL, this.vy + GRAVITY * DT);

    // Horizontal move with wall collision.
    const nx = this.x + this.vx * DT;
    if (this.boxHits(nx, this.y, TileFlag.SOLID)) {
      this.x = this.vx > 0 ? Math.floor((nx + W) / TILE) * TILE - W - 0.01 : Math.floor(nx / TILE + 1) * TILE + 0.01;
      if (this.boxHits(this.x, this.y, TileFlag.SOLID)) this.x = nx - this.vx * DT; // fallback: stay
      this.vx = 0;
    } else this.x = nx;
    if (this.x < 0) { this.x = 0; this.vx = 0; }

    // Vertical move: land on solid or one-way tiles from above, bump into ceilings.
    const ny = this.y + this.vy * DT;
    if (this.vy > 0) {
      const footBefore = this.y + H;
      const row = Math.floor((ny + H) / TILE);
      const landable = this.rowHits(this.x, row, TileFlag.SOLID) || (footBefore <= row * TILE + 0.5 && this.rowHits(this.x, row, TileFlag.UNISOLID));
      if (landable) { this.y = row * TILE - H - 0.01; this.vy = 0; this.onGround = true; this.jumping = false; }
      else { this.y = ny; this.onGround = false; }
    } else {
      if (this.boxHits(this.x, ny, TileFlag.SOLID)) { this.y = Math.floor(ny / TILE + 1) * TILE + 0.01; this.vy = 0; this.jumping = false; }
      else this.y = ny;
      this.onGround = this.vy === 0 && this.grounded();
    }
    if (!this.onGround && this.vy >= 0) this.onGround = this.grounded() && this.vy === 0;

    if (this.y > this.bottom) return this.die(events, 'fell into a pit', 'gap');
    if (this.boxHits(this.x + 2, this.y + 2, TileFlag.HURTS | TileFlag.FIRE, W - 4, H - 2)) return this.die(events, 'touched spikes', 'hazard');
    if (this.x >= this.goalX) { this.finished = 'success'; events.push({ type: 'level_complete', tick: this.tick }); }
  }

  private die(events: GameEvent[], cause: string, entityKind?: GameEntity['kind'], entityType?: string): void {
    this.finished = 'failure';
    events.push({ type: 'player_died', tick: this.tick, cause, entityKind, entityType });
  }

  // ── Enemies, coins, checkpoints ─────────────────────────────────────────
  private updateEnemies(): void {
    for (const en of this.enemies) {
      if (!en.alive) continue;
      if (!en.awake) { if (Math.abs(en.x - this.x) < 700) en.awake = true; else continue; }
      if (en.static) continue;
      en.vy = Math.min(MAX_FALL, en.vy + GRAVITY * DT);
      const ny = en.y + en.vy * DT;
      const row = Math.floor((ny + 31) / TILE);
      if (en.vy > 0 && (this.rowHits(en.x, row, TileFlag.SOLID) || this.rowHits(en.x, row, TileFlag.UNISOLID))) { en.y = row * TILE - 31.01; en.vy = 0; } else en.y = ny;
      if (en.y > this.bottom) { en.alive = false; continue; }
      const nx = en.x + en.vx * DT;
      const ahead = en.vx > 0 ? nx + 31 : nx;
      const wall = this.solidAt(ahead, en.y + 16);
      const ledge = en.vy === 0 && LEDGE_TURNERS.has(en.type) && !this.standableAt(ahead, en.y + 33);
      if (wall || ledge || nx < 0) en.vx = -en.vx; else en.x = nx;
    }
  }

  private interact(events: GameEvent[]): void {
    for (const en of this.enemies) {
      if (!en.alive || !overlap(this.x, this.y, W, H, en.x + 2, en.y + 2, 28, 29)) continue;
      const fromAbove = this.vy > 0 && this.y + H - en.y < 14;
      if (fromAbove && !NO_STOMP.has(en.type) && en.kind !== 'hazard') {
        en.alive = false;
        this.vy = -(this.jumpHeld ? JUMP_V : STOMP_BOUNCE);
        events.push({ type: 'enemy_defeated', tick: this.tick, entityKind: 'enemy', entityType: en.type, entityId: en.id });
      } else {
        return this.die(events, `hit by ${en.type}`, en.kind, en.type);
      }
    }
    for (const e of this.model.entities) {
      if (e.kind === 'collectible' && !this.collected.has(e.id) && overlap(this.x, this.y, W, H, e.px.x + 4, e.px.y + 4, 24, 24)) {
        this.collected.add(e.id);
        events.push({ type: 'coin_collected', tick: this.tick, entityKind: 'collectible', entityType: e.type, entityId: e.id });
      } else if (e.kind === 'checkpoint' && !this.passedCheckpoints.has(e.id) && this.x >= e.px.x) {
        this.passedCheckpoints.add(e.id);
        events.push({ type: 'checkpoint_reached', tick: this.tick, entityKind: 'checkpoint', entityId: e.id });
      }
    }
  }

  // ── Observation (same schema as the live adapter) ───────────────────────
  private observe(events: GameEvent[]): GameObservation {
    const viewL = this.x - 640 - 15 * TILE, viewR = this.x + 640 + 15 * TILE;
    const entities: GameEntity[] = [];
    for (const e of this.model.entities) {
      if (BADGUYS[e.type] && e.kind !== 'hazard') continue;
      if (e.type === 'coin' && this.collected.has(e.id)) continue;
      if (e.kind !== 'gap' && (e.px.x < viewL || e.px.x > viewR)) continue;
      const { px: _px, ...rest } = e;
      entities.push(rest);
    }
    for (const en of this.enemies) {
      if (!en.alive || en.kind === 'hazard' || en.x < viewL || en.x > viewR) continue;
      entities.push({ id: en.id, kind: en.kind, type: en.type, position: { x: en.x / TILE, y: en.y / TILE }, behaviour: en.behaviour, active: true, stompable: !NO_STOMP.has(en.type) });
    }
    if (!this.finished) entities.push(...terrainObstacles(this.model, { x: this.x, y: this.y, w: 32, h: 32 }));
    const done = !!this.finished;
    return {
      gameId: 'supertux', tick: this.tick, levelId: this.levelId,
      screen: this.finished === 'failure' ? 'game_over' : this.finished === 'success' ? 'level_complete' : 'playing',
      // Velocity in tiles per second (the live adapter estimates it from Tux's movement between frames).
      player: { position: { x: this.x / TILE, y: this.y / TILE }, velocity: { x: this.vx / TILE, y: this.onGround ? 0 : this.vy / TILE }, onGround: this.onGround, facing: this.facing, powered: false, alive: this.finished !== 'failure' },
      entities, events, done,
      terrain: this.finished ? undefined : terrainProfile(this.model, { x: this.x, y: this.y, w: 32, h: 32 }),
      outcome: this.finished,
    };
  }

  // ── Collision helpers ───────────────────────────────────────────────────
  private attr(tx: number, ty: number): number {
    if (tx < 0 || ty < 0 || tx >= this.model.widthTiles || ty >= this.model.heightTiles) return 0;
    return this.model.attrs[ty * this.model.widthTiles + tx];
  }
  private solidAt(px: number, py: number): boolean { return (this.attr(Math.floor(px / TILE), Math.floor(py / TILE)) & TileFlag.SOLID) !== 0; }
  private standableAt(px: number, py: number): boolean { return (this.attr(Math.floor(px / TILE), Math.floor(py / TILE)) & (TileFlag.SOLID | TileFlag.UNISOLID)) !== 0; }
  private boxHits(x: number, y: number, flags: number, w = W, h = H): boolean {
    for (let ty = Math.floor(y / TILE); ty <= Math.floor((y + h) / TILE); ty++)
      for (let tx = Math.floor(x / TILE); tx <= Math.floor((x + w) / TILE); tx++) if (this.attr(tx, ty) & flags) return true;
    return false;
  }
  private rowHits(x: number, row: number, flags: number): boolean {
    for (let tx = Math.floor(x / TILE); tx <= Math.floor((x + W) / TILE); tx++) if (this.attr(tx, row) & flags) return true;
    return false;
  }
  private grounded(): boolean { return this.rowHits(this.x, Math.floor((this.y + H + 1) / TILE), TileFlag.SOLID | TileFlag.UNISOLID); }
  private dropToGround(): void {
    for (let i = 0; i < 2000 && !this.grounded() && this.y < this.bottom; i++) this.y += 1;
  }

  /** A random spot Tux can stand on between the spawn and the goal (top of a solid column, two free tiles above). */
  private randomStart(): { x: number; y: number } | undefined {
    const from = Math.floor(this.model.spawn.x / TILE), to = Math.floor(this.goalX / TILE) - 2;
    for (let attempt = 0; attempt < 40; attempt++) {
      const tx = from + Math.floor(this.rng() * Math.max(1, to - from));
      for (let ty = 2; ty < this.model.heightTiles; ty++) {
        const a = this.attr(tx, ty);
        if (!(a & (TileFlag.SOLID | TileFlag.UNISOLID)) || a & (TileFlag.HURTS | TileFlag.FIRE)) continue;
        if (this.attr(tx, ty - 1) & TileFlag.SOLID || this.attr(tx, ty - 2) & TileFlag.SOLID) continue;
        if (this.attr(tx + 1, ty - 1) & TileFlag.SOLID) continue;
        return { x: tx * TILE, y: ty * TILE - H - 0.01 };
      }
    }
    return undefined;
  }
}

function overlap(ax: number, ay: number, aw: number, ah: number, bx: number, by: number, bw: number, bh: number): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
