/**
 * DEVELOPMENT MOCK — deterministic, seedable tile-platformer simulation.
 * It exists so the RL system, Harness and UI can be developed and tested without a real game.
 * It is a genuine environment (physics, enemies, hazards), so learning on it is real learning.
 */
import type { GameEntity, GameEvent, GameObservation, GameScreen, PlayerState } from '@gaa/shared';
import { GROUND_ROW, LEVEL_HEIGHT, MOCK_LEVELS, STAND_ROW, type MockLevelSpec } from './levels';

export const MOCK_GAME_ID = 'mock-platformer';
const JUMP_HEIGHT = 2;

interface Enemy {
  id: string;
  x: number;
  y: number;
  dir: 1 | -1;
  phase: number;
  active: boolean;
}

interface Item {
  id: string;
  ch: 'C' | 'P' | 'K' | 'G' | '^';
  x: number;
  y: number;
  taken: boolean;
}

export interface SimInput {
  left: boolean;
  right: boolean;
  jump: boolean;
  run: boolean;
  down: boolean;
}

export const NO_INPUT: SimInput = { left: false, right: false, jump: false, run: false, down: false };

function rng(seed: number) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class PlatformerSimulation {
  screen: GameScreen = 'menu';
  level: MockLevelSpec = MOCK_LEVELS[0];
  tick = 0;
  levelTick = 0;
  score = 0;
  coins = 0;
  lives: number;
  private solid = new Map<string, '#' | 'B' | '?' | 'b'>();
  private enemies: Enemy[] = [];
  private items: Item[] = [];
  private px = 0;
  private py = STAND_ROW;
  private prevPx = 0;
  private airUp = 0;
  private onGround = true;
  private facing: 'left' | 'right' = 'right';
  private powered = false;
  private invulnerable = 0;
  private alive = true;
  private respawnX = 0;
  private pending: GameEvent[] = [];
  private done = false;
  private outcome: 'success' | 'failure' | undefined;
  private lastVy = 0;

  constructor(
    private readonly startLives = 3,
    private seed = 1,
  ) {
    this.lives = startLives;
  }

  get levels(): MockLevelSpec[] {
    return MOCK_LEVELS;
  }

  // ── Menu / lifecycle ───────────────────────────────────────────────────
  start(): void {
    this.loadLevel(MOCK_LEVELS[0].id);
    this.pending.push({ type: 'game_started', tick: this.tick });
  }

  loadLevel(levelId: string, seed?: number): void {
    const spec = MOCK_LEVELS.find((l) => l.id === levelId);
    if (!spec) throw new Error(`Unknown level ${levelId}`);
    if (seed !== undefined) this.seed = seed;
    const rand = rng(this.seed);
    this.level = spec;
    this.solid.clear();
    const gapCols = new Set<number>();
    spec.gaps.forEach(([s, w]) => { for (let x = s; x < s + w; x++) gapCols.add(x); });
    for (let x = 0; x < spec.width; x++) if (!gapCols.has(x)) this.solid.set(`${x},${GROUND_ROW}`, '#');
    spec.tiles.forEach((t) => this.solid.set(`${t.x},${t.y}`, t.ch));
    this.enemies = [];
    this.items = [];
    spec.items.forEach((it, i) => {
      const y = it.y ?? STAND_ROW;
      if (it.ch === 'E') {
        this.enemies.push({ id: `enemy-${i}`, x: it.x, y, dir: rand() < 0.5 ? -1 : 1, phase: Math.floor(rand() * 2), active: true });
      } else {
        this.items.push({ id: `${it.ch}-${i}`, ch: it.ch, x: it.x, y, taken: false });
      }
    });
    this.px = spec.start;
    this.prevPx = spec.start;
    this.respawnX = spec.start;
    this.py = STAND_ROW;
    this.airUp = 0;
    this.onGround = true;
    this.facing = 'right';
    this.powered = false;
    this.invulnerable = 0;
    this.alive = true;
    this.levelTick = 0;
    this.done = false;
    this.outcome = undefined;
    this.screen = 'playing';
    this.pending.push({ type: 'level_started', tick: this.tick, data: { levelId: spec.id } });
  }

  restart(): void {
    this.lives = this.startLives;
    this.loadLevel(this.level.id);
  }

  nextLevel(): void {
    const idx = MOCK_LEVELS.findIndex((l) => l.id === this.level.id);
    const next = MOCK_LEVELS[idx + 1];
    if (next) this.loadLevel(next.id);
    else this.screen = 'menu';
  }

  setScreen(screen: GameScreen): void {
    this.screen = screen;
  }

  // ── Physics step ──────────────────────────────────────────────────────
  step(input: SimInput): void {
    if (this.screen !== 'playing' || this.done) return;
    this.tick++;
    this.levelTick++;
    if (this.invulnerable > 0) this.invulnerable--;
    this.prevPx = this.px;
    const startPy = this.py;

    const h = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    if (h !== 0) this.facing = h > 0 ? 'right' : 'left';
    if (input.jump && this.onGround) this.airUp = JUMP_HEIGHT;

    // Horizontal (step by step so walls and spikes cannot be tunnelled through).
    const speed = h === 0 ? 0 : input.run ? 2 : 1;
    for (let i = 0; i < speed; i++) {
      const nx = this.px + h;
      if (nx < 0 || nx >= this.level.width || this.isSolid(nx, this.py)) break;
      this.px = nx;
      if (this.checkSpikes()) return;
    }

    // Vertical.
    if (this.airUp > 0) {
      if (this.isSolid(this.px, this.py - 1)) {
        this.bump(this.px, this.py - 1);
        this.airUp = 0;
      } else {
        this.py -= 1;
        this.airUp--;
      }
      this.onGround = false;
    } else {
      const fall = input.down ? 2 : 1;
      for (let i = 0; i < fall; i++) {
        if (this.isSolid(this.px, this.py + 1)) {
          this.onGround = true;
          break;
        }
        this.py += 1;
        this.onGround = false;
        if (this.py >= LEVEL_HEIGHT) return this.die('gap');
      }
      if (!this.onGround && this.isSolid(this.px, this.py + 1)) this.onGround = true;
    }
    this.lastVy = this.py - startPy;

    if (this.checkSpikes()) return;
    this.collectItems();
    if (this.done) return;
    if (this.resolveEnemyContact(startPy)) return;

    // Enemies move every other tick.
    for (const e of this.enemies) {
      if (!e.active || (this.levelTick + e.phase) % 2 !== 0) continue;
      const ex0 = e.x;
      const nx = e.x + e.dir;
      const blocked = nx < 0 || nx >= this.level.width || this.isSolid(nx, e.y) || !this.isSolid(nx, e.y + 1);
      if (blocked) e.dir = (e.dir * -1) as 1 | -1;
      else e.x = nx;
      // Enemy walked into the player (or they swapped tiles).
      const swapped = e.y === this.py && ex0 === this.px && e.x === this.prevPx && this.prevPx !== this.px;
      if (e.active && ((e.x === this.px && e.y === this.py) || swapped)) {
        if (this.hurt(e)) return;
      }
    }

    if (this.levelTick >= this.level.timeLimit && !this.done) {
      this.pending.push({ type: 'custom', tick: this.tick, cause: 'time_up' });
      this.lives = 0;
      this.finish('failure');
      this.screen = 'game_over';
    }
  }

  private resolveEnemyContact(startPy: number): boolean {
    for (const e of this.enemies) {
      if (!e.active) continue;
      const overlap = e.x === this.px && e.y === this.py;
      const crossed = e.y === this.py && ((this.prevPx < e.x && this.px > e.x) || (this.prevPx > e.x && this.px < e.x));
      if (!overlap && !crossed) continue;
      if (overlap && this.py > startPy) {
        // Landed on the enemy from above: stomp.
        e.active = false;
        this.score += 100;
        this.airUp = 1;
        this.onGround = false;
        this.py -= 1;
        this.pending.push({ type: 'enemy_defeated', tick: this.tick, entityId: e.id, entityType: 'walker', entityKind: 'enemy' });
        continue;
      }
      if (this.hurt(e)) return true;
    }
    return false;
  }

  /** Returns true if the player died. */
  private hurt(e: Enemy): boolean {
    if (this.invulnerable > 0) return false;
    this.pending.push({ type: 'enemy_encountered', tick: this.tick, entityId: e.id, entityType: 'walker', entityKind: 'enemy' });
    if (this.powered) {
      this.powered = false;
      this.invulnerable = 4;
      return false;
    }
    this.die('enemy', e.id, 'walker');
    return true;
  }

  private checkSpikes(): boolean {
    const spike = this.items.find((i) => i.ch === '^' && i.x === this.px && i.y === this.py);
    if (!spike) return false;
    if (this.invulnerable > 0) return false;
    if (this.powered) {
      this.powered = false;
      this.invulnerable = 4;
      return false;
    }
    this.die('spikes', spike.id, 'spikes');
    return true;
  }

  private die(cause: string, entityId?: string, entityType?: string): void {
    this.alive = false;
    this.lives -= 1;
    this.pending.push({ type: 'player_died', tick: this.tick, cause, entityId, entityType, entityKind: cause === 'gap' ? 'gap' : cause === 'spikes' ? 'hazard' : 'enemy', data: { x: this.px, levelId: this.level.id } });
    if (this.lives <= 0) {
      this.finish('failure');
      this.screen = 'game_over';
      this.pending.push({ type: 'game_over', tick: this.tick });
    } else {
      // Respawn at the last checkpoint.
      this.px = this.respawnX;
      this.prevPx = this.respawnX;
      this.py = STAND_ROW;
      this.airUp = 0;
      this.onGround = true;
      this.alive = true;
      this.invulnerable = 4;
    }
  }

  private finish(outcome: 'success' | 'failure'): void {
    this.done = true;
    this.outcome = outcome;
  }

  private bump(x: number, y: number): void {
    const key = `${x},${y}`;
    if (this.solid.get(key) === '?') {
      this.solid.set(key, 'b');
      this.coins += 1;
      this.score += 50;
      this.pending.push({ type: 'block_hit', tick: this.tick, entityType: 'question_block', entityKind: 'block' });
      this.pending.push({ type: 'coin_collected', tick: this.tick, entityType: 'coin', entityKind: 'collectible' });
    }
  }

  private collectItems(): void {
    for (const it of this.items) {
      if (it.taken || it.x !== this.px || it.y !== this.py) continue;
      switch (it.ch) {
        case 'C':
          it.taken = true;
          this.coins++;
          this.score += 10;
          this.pending.push({ type: 'coin_collected', tick: this.tick, entityId: it.id, entityType: 'coin', entityKind: 'collectible' });
          break;
        case 'P':
          it.taken = true;
          this.powered = true;
          this.pending.push({ type: 'powerup_collected', tick: this.tick, entityId: it.id, entityType: 'shield_orb', entityKind: 'powerup' });
          break;
        case 'K':
          it.taken = true;
          this.respawnX = it.x;
          this.pending.push({ type: 'checkpoint_reached', tick: this.tick, entityId: it.id, entityType: 'checkpoint', entityKind: 'checkpoint' });
          break;
        case 'G':
          it.taken = true;
          this.score += 500;
          this.pending.push({ type: 'level_complete', tick: this.tick, entityId: it.id, entityType: 'goal_flag', entityKind: 'goal', data: { levelId: this.level.id } });
          this.finish('success');
          this.screen = 'level_complete';
          break;
        default:
          break;
      }
    }
  }

  private isSolid(x: number, y: number): boolean {
    if (y >= LEVEL_HEIGHT) return false;
    if (y < 0) return true;
    return this.solid.has(`${x},${y}`);
  }

  // ── Observation ────────────────────────────────────────────────────────
  observe(gameId = MOCK_GAME_ID): GameObservation {
    const events = this.pending;
    this.pending = [];
    const playing = this.screen === 'playing' || this.screen === 'level_complete' || this.screen === 'game_over';
    const player: PlayerState | undefined = playing
      ? {
          position: { x: this.px, y: this.py },
          velocity: { x: this.px - this.prevPx, y: this.onGround ? 0 : this.airUp > 0 ? -1 : Math.max(1, this.lastVy) },
          onGround: this.onGround,
          facing: this.facing,
          lives: this.lives,
          powered: this.powered,
          alive: this.alive,
        }
      : undefined;
    const goal = this.items.find((i) => i.ch === 'G');
    return {
      gameId,
      tick: this.tick,
      screen: this.screen,
      levelId: playing ? this.level.id : undefined,
      player,
      entities: playing ? this.entities() : [],
      score: this.score,
      coins: this.coins,
      progress: playing && goal ? Math.min(1, Math.max(0, (this.px - this.level.start) / (goal.x - this.level.start))) : undefined,
      events,
      done: this.done,
      outcome: this.outcome,
    };
  }

  private entities(): GameEntity[] {
    const out: GameEntity[] = [];
    for (const e of this.enemies) {
      if (!e.active) continue;
      out.push({ id: e.id, kind: 'enemy', type: 'walker', position: { x: e.x, y: e.y }, velocity: { x: e.dir * 0.5, y: 0 }, behaviour: 'patrols left and right, turns at walls and ledges', active: true });
    }
    for (const [s, w] of this.level.gaps) {
      out.push({ id: `gap-${s}`, kind: 'gap', type: 'pit', position: { x: s, y: GROUND_ROW }, size: { w, h: 1 } });
    }
    for (const [key, ch] of this.solid) {
      if (ch === '#') continue;
      const [x, y] = key.split(',').map(Number);
      out.push({ id: `block-${key}`, kind: 'block', type: ch === '?' ? 'question_block' : ch === 'b' ? 'used_block' : 'brick', position: { x, y }, size: { w: 1, h: 1 } });
    }
    for (const it of this.items) {
      if (it.taken && it.ch !== '^') continue;
      const map = {
        C: ['collectible', 'coin'],
        P: ['powerup', 'shield_orb'],
        K: ['checkpoint', 'checkpoint'],
        G: ['goal', 'goal_flag'],
        '^': ['hazard', 'spikes'],
      } as const;
      const [kind, type] = map[it.ch];
      out.push({ id: it.id, kind, type, position: { x: it.x, y: it.y }, size: { w: 1, h: 1 } });
    }
    return out;
  }

  renderText(): string {
    if (this.screen === 'menu' || this.screen === 'level_select') {
      return ['MOCK PLATFORMER (development adapter)', '', 'Press Enter to start', ...MOCK_LEVELS.map((l) => `  ${l.index}. ${l.name}`)].join('\n');
    }
    const rows: string[][] = Array.from({ length: LEVEL_HEIGHT }, () => new Array(this.level.width).fill('.'));
    for (const [key, ch] of this.solid) {
      const [x, y] = key.split(',').map(Number);
      if (rows[y]) rows[y][x] = ch;
    }
    for (const it of this.items) if (!it.taken || it.ch === '^') rows[it.y][it.x] = it.ch;
    for (const e of this.enemies) if (e.active) rows[e.y][e.x] = 'E';
    if (this.alive && this.py >= 0 && this.py < LEVEL_HEIGHT) rows[this.py][this.px] = this.powered ? '&' : '@';
    return rows.map((r) => r.join('')).join('\n');
  }
}
