import { readFileSync } from 'node:fs';
import { child, children, head, numbersOf, parseSExpr, prop, type SList } from './sexpr';

/** Tile attribute flags (SuperTux src/supertux/tile.hpp). */
export const TileFlag = {
  SOLID: 0x0001,
  UNISOLID: 0x0002,
  BRICK: 0x0004,
  GOAL: 0x0008,
  SLOPE: 0x0010,
  FULLBOX: 0x0020,
  COIN: 0x0040,
  ICE: 0x0100,
  WATER: 0x0200,
  HURTS: 0x0400,
  FIRE: 0x0800,
} as const;

/** Tile id → attribute bits, read from the game's own tileset file (never hardcoded). */
/** Where a tile's (first) image lives: file relative to data/images and the 32×32 cell offset in it. */
export interface TileImageRef {
  file: string;
  x: number;
  y: number;
}

export class Tileset {
  /** objects: tiles that the game turns into objects when a level loads (coins, bonus blocks, bricks...), by object name. */
  constructor(private readonly attrs: Map<number, number>, readonly images: Map<number, TileImageRef> = new Map(), readonly objects: Map<number, string> = new Map()) {}

  static load(path: string): Tileset {
    return Tileset.parse(readFileSync(path, 'utf8'));
  }

  static parse(src: string): Tileset {
    const root = parseSExpr(src).find((e) => e.t === 'list') as SList | undefined;
    const attrs = new Map<number, number>();
    const images = new Map<number, TileImageRef>();
    const objects = new Map<number, string>();
    if (!root) return new Tileset(attrs, images, objects);
    // Block definitions: (tiles (ids ...) (attributes ...)), possibly nested in tilegroups' siblings.
    for (const block of children(root, 'tiles')) {
      const ids = numbersOf(child(block, 'ids'));
      const at = numbersOf(child(block, 'attributes'));
      const width = numbersOf(child(block, 'width'))[0];
      const img = child(block, 'images');
      const file = img?.items.slice(1).find((x) => x.t === 'str') as { v: string } | undefined;
      ids.forEach((id, i) => {
        if (id > 0) attrs.set(id, at[i] ?? 0);
        if (id > 0 && file && width) images.set(id, { file: file.v, x: (i % width) * 32, y: Math.floor(i / width) * 32 });
      });
    }
    // Single tiles: (tile (id N) (solid #t) (hurts #t) ...)
    const flagProps: Array<[string, number]> = [
      ['solid', TileFlag.SOLID], ['unisolid', TileFlag.UNISOLID], ['brick', TileFlag.BRICK], ['goal', TileFlag.GOAL],
      ['slope-type', TileFlag.SLOPE], ['fullbox', TileFlag.FULLBOX], ['coin', TileFlag.COIN], ['ice', TileFlag.ICE],
      ['water', TileFlag.WATER], ['hurts', TileFlag.HURTS], ['fire', TileFlag.FIRE],
    ];
    for (const t of children(root, 'tile')) {
      const id = prop(t, 'id');
      if (typeof id !== 'number') continue;
      let a = 0;
      for (const [name, bit] of flagProps) {
        const v = prop(t, name);
        if (v === true || (typeof v === 'number' && name === 'slope-type')) a |= bit;
      }
      attrs.set(id, a);
      const objectName = prop(t, 'object-name');
      if (typeof objectName === 'string') objects.set(id, objectName);
      const img = child(t, 'images');
      const first = img?.items[1];
      if (first?.t === 'str') images.set(id, { file: first.v, x: 0, y: 0 });
      else if (first?.t === 'list' && head(first) === 'region') {
        const f = first.items[1];
        const nums = numbersOf(first);
        if (f?.t === 'str') images.set(id, { file: f.v, x: nums[0] ?? 0, y: nums[1] ?? 0 });
      }
    }
    return new Tileset(attrs, images, objects);
  }

  get size(): number {
    return this.attrs.size;
  }
  attributes(id: number): number {
    return this.attrs.get(id) ?? 0;
  }
  has(id: number, flag: number): boolean {
    return (this.attributes(id) & flag) !== 0;
  }
}
