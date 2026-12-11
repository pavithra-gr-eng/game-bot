import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decodePng, type RgbaImage } from '../../perception/png';
import { makeTemplate, type Template } from '../../perception/template';
import { child, children, numbersOf, parseSExpr, prop, type SList } from './sexpr';

/** One sprite action: frame images (relative to data/images), hitbox offset, mirrored or not. */
export interface SpriteAction {
  name: string;
  frames: string[];
  hitbox: { x: number; y: number; w: number; h: number };
  mirror: boolean;
}

/** Sprite files of SuperTux badguys (relative to data/images), as used by the game's badguy classes. */
export const BADGUY_SPRITES: Record<string, string> = {
  snowball: 'creatures/snowball/snowball.sprite',
  smartball: 'creatures/snowball/smart-snowball.sprite',
  captainsnowball: 'creatures/snowball/captain-snowball.sprite',
  bouncingsnowball: 'creatures/bouncing_snowball/bouncing_snowball.sprite',
  flyingsnowball: 'creatures/flying_snowball/flying_snowball.sprite',
  mriceblock: 'creatures/iceblock/iceblock.sprite',
  mrbomb: 'creatures/mr_bomb/mr_bomb.sprite',
  goldbomb: 'creatures/gold_bomb/gold_bomb.sprite',
  jumpy: 'creatures/jumpy/snowjumpy.sprite',
  spiky: 'creatures/spiky/spiky.sprite',
  sspiky: 'creatures/spiky/sleepingspiky.sprite',
  kugelblitz: 'creatures/kugelblitz/kugelblitz.sprite',
  haywire: 'creatures/haywire/haywire.sprite',
  crystallo: 'creatures/crystallo/crystallo.sprite',
  igel: 'creatures/igel/igel.sprite',
  owl: 'creatures/owl/owl.sprite',
  mrtree: 'creatures/mr_tree/mr_tree.sprite',
  stumpy: 'creatures/mr_tree/stumpy.sprite',
  skydive: 'creatures/skydive/skydive.sprite',
  flame: 'creatures/flame/flame.sprite',
  iceflame: 'creatures/flame/iceflame.sprite',
  ghostflame: 'creatures/flame/ghostflame.sprite',
};

export const TUX_SPRITE = 'creatures/tux/tux.sprite';
export const COIN_SPRITE = 'objects/coin/coin.sprite';

/** Parse a .sprite file; frame paths are made relative to data/images. */
export function parseSprite(imagesDir: string, rel: string): SpriteAction[] {
  const src = readFileSync(join(imagesDir, rel), 'utf8');
  const root = parseSExpr(src).find((e) => e.t === 'list') as SList | undefined;
  if (!root) return [];
  const base = dirname(rel);
  const raw = children(root, 'action').map((a) => {
    const name = String(prop(a, 'name') ?? 'default');
    const imgs = child(a, 'images');
    const frames = imgs ? imgs.items.slice(1).filter((x) => x.t === 'str').map((x) => join(base, (x as { v: string }).v).replace(/\\/g, '/')) : [];
    const hb = numbersOf(child(a, 'hitbox'));
    const mirrorOf = prop(a, 'mirror-action');
    return { name, frames, hitbox: { x: hb[0] ?? 0, y: hb[1] ?? 0, w: hb[2] ?? 32, h: hb[3] ?? 32 }, mirrorOf: typeof mirrorOf === 'string' ? mirrorOf : undefined };
  });
  return raw.map((a) => {
    if (a.frames.length || !a.mirrorOf) return { name: a.name, frames: a.frames, hitbox: a.hitbox, mirror: false };
    const src2 = raw.find((x) => x.name === a.mirrorOf);
    return { name: a.name, frames: src2?.frames ?? [], hitbox: a.hitbox, mirror: true };
  }).filter((a) => a.frames.length > 0);
}

/** Decoded images and scaled templates, cached. */
export class SpriteLibrary {
  private images = new Map<string, RgbaImage | null>();
  private sprites = new Map<string, SpriteAction[]>();
  private templates = new Map<string, Template[]>();

  constructor(readonly imagesDir: string) {}

  image(rel: string): RgbaImage | null {
    if (!this.images.has(rel)) {
      const p = join(this.imagesDir, rel);
      let img: RgbaImage | null = null;
      try { if (existsSync(p)) img = decodePng(readFileSync(p)); } catch { img = null; }
      this.images.set(rel, img);
    }
    return this.images.get(rel)!;
  }

  sprite(rel: string): SpriteAction[] {
    if (!this.sprites.has(rel)) {
      let s: SpriteAction[] = [];
      try { s = parseSprite(this.imagesDir, rel); } catch { s = []; }
      this.sprites.set(rel, s);
    }
    return this.sprites.get(rel)!;
  }

  /**
   * Templates for the given actions of a sprite at a scale (evenly spaced frames, first and last included).
   * Each template id is "<action>#<frame>" and carries its hitbox via `hitboxOf`.
   */
  templatesFor(spriteRel: string, actions: (a: SpriteAction) => boolean, scale: number, opts: { maxFrames?: number; stride?: number; /** Distinguishes predicates whose source text is the same but whose captured values differ. */ key?: string } = {}): Array<Template & { action: SpriteAction }> {
    const key = `${spriteRel}|${scale}|${opts.maxFrames ?? 2}|${opts.stride ?? 2}|${opts.key ?? ''}|${actions.toString()}`;
    if (!this.templates.has(key)) {
      const out: Array<Template & { action: SpriteAction }> = [];
      for (const a of this.sprite(spriteRel).filter(actions)) {
        const uniq = [...new Set(a.frames)];
        // Evenly spaced frames, always including the last one (non-looping animations rest on their last frame).
        const max = Math.max(1, opts.maxFrames ?? 2);
        const pick = uniq.length <= max ? uniq : [...new Set(Array.from({ length: max }, (_, i) => uniq[Math.round((i * (uniq.length - 1)) / (max - 1 || 1))]))];
        pick.forEach((f, i) => {
          const img = this.image(f);
          if (img) out.push({ ...makeTemplate(`${a.name}#${i}`, img, scale, opts.stride ?? 2, { mirror: a.mirror }), action: a });
        });
      }
      this.templates.set(key, out);
    }
    return this.templates.get(key) as Array<Template & { action: SpriteAction }>;
  }
}
