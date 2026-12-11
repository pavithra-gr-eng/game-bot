import { readFileSync } from 'node:fs';
import type { EntityKind, GameEntity } from '@gaa/shared';
import { child, children, head, numbersOf, numProp, parseSExpr, prop, type SList } from './sexpr';
import { TileFlag, type Tileset } from './tileset';

export const TILE = 32;
export const DEFAULT_DECAL_IMAGE = 'images/decal/explanations/billboard-bigtux.png';

/** Badguy object names in SuperTux levels and how the assistant should classify them. */
export const BADGUYS: Record<string, { kind: EntityKind; behaviour: string }> = {
  snowball: { kind: 'enemy', behaviour: 'walks back and forth; stomp it' },
  bouncingsnowball: { kind: 'enemy', behaviour: 'bounces; stomp it' },
  flyingsnowball: { kind: 'enemy', behaviour: 'flies up and down; stomp it' },
  captainsnowball: { kind: 'enemy', behaviour: 'jumps over gaps; stomp it' },
  mriceblock: { kind: 'enemy', behaviour: 'stomp to make it a shell you can kick' },
  mrbomb: { kind: 'enemy', behaviour: 'explodes after being stomped; keep away' },
  goldbomb: { kind: 'enemy', behaviour: 'explodes after being stomped; keep away' },
  jumpy: { kind: 'enemy', behaviour: 'jumps in place; pass when it is low' },
  smartball: { kind: 'enemy', behaviour: 'turns at ledges; stomp it' },
  spiky: { kind: 'enemy', behaviour: 'cannot be stomped; jump over it' },
  sspiky: { kind: 'enemy', behaviour: 'sleeps until near; cannot be stomped' },
  stalactite: { kind: 'hazard', behaviour: 'falls when you pass under it' },
  kugelblitz: { kind: 'enemy', behaviour: 'electric; avoid' },
  poisonivy: { kind: 'enemy', behaviour: 'walks; stomp it' },
  zeekling: { kind: 'enemy', behaviour: 'dives at you from the air' },
  toad: { kind: 'enemy', behaviour: 'hops; stomp it' },
  mrtree: { kind: 'enemy', behaviour: 'stomp twice' },
  stumpy: { kind: 'enemy', behaviour: 'walks; stomp it' },
  owl: { kind: 'enemy', behaviour: 'flies carrying objects' },
  igel: { kind: 'enemy', behaviour: 'spiky hedgehog; avoid from above' },
  fish: { kind: 'enemy', behaviour: 'jumps out of water' },
  iceflame: { kind: 'hazard', behaviour: 'flame circling; avoid' },
  flame: { kind: 'hazard', behaviour: 'flame circling; avoid' },
  ghostflame: { kind: 'hazard', behaviour: 'flame circling; avoid' },
  crystallo: { kind: 'enemy', behaviour: 'walks; stomp it' },
  haywire: { kind: 'enemy', behaviour: 'explodes; avoid' },
  skydive: { kind: 'enemy', behaviour: 'falls and explodes' },
  yeti: { kind: 'enemy', behaviour: 'boss' },
};

/** Badguys that cannot be stomped: touching them from any side hurts Tux (jump over or avoid them). */
export const UNSTOMPABLE = new Set(['spiky', 'sspiky', 'igel', 'kugelblitz', 'stalactite', 'iceflame', 'flame', 'ghostflame', 'yeti', 'fish']);

/** Level objects that are solid one-tile blocks (placed as objects, not tiles). */
const SOLID_OBJECTS = new Set(['unstable_tile', 'weak_block', 'bonusblock', 'infoblock', 'smartblock', 'brick']);

/** Object names of tiles converted to objects by the game (from the tileset's object-name). */
const TILE_OBJECTS: Record<string, { kind: EntityKind; type: string; solid?: boolean }> = {
  coin: { kind: 'collectible', type: 'coin' },
  bonusblock: { kind: 'block', type: 'bonus_block', solid: true },
  brick: { kind: 'block', type: 'brick', solid: true },
  'heavy-brick': { kind: 'block', type: 'brick', solid: true },
  weak_block: { kind: 'block', type: 'weak_block', solid: true },
  invisible_block: { kind: 'block', type: 'invisible_block', solid: true },
  powerup: { kind: 'powerup', type: 'powerup' },
};

const ITEM_OBJECTS: Record<string, { kind: EntityKind; type: string }> = {
  coin: { kind: 'collectible', type: 'coin' },
  'heavy-coin': { kind: 'collectible', type: 'coin' },
  powerup: { kind: 'powerup', type: 'powerup' },
  bonusblock: { kind: 'block', type: 'bonus_block' },
  infoblock: { kind: 'interactive', type: 'info_block' },
  firefly: { kind: 'checkpoint', type: 'checkpoint' },
  checkpoint: { kind: 'checkpoint', type: 'checkpoint' },
  spring: { kind: 'interactive', type: 'trampoline' },
  trampoline: { kind: 'interactive', type: 'trampoline' },
};

export interface StaticEntity extends GameEntity {
  /** World position in pixels (entities' `position` is in tiles). */
  px: { x: number; y: number };
}

export interface LevelModel {
  name: string;
  file: string;
  widthTiles: number;
  heightTiles: number;
  spawn: { x: number; y: number };
  goalX?: number;
  /** Per-tile collision attribute bits, row-major [y * width + x]. */
  attrs: Uint16Array;
  /** Static objects (enemies at spawn, items, hazards, gaps, goal) in tile coordinates. */
  entities: StaticEntity[];
  badguyNames: string[];
  /** Tile ids of the solid (interactive) tilemaps merged, row-major. */
  solidTileIds: Uint32Array;
  /** Static tilemap layers that scroll with the camera (no parallax, no path), sorted by z (bottom first). */
  layers: Array<{ z: number; width: number; height: number; ids: Uint32Array }>;
  /** Static decoration images (billboards, signs) drawn at fixed world positions: image path relative to the data dir. */
  decals: Array<{ x: number; y: number; z: number; image: string }>;
  /** Moving (or switch-started) platforms: a one-way surface following a path. */
  platforms: LevelPlatform[];
}

export interface LevelPlatform {
  id: string;
  /** Path nodes (top-left of the platform, world pixels) and seconds to travel to the next node. */
  nodes: Array<{ x: number; y: number; time: number }>;
  mode: 'circular' | 'pingpong' | 'oneshot';
  /** false: waits at its first node until a switch or script starts it. */
  running: boolean;
  w: number;
  h: number;
}

function pathNodes(p: SList | undefined): { nodes: LevelPlatform['nodes']; mode: LevelPlatform['mode'] } | undefined {
  if (!p) return undefined;
  const inner = child(p, 'path') ?? p;
  const nodes = children(inner, 'node').map((n) => ({ x: numProp(n, 'x'), y: numProp(n, 'y'), time: numProp(n, 'time', 1) }));
  if (!nodes.length) return undefined;
  const m = String(prop(inner, 'mode') ?? 'circular');
  return { nodes, mode: m === 'pingpong' ? 'pingpong' : m === 'oneshot' ? 'oneshot' : 'circular' };
}

/** Platform size from its sprite name (SuperTux platform sprites). */
function platformSize(sprite: string): { w: number; h: number } {
  if (/vertical/.test(sprite)) return { w: 32, h: 96 };
  if (/five|5/.test(sprite)) return { w: 160, h: 32 };
  if (/small|two|2/.test(sprite)) return { w: 64, h: 32 };
  return { w: 96, h: 32 };
}

/** Decode SuperTux run-length encoded tiles: a negative number -k followed by v means v repeated k times. */
export function decodeTiles(raw: number[], expected: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (v < 0 && i + 1 < raw.length) {
      for (let k = 0; k < -v; k++) out.push(raw[i + 1]);
      i++;
    } else out.push(v);
  }
  while (out.length < expected) out.push(0);
  return out.slice(0, expected);
}

export function mainSector(root: SList): SList | undefined {
  const sectors = children(root, 'sector');
  return sectors.find((s) => prop(s, 'name') === 'main') ?? sectors[0];
}

export function parseLevel(src: string, tileset: Tileset, file = ''): LevelModel {
  const root = parseSExpr(src).find((e) => e.t === 'list' && head(e) === 'supertux-level') as SList | undefined;
  if (!root) throw new Error(`${file}: not a SuperTux level`);
  const sector = mainSector(root);
  if (!sector) throw new Error(`${file}: level has no sector`);
  const name = String(prop(root, 'name') ?? file);

  // Collision grid from the solid, non-moving tilemaps.
  const maps = children(sector, 'tilemap').filter((m) => prop(m, 'solid') === true && !child(m, 'path') && !prop(m, 'path-ref'));
  const widthTiles = Math.max(0, ...maps.map((m) => numProp(m, 'width')));
  const heightTiles = Math.max(0, ...maps.map((m) => numProp(m, 'height')));
  const attrs = new Uint16Array(widthTiles * heightTiles);
  const solidTileIds = new Uint32Array(widthTiles * heightTiles);
  for (const m of maps) {
    const w = numProp(m, 'width');
    const h = numProp(m, 'height');
    const tiles = decodeTiles(numbersOf(child(m, 'tiles')), w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const id = tiles[y * w + x];
      attrs[y * widthTiles + x] |= tileset.attributes(id);
      if (id > 0) solidTileIds[y * widthTiles + x] = id;
    }
  }

  // Tiles that become objects at load time (SuperTux converts e.g. coin and bonus-block tiles into objects).
  const tileObjects: StaticEntity[] = [];
  for (const m of children(sector, 'tilemap').filter((m) => !child(m, 'path') && !prop(m, 'path-ref'))) {
    const w = numProp(m, 'width');
    const h = numProp(m, 'height');
    const tiles = decodeTiles(numbersOf(child(m, 'tiles')), w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const kind = TILE_OBJECTS[tileset.objects.get(tiles[y * w + x]) ?? ''];
      if (!kind) continue;
      tileObjects.push({ id: `${kind.type}_${x}_${y}`, kind: kind.kind, type: kind.type, position: { x, y }, px: { x: x * TILE, y: y * TILE } });
      if (kind.solid && x < widthTiles && y < heightTiles) attrs[y * widthTiles + x] |= TileFlag.SOLID;
    }
  }

  const layers = children(sector, 'tilemap')
    .filter((m) => !child(m, 'path') && !prop(m, 'path-ref') && numProp(m, 'speed', 1) === 1 && numProp(m, 'speed-y', numProp(m, 'speed', 1)) === 1)
    .map((m) => {
      const w = numProp(m, 'width');
      const h = numProp(m, 'height');
      return { z: numProp(m, 'z-pos', 0), width: w, height: h, ids: Uint32Array.from(decodeTiles(numbersOf(child(m, 'tiles')), w * h)) };
    })
    .sort((a, b) => a.z - b.z);

  const entities: StaticEntity[] = [...tileObjects];
  const badguyNames: string[] = [];
  const decals: LevelModel['decals'] = [];
  let spawn = { x: 2 * TILE, y: (heightTiles - 4) * TILE };
  let goalX: number | undefined;
  let spawnFound: '' | 'first' | 'main' = '';
  let seq = 0;
  let bg = 0;
  for (const o of sector.items) {
    if (o.t !== 'list') continue;
    const h = head(o);
    if (!h) continue;
    const x = numProp(o, 'x', NaN);
    const y = numProp(o, 'y', NaN);
    // The level starts at the spawnpoint named 'main' (others are respawn targets for doors); without one, the first.
    if (h === 'spawnpoint' && (prop(o, 'name') === 'main' || !spawnFound)) { spawn = { x: numProp(o, 'x'), y: numProp(o, 'y') }; spawnFound = prop(o, 'name') === 'main' ? 'main' : spawnFound || 'first'; }
    if (Number.isNaN(x) || Number.isNaN(y)) continue;
    const at = { x: x / TILE, y: y / TILE };
    if (h === 'decal') {
      // A decal without a sprite shows the game's default decal image (verified against screenshots of SuperTux 0.7).
      const sprite = prop(o, 'sprite') ?? DEFAULT_DECAL_IMAGE;
      if (typeof sprite === 'string' && /\.png$/i.test(sprite)) decals.push({ x, y, z: numProp(o, 'z-pos', 50), image: sprite.replace(/^\/+/, '') });
    }
    if (BADGUYS[h]) {
      const id = `gaa_${h}_${bg++}`;
      badguyNames.push(id);
      entities.push({ id, kind: BADGUYS[h].kind, type: h, position: at, px: { x, y }, behaviour: BADGUYS[h].behaviour });
    } else if (ITEM_OBJECTS[h]) {
      entities.push({ id: `${h}_${seq++}`, kind: ITEM_OBJECTS[h].kind, type: ITEM_OBJECTS[h].type, position: at, px: { x, y } });
    } else if (h === 'sequencetrigger' && /end|stop/.test(String(prop(o, 'sequence') ?? ''))) {
      goalX = goalX === undefined ? x : Math.min(goalX, x);
      entities.push({ id: `goal_${seq++}`, kind: 'goal', type: 'goal', position: at, px: { x, y } });
    }
  }

  // Block objects Tux stands on or bumps into (crumbling floors, breakable and bonus blocks): solid in the collision grid.
  for (const o of sector.items) {
    if (o.t !== 'list' || !SOLID_OBJECTS.has(head(o) ?? '')) continue;
    const tx = Math.floor(numProp(o, 'x', NaN) / TILE), ty = Math.floor(numProp(o, 'y', NaN) / TILE);
    if (Number.isFinite(tx) && Number.isFinite(ty) && tx >= 0 && ty >= 0 && tx < widthTiles && ty < heightTiles) attrs[ty * widthTiles + tx] |= TileFlag.SOLID;
  }

  // Tile-derived entities: coins, hazards (spikes/fire), bonus blocks, goal tiles.
  const ids = new Set(entities.map((e) => e.id));
  for (let ty = 0; ty < heightTiles; ty++) {
    for (let tx = 0; tx < widthTiles; tx++) {
      const a = attrs[ty * widthTiles + tx];
      if (!a) continue;
      const add = (kind: EntityKind, type: string) =>
        !ids.has(`${type}_${tx}_${ty}`) && entities.push({ id: `${type}_${tx}_${ty}`, kind, type, position: { x: tx, y: ty }, px: { x: tx * TILE, y: ty * TILE } });
      if (a & TileFlag.COIN) add('collectible', 'coin');
      if (a & (TileFlag.HURTS | TileFlag.FIRE)) add('hazard', 'spikes');
      if (a & TileFlag.FULLBOX) add('block', 'bonus_block');
      if (a & TileFlag.GOAL) {
        add('goal', 'goal');
        goalX = goalX === undefined ? tx * TILE : Math.min(goalX, tx * TILE);
      }
    }
  }

  // Gaps: runs of columns with no ground the player can stand on, between the spawn and the end.
  const standable = (tx: number) => {
    for (let ty = 0; ty < heightTiles; ty++) {
      const a = attrs[ty * widthTiles + tx];
      if (a & (TileFlag.SOLID | TileFlag.UNISOLID) && !(a & TileFlag.HURTS)) return true;
    }
    return false;
  };
  let runStart = -1;
  for (let tx = 0; tx <= widthTiles; tx++) {
    const open = tx < widthTiles && !standable(tx);
    if (open && runStart < 0) runStart = tx;
    if (!open && runStart >= 0) {
      if (runStart > 0 && tx < widthTiles) {
        entities.push({
          id: `gap_${runStart}`, kind: 'gap', type: 'pit', position: { x: runStart, y: heightTiles - 1 }, size: { w: tx - runStart, h: 1 },
          px: { x: runStart * TILE, y: (heightTiles - 1) * TILE },
        });
      }
      runStart = -1;
    }
  }

  // Moving platforms (path given inline or by reference to a named path object).
  const namedPaths = new Map<string, SList>();
  for (const o of sector.items) if (o.t === 'list' && head(o) === 'path' && typeof prop(o, 'name') === 'string') namedPaths.set(String(prop(o, 'name')), o);
  const platforms: LevelPlatform[] = [];
  for (const o of children(sector, 'platform')) {
    const ref = prop(o, 'path-ref');
    const path = pathNodes(typeof ref === 'string' ? namedPaths.get(ref) : child(o, 'path'));
    if (!path) continue;
    platforms.push({ id: `platform_${platforms.length}`, ...path, running: prop(o, 'running') !== false, ...platformSize(String(prop(o, 'sprite') ?? '')) });
  }

  return { name, file, widthTiles, heightTiles, spawn, goalX, attrs, entities, badguyNames, solidTileIds, layers, decals, platforms };
}

export function loadLevel(path: string, tileset: Tileset): LevelModel {
  return parseLevel(readFileSync(path, 'utf8'), tileset, path);
}

/**
 * Terrain obstacles near the player, from the level's collision grid: the nearest solid column ahead (and behind)
 * that blocks the player's body, reported as an 'obstacle' entity with the wall's height above the player's feet.
 * Positions are world pixels; the player box is its collision box (top-left, width, height).
 */
export function terrainObstacles(level: LevelModel, p: { x: number; y: number; w: number; h: number }, rangeTiles = 6): GameEntity[] {
  const out: GameEntity[] = [];
  const top = Math.floor(p.y / TILE), feet = Math.floor((p.y + p.h - 1) / TILE);
  const solidAt = (tx: number, ty: number) => tx >= 0 && ty >= 0 && tx < level.widthTiles && ty < level.heightTiles && (level.attrs[ty * level.widthTiles + tx] & TileFlag.SOLID) !== 0;
  for (const dir of [1, -1] as const) {
    const start = dir === 1 ? Math.floor((p.x + p.w) / TILE) : Math.floor((p.x - 1) / TILE);
    for (let i = 0; i < rangeTiles; i++) {
      const tx = start + i * dir;
      if (tx < 0 || tx >= level.widthTiles) break;
      let row = -1;
      for (let ty = top; ty <= feet; ty++) if (solidAt(tx, ty)) { row = ty; break; }
      if (row < 0) continue;
      let ty = feet;
      while (ty > 0 && solidAt(tx, ty - 1)) ty--;
      const height = feet + 1 - ty;
      out.push({ id: `wall_${tx}_${ty}`, kind: 'obstacle', type: 'wall', position: { x: tx, y: row }, size: { w: 1, h: height } });
      break;
    }
  }
  return out;
}

/** Columns ahead of the player probed by terrainProfile (tiles from the player's front edge). */
export const TERRAIN_COLUMNS = [1, 2, 3, 5];

/**
 * Ground profile ahead (towards the goal) from the level's collision grid: for each probed column, the height of the
 * standable surface nearest to the player's feet, relative to the feet in tiles (positive = higher, e.g. a step or a
 * platform to jump onto), or null when there is no ground within reach below (a pit).
 */
export function terrainProfile(level: LevelModel, p: { x: number; y: number; w: number; h: number }, columns = TERRAIN_COLUMNS): Array<number | null> {
  const feetRow = Math.floor((p.y + p.h + 1) / TILE);
  const at = (tx: number, ty: number) => (tx < 0 || ty < 0 || tx >= level.widthTiles || ty >= level.heightTiles ? 0 : level.attrs[ty * level.widthTiles + tx]);
  const standable = (tx: number, ty: number) => {
    const a = at(tx, ty);
    return (a & (TileFlag.SOLID | TileFlag.UNISOLID)) !== 0 && !(a & (TileFlag.HURTS | TileFlag.FIRE)) && !(at(tx, ty - 1) & TileFlag.SOLID);
  };
  const front = Math.floor((p.x + p.w) / TILE);
  return columns.map((c) => {
    const tx = front + c - 1;
    let best: number | null = null;
    for (let ty = feetRow - 6; ty <= Math.min(level.heightTiles - 1, feetRow + 8); ty++) {
      if (!standable(tx, ty)) continue;
      const rel = feetRow - ty;
      if (best === null || Math.abs(rel) < Math.abs(best)) best = rel;
    }
    return best;
  });
}

/** Attribute bits at a world pixel position. */
export function attrAt(level: LevelModel, px: number, py: number): number {
  const tx = Math.floor(px / TILE);
  const ty = Math.floor(py / TILE);
  if (tx < 0 || ty < 0 || tx >= level.widthTiles || ty >= level.heightTiles) return 0;
  return level.attrs[ty * level.widthTiles + tx];
}
