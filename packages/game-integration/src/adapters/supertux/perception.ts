import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTemplate, matchScore, type Template, searchTemplate, nccScore, searchTemplateNccTopK, searchTemplateTopK, type Screen } from '../../perception/template';
import { decodePng, type RgbaImage } from '../../perception/png';
import { BADGUYS, TILE, type LevelModel } from './level';
import type { SuperTuxData } from './manifest';
import { BADGUY_SPRITES, COIN_SPRITE, SpriteLibrary, TUX_SPRITE } from './sprites';

/**
 * Screenshot perception for SuperTux (used for the player's LIVE game, where no script can be injected).
 *
 * 1. Camera registration: the level's own solid-tile pixels (from the game's tile images) are sampled and
 *    matched against the screenshot over candidate camera positions and render scales.
 * 2. Tux: masked template matching with the game's Tux sprite frames; world position = camera + screen / scale.
 * 3. Enemies: each badguy of the level near the view is searched around its last known (or spawn) position
 *    with its own sprite frames.
 * 4. Coins: static coins in view are checked at their expected screen position (collected = no longer seen).
 * Static obstacles, gaps, hazards and the goal come from the parsed level.
 */
export interface CameraState {
  x: number;
  y: number;
  scale: number;
  /** Fraction of level samples in view that matched the screenshot. */
  inliers: number;
}

export interface PerceivedScene {
  recognised: boolean;
  camera?: CameraState;
  tux?: { x: number; y: number; action: string; big: boolean; score: number; /** Not matched in this frame: last seen position. */ coasted?: boolean };
  enemies: Array<{ id: string; type: string; x: number; y: number; score: number }>;
  coinsSeen: string[];
  coinsMissing: string[];
  timings: { registerMs: number; tuxMs: number; enemiesMs: number; coinsMs: number };
}

const SCALES = [1, 1.25, 1.5, 2];
/**
 * Render scales to try for a screenshot. SuperTux stretches its view to fill resizable/maximized windows by a
 * non-integer factor that depends on the window size (e.g. 1920x1009 -> 1009/720 = 1.4014), so candidates are
 * derived from the screenshot size first (common virtual heights/widths), then the fixed list.
 */
export function candidateScales(width: number, height: number): number[] {
  const derived = [height / 720, width / 1280, height / 800, width / 1366, height / 768, width / 1920, height / 1080, width / 1024, height / 600];
  const out: number[] = [];
  for (const s of [...derived, ...SCALES]) {
    if (!(s >= 1 && s <= 3)) continue;
    if (out.some((o) => Math.abs(o - s) < 0.01)) continue;
    out.push(Number(s.toFixed(4)));
  }
  return out;
}
const MIN_INLIERS = 0.6;
/**
 * Tux is matched by luminance correlation (tint-invariant; SuperTux 0.7 draws Tux tinted). Scores are
 * (1 - NCC) x 100: on real frames the true Tux scores ~3 (NCC 0.97) and the best non-Tux patch ~32 (NCC 0.68).
 */
const TUX_MAX_SCORE = 14;
/** How long Tux keeps his last position when a frame does not match him (idle poses, brief occlusion). */
const TUX_COAST_MS = 3000;
/** Minimum time between full-screen Tux re-searches while tracking (slow on large/maximized windows). */
const TUX_RESCAN_MS = 2000;
/**
 * Coarse camera-search settings. A sample matches if a pixel within ±tol matches; tol must stay below the grid
 * step's half-width plus one or the true (1-2 px wide) peak is lost, and on flat repeating terrain a large tol
 * saturates every position (~0.98), so the local search uses a finer grid, a smaller tol and more samples.
 */
const COARSE_WIDE = { step: 6, tol: 3, samples: 70, keep: 24 };
const COARSE_LOCAL = { step: 4, tol: 2, samples: 150, keep: 48 };
/** Upper bound for a decal to count as visible (unoccluded) under a sprite match. */
const DECAL_MATCH_SCORE = 24;
const ENEMY_MAX_SCORE = 40;
const COIN_MAX_SCORE = 45;

interface TrackState {
  camera?: CameraState;
  tux?: { x: number; y: number; action?: string; big?: boolean; score?: number; seenAt?: number; dx?: number; dy?: number; missed?: number };
  /** Last full-screen Tux re-search (it is slow on large windows, so it is rate-limited while tracking). */
  tuxRescanAt?: number;
  enemies: Map<string, { x: number; y: number }>;
  /** Tux-like matches that stay fixed in the world while the camera moves (pictures of Tux on signs). */
  decoys: Array<{ x: number; y: number }>;
  staticSeen: Map<string, { camX: number; count: number }>;
}

interface SampleSet {
  /** [wx, wy, r, g, b] sorted by wx. */
  s: Int32Array;
  n: number;
}

interface LevelSamples extends SampleSet {
  /** Subset from distinctive tiles (whose neighbours differ) for the coarse search: uniform areas alias. */
  coarse: SampleSet;
  widthPx: number;
  heightPx: number;
}

export class SuperTuxPerception {
  readonly sprites: SpriteLibrary;
  private samples = new Map<string, LevelSamples>();
  /** Per-level tracking state (camera / Tux / enemies from previous frames). */
  private track = new Map<string, TrackState>();
  /** Per-level static Tux pictures found so far (kept across tracking resets). */
  private decoysByLevel = new Map<string, Array<{ x: number; y: number }>>();
  private decalImages = new Map<string, RgbaImage | null>();

  constructor(private readonly data: SuperTuxData) {
    this.sprites = new SpriteLibrary(join(data.dataDir, 'images'));
  }

  /** Is the world point covered by a (non-transparent pixel of a) decal drawn above the given layer? */
  private decalCovers(model: LevelModel, wx: number, wy: number, layerZ: number): boolean {
    for (const d of model.decals) {
      if (d.z <= layerZ || wx < d.x || wy < d.y) continue;
      const img = this.decalImage(d.image);
      if (!img || wx >= d.x + img.width || wy >= d.y + img.height) continue;
      if (img.data[((wy - d.y) * img.width + (wx - d.x)) * 4 + 3] > 0) return true;
    }
    return false;
  }

  private decalImage(path: string): RgbaImage | null {
    let img = this.decalImages.get(path);
    if (img === undefined) {
      try { img = decodePng(readFileSync(join(this.data.dataDir, path))); } catch { img = null; }
      this.decalImages.set(path, img);
    }
    return img;
  }

  resetTracking(levelId?: string): void {
    if (levelId) this.track.delete(levelId);
    else this.track.clear();
  }

  private levelSamples(levelId: string, model: LevelModel): LevelSamples {
    let ls = this.samples.get(levelId);
    if (ls) return ls;
    const out: number[] = [];
    const distinct: boolean[] = [];
    const offsets = [[5, 5], [26, 5], [16, 16], [5, 26], [26, 26], [16, 3], [10, 20], [22, 12]];
    const top = [...model.layers].reverse();
    const topId = (tx: number, ty: number) => {
      if (tx < 0 || ty < 0 || tx >= model.widthTiles || ty >= model.heightTiles) return -1;
      for (const layer of top) {
        const id = tx < layer.width && ty < layer.height ? layer.ids[ty * layer.width + tx] : 0;
        if (id) return id;
      }
      return 0;
    };
    for (let ty = 0; ty < model.heightTiles; ty++) {
      for (let tx = 0; tx < model.widthTiles; tx++) {
        for (const [ox, oy] of offsets) {
          // Visible pixel = top-most layer with an opaque pixel here; blended pixels are skipped.
          for (const layer of top) {
            if (tx >= layer.width || ty >= layer.height) continue;
            const id = layer.ids[ty * layer.width + tx];
            if (!id || this.data.tileset.objects.has(id)) continue; // object tiles are animated / removable sprites in the game
            const ref = this.data.tileset.images.get(id);
            const img = ref ? this.sprites.image(ref.file) : null;
            if (!ref || !img) break;
            const px = ref.x + ox, py = ref.y + oy;
            if (px >= img.width || py >= img.height) break;
            const o = (py * img.width + px) * 4;
            const alpha = img.data[o + 3];
            if (alpha === 0) continue;
            if (alpha >= 250) {
              if (this.decalCovers(model, tx * TILE + ox, ty * TILE + oy, layer.z)) break; // hidden behind a billboard/sign
              out.push(tx * TILE + ox, ty * TILE + oy, img.data[o], img.data[o + 1], img.data[o + 2]);
              const me = topId(tx, ty);
              distinct.push(topId(tx - 1, ty) !== me || topId(tx + 1, ty) !== me || topId(tx, ty - 1) !== me || topId(tx, ty + 1) !== me);
            }
            break;
          }
        }
      }
    }
    // Sort by world x for fast view windowing.
    const build = (keep: (i: number) => boolean): SampleSet => {
      const idx = [...Array(out.length / 5).keys()].filter(keep).sort((a, b) => out[a * 5] - out[b * 5]);
      const arr = new Int32Array(idx.length * 5);
      idx.forEach((k, i) => arr.set(out.slice(k * 5, k * 5 + 5), i * 5));
      return { s: arr, n: idx.length };
    };
    const all = build(() => true);
    ls = { ...all, coarse: build((i) => distinct[i]), widthPx: model.widthTiles * TILE, heightPx: model.heightTiles * TILE };
    this.samples.set(levelId, ls);
    return ls;
  }

  /** Fraction of in-view level samples whose colour matches the screenshot for a camera hypothesis. */
  private cameraScore(scr: Screen, ls: SampleSet, cx: number, cy: number, scale: number, maxSamples: number, tol = 0): { inliers: number; n: number } {
    const viewW = scr.width / scale, viewH = scr.height / scale;
    let lo = 0, hi = ls.n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ls.s[m * 5] < cx) lo = m + 1; else hi = m; }
    let end = lo;
    while (end < ls.n && ls.s[end * 5] < cx + viewW) end++;
    const total = end - lo;
    if (total < 20) return { inliers: 0, n: 0 };
    const step = Math.max(1, Math.floor(total / maxSamples));
    let n = 0, good = 0;
    for (let i = lo; i < end; i += step) {
      const wy = ls.s[i * 5 + 1];
      if (wy < cy || wy >= cy + viewH) continue;
      // Centre of the world pixel mapped to the screen: same as before at 1:1 (integer cameras) and correct when
      // SuperTux stretches the view by a non-integer factor (floor() then lands on a neighbouring, blended pixel).
      const sx = Math.round((ls.s[i * 5] + 0.5 - cx) * scale - 0.5), sy = Math.round((wy + 0.5 - cy) * scale - 0.5);
      if (sx < 0 || sy < 0 || sx >= scr.width || sy >= scr.height) continue;
      n++;
      // Coarse search: a sample matches if any pixel within ±tol does (widens the very narrow true peak).
      let ok = false;
      for (let oy = -tol; oy <= tol && !ok; oy += tol || 1) {
        for (let ox = -tol; ox <= tol && !ok; ox += tol || 1) {
          const x = sx + ox, y = sy + oy;
          if (x < 0 || y < 0 || x >= scr.width || y >= scr.height) continue;
          const o = (y * scr.width + x) * 3;
          ok = Math.abs(scr.rgb[o] - ls.s[i * 5 + 2]) + Math.abs(scr.rgb[o + 1] - ls.s[i * 5 + 3]) + Math.abs(scr.rgb[o + 2] - ls.s[i * 5 + 4]) < 60;
        }
      }
      if (ok) good++;
    }
    return n >= 15 ? { inliers: good / n, n } : { inliers: 0, n };
  }

  /**
   * Find the camera (world position of the screen's top-left) and render scale. With a prior, a window around
   * it is searched first and accepted only when the match is about as good as the prior's (repeating terrain
   * can produce weaker, aliased matches); otherwise the whole level is searched at the known scale.
   */
  register(scr: Screen, levelId: string, prior?: CameraState): CameraState | undefined {
    if (prior) {
      const local = this.registerIn(scr, levelId, [prior.scale], { x: prior.x, y: prior.y, rx: 320, ry: 160 }, COARSE_LOCAL);
      if (local && local.inliers >= Math.max(0.8, prior.inliers - 0.1)) return local;
      // Large objects (signs, enemies) can occlude many tile samples and lower the true match; keep the
      // temporally consistent local match unless a global one is clearly better.
      let global = this.registerIn(scr, levelId, [prior.scale], { x: prior.x, y: prior.y, rx: 1500, ry: 400 });
      // A weak match near the prior is often aliasing on repeating terrain (e.g. a cold start at the spawn while the
      // player is far into the level): search the whole level too and keep the stronger match.
      if (!global || global.inliers < 0.8) {
        const full = this.registerIn(scr, levelId, [prior.scale]);
        if (full && (!global || full.inliers > global.inliers)) global = full;
      }
      if (local && (!global || global.inliers < local.inliers + 0.08)) return local;
      return global ?? local;
    }
    const known = this.scaleFor(scr);
    return this.registerIn(scr, levelId, known ? [known] : candidateScales(scr.width, scr.height)) ?? (known ? this.registerIn(scr, levelId, candidateScales(scr.width, scr.height).filter((s) => s !== known)) : undefined);
  }

  /**
   * Which level is on screen? Cheap check per level: a camera search around the level's spawn (where play starts
   * and restarts), plus a full search of `deepLevelId` when given (the level the player was last seen in).
   * Returns the best-matching level, or undefined (menu, world map, cutscene...).
   */
  identifyLevel(scr: Screen, levelIds: string[], deepLevelId?: string): { levelId: string; camera: CameraState } | undefined {
    let best: { levelId: string; camera: CameraState } | undefined;
    const consider = (levelId: string, camera: CameraState | undefined) => {
      if (camera && (!best || camera.inliers > best.camera.inliers)) best = { levelId, camera };
    };
    if (deepLevelId) consider(deepLevelId, this.register(scr, deepLevelId));
    if (best && best.camera.inliers >= 0.85) return best;
    // Most likely scale first (the one found before, else 1:1), and stop at the first strong match.
    const known = this.scaleFor(scr);
    const scales = known ? [known] : candidateScales(scr.width, scr.height);
    for (const scale of scales) {
      for (const levelId of levelIds) {
        if (levelId === deepLevelId) continue;
        let model: LevelModel;
        try { model = this.data.model(levelId); } catch { continue; }
        const spawn = { x: Math.max(0, model.spawn.x - scr.width / scale / 2), y: Math.max(0, model.spawn.y - scr.height / scale / 2), rx: 200, ry: 120 };
        consider(levelId, this.registerIn(scr, levelId, [scale], spawn, COARSE_LOCAL));
        if (best && best.camera.inliers >= 0.85) return best;
      }
    }
    // Many levels share tiles: only a strong match names the level.
    if (best && best.camera.inliers < 0.85) return undefined;
    return best;
  }

  /** Render scale found by the last successful full registration (window size rarely changes). */
  private knownScale?: number;
  /** Screenshot size the known scale was found at (a resized window changes the render scale). */
  private knownScaleSize = '';
  private scaleFor(scr: Screen): number | undefined {
    return this.knownScale && this.knownScaleSize === `${scr.width}x${scr.height}` ? this.knownScale : undefined;
  }

  private registerIn(scr: Screen, levelId: string, scales: number[], around?: { x: number; y: number; rx: number; ry: number }, search: { step: number; tol: number; samples: number; keep: number } = COARSE_WIDE): CameraState | undefined {
    const model = this.data.model(levelId);
    const ls = this.levelSamples(levelId, model);
    const prior = around;
    let best: CameraState | undefined;
    for (const scale of scales) {
      const maxX = Math.max(0, ls.widthPx - scr.width / scale);
      const maxY = Math.max(0, ls.heightPx - scr.height / scale);
      const xr = prior ? [Math.max(0, prior.x - prior.rx), Math.min(maxX, prior.x + prior.rx)] : [0, maxX];
      const yr = prior ? [Math.max(0, prior.y - prior.ry), Math.min(maxY, prior.y + prior.ry)] : [0, maxY];
      const coarse = search.step;
      const cands: CameraState[] = [];
      for (let cy = yr[0]; cy <= yr[1]; cy += coarse) {
        for (let cx = xr[0]; cx <= xr[1]; cx += coarse) {
          const r = this.cameraScore(scr, ls.coarse.n > 200 ? ls.coarse : ls, cx, cy, scale, search.samples, search.tol);
          if (r.inliers <= 0) continue;
          if (cands.length >= search.keep && r.inliers <= cands[cands.length - 1].inliers) continue;
          // Non-maximum suppression: uniform textures produce plateaus of near-equal neighbours.
          const near = cands.findIndex((c) => Math.abs(c.x - cx) <= 12 && Math.abs(c.y - cy) <= 12);
          if (near >= 0) {
            if (cands[near].inliers >= r.inliers) continue;
            cands.splice(near, 1);
          }
          cands.push({ x: cx, y: cy, scale, inliers: r.inliers });
          cands.sort((a, b) => b.inliers - a.inliers);
          if (cands.length > search.keep) cands.pop();
        }
      }
      for (const c of cands) {
        for (let dy = -coarse / 2 - 1; dy <= coarse / 2 + 1; dy++) {
          for (let dx = -coarse / 2 - 1; dx <= coarse / 2 + 1; dx++) {
            const cx = c.x + dx, cy = c.y + dy;
            if (cx < 0 || cy < 0 || cx > maxX || cy > maxY) continue;
            const r = this.cameraScore(scr, ls, cx, cy, scale, 300);
            if (!best || r.inliers > best.inliers) best = { x: cx, y: cy, scale, inliers: r.inliers };
          }
        }
      }
    }
    // Hill-climb to the exact peak (it is only a pixel or two wide).
    if (best) {
      const ls2 = ls;
      for (let iter = 0; iter < 20; iter++) {
        let moved = false;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
          const cx: number = best.x + dx, cy: number = best.y + dy;
          if (cx < 0 || cy < 0) continue;
          const r = this.cameraScore(scr, ls2, cx, cy, best.scale, 400);
          if (r.inliers > best.inliers + 1e-9) { best = { x: cx, y: cy, scale: best.scale, inliers: r.inliers }; moved = true; }
        }
        if (!moved) break;
      }
    }
    if (best && best.inliers >= MIN_INLIERS) {
      // Only a clear match fixes the render scale; weak matches at other scales are often aliasing.
      if (best.inliers >= 0.8) { this.knownScale = best.scale; this.knownScaleSize = `${scr.width}x${scr.height}`; }
      return best;
    }
    return undefined;
  }

  /**
   * True when a sprite match is really part of a static decal (e.g. a tutorial billboard with a picture of Tux):
   * at the template's own opaque pixels, the screen looks more like the decal drawn there than like the sprite.
   * A real Tux standing in front of a billboard covers the decal, so the decal does not match those pixels.
   */
  private onDecal(scr: Screen, model: LevelModel, cam: CameraState, sx: number, sy: number, t: Template, spriteScore: number): boolean {
    for (const d of model.decals) {
      const img = this.decalImage(d.image);
      if (!img) continue;
      const dx0 = (d.x - cam.x) * cam.scale, dy0 = (d.y - cam.y) * cam.scale;
      if (sx + t.width < dx0 || sy + t.height < dy0 || sx > dx0 + img.width * cam.scale || sy > dy0 + img.height * cam.scale) continue;
      let sum = 0, n = 0;
      for (let i = 0; i < t.count; i++) {
        const px = sx + t.samples[i * 5], py = sy + t.samples[i * 5 + 1];
        if (px < 0 || py < 0 || px >= scr.width || py >= scr.height) continue;
        const ix = Math.floor((px - dx0) / cam.scale), iy = Math.floor((py - dy0) / cam.scale);
        if (ix < 0 || iy < 0 || ix >= img.width || iy >= img.height) continue;
        const o = (iy * img.width + ix) * 4;
        if (img.data[o + 3] < 230) continue;
        const so = (py * scr.width + px) * 3;
        sum += Math.abs(scr.rgb[so] - img.data[o]) + Math.abs(scr.rgb[so + 1] - img.data[o + 1]) + Math.abs(scr.rgb[so + 2] - img.data[o + 2]);
        n++;
      }
      if (n >= t.count * 0.5 && sum / (n * 3) < Math.min(spriteScore, DECAL_MATCH_SCORE)) return true;
    }
    return false;
  }

  perceive(scr: Screen, levelId: string): PerceivedScene {
    const model = this.data.model(levelId);
    let tr = this.track.get(levelId);
    if (!tr) {
      let decoys = this.decoysByLevel.get(levelId);
      if (!decoys) { decoys = []; this.decoysByLevel.set(levelId, decoys); }
      tr = { enemies: new Map(), decoys, staticSeen: new Map() };
      this.track.set(levelId, tr);
    }
    const t0 = Date.now();
    // Without tracking, start the search around the level's spawn (where play begins); register() still falls back
    // to a wider search when the view is elsewhere, and keeps the local match unless a distant one is clearly better.
    const coldPrior: CameraState = { x: Math.max(0, model.spawn.x - scr.width / 2), y: Math.max(0, model.spawn.y - scr.height / 2), scale: this.scaleFor(scr) ?? candidateScales(scr.width, scr.height)[0] ?? 1, inliers: 0.9 };
    const camera = this.register(scr, levelId, tr.camera ?? coldPrior);
    const t1 = Date.now();
    const scene: PerceivedScene = { recognised: !!camera, camera, enemies: [], coinsSeen: [], coinsMissing: [], timings: { registerMs: t1 - t0, tuxMs: 0, enemiesMs: 0, coinsMs: 0 } };
    if (!camera) { tr.camera = undefined; return scene; }
    tr.camera = camera;
    const toScreen = (wx: number, wy: number) => ({ x: (wx - camera!.x) * camera!.scale, y: (wy - camera!.y) * camera!.scale });
    const toWorld = (sx: number, sy: number) => ({ x: sx / camera!.scale + camera!.x, y: sy / camera!.scale + camera!.y });

    // Tux.
    // Two stages: a coarse NCC pass with a few poses finds candidate spots, then every pose is scored precisely
    // at those spots only. While tracking, only Tux's current form; to (re)acquire him, the common forms.
    const power = tr.tux?.action?.split('-')[0];
    const forms = power && power !== 'gameover' ? power : '(?:small|big|fire|ice)';
    const coarseT = this.sprites.templatesFor(TUX_SPRITE, (a) => new RegExp(`^${forms}-(stand|idle|walk|run|jump|fall)-(left|right)$`).test(a.name), camera.scale, { maxFrames: tr.tux ? 40 : 2, key: forms });
    const fineT = this.sprites.templatesFor(TUX_SPRITE, (a) => new RegExp(`^${forms}-(stand|idle|scratch|walk|run|jump|fall|skid|duck)-(left|right)$`).test(a.name) || a.name === 'gameover', camera.scale, { maxFrames: 40, key: forms });
    const region = tr.tux
      ? (() => { const p = toScreen(tr.tux!.x, tr.tux!.y); return { x0: p.x - 140, y0: p.y - 140, x1: p.x + 140, y1: p.y + 140 }; })()
      : { x0: 0, y0: 0, x1: scr.width, y1: scr.height };
    type Cand = { sx: number; sy: number; wx: number; wy: number; score: number; action: string; t: Template };
    const collect = (reg: { x0: number; y0: number; x1: number; y1: number }) => {
      // Stage 1: candidate spots (loose threshold: the right pose is found in stage 2).
      const spots: Array<{ x: number; y: number; score: number }> = [];
      for (const t of coarseT) {
        for (const m of searchTemplateNccTopK(scr, t, reg, 4, 3, 40)) {
          if (m.score * 100 > TUX_MAX_SCORE * 2.5) continue;
          if (!spots.some((q) => Math.abs(q.x - m.x) < 16 && Math.abs(q.y - m.y) < 16)) spots.push(m);
        }
      }
      spots.sort((p, q) => p.score - q.score);
      // While tracking, also where Tux should be by his last motion (fast running frames match only at the exact
      // pixel, which the coarse grid can miss): searched first, in a wider window.
      if (tr.tux) {
        const n = (tr.tux.missed ?? 0) + 1;
        const hb = fineT.find((t) => t.action.name === tr!.tux!.action)?.action.hitbox ?? fineT[0]?.action.hitbox ?? { x: 0, y: 0 };
        const p = toScreen(tr.tux.x + (tr.tux.dx ?? 0) * n - hb.x, tr.tux.y + (tr.tux.dy ?? 0) * n - hb.y);
        if (p.x > reg.x0 - 40 && p.x < reg.x1 + 40) spots.unshift({ x: Math.round(p.x), y: Math.round(p.y), score: -1, wide: true } as any);
      }
      // Stage 2: every pose, ±4 px around each spot, all samples.
      const out: Cand[] = [];
      for (const sp of spots.slice(0, tr.tux ? 3 : 6) as Array<{ x: number; y: number; wide?: boolean }>) {
        const R = sp.wide ? 14 : 6;
        let best: { x: number; y: number; score: number; t: (typeof fineT)[number] } | undefined;
        // Each pose: a step-2 grid, then ±1 px around its own best (poses peak at slightly different offsets).
        for (const t of fineT) {
          let tb: { x: number; y: number; score: number } | undefined;
          for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
            const sc: number = nccScore(scr, t, sp.x + dx, sp.y + dy, 80) * 100;
            if (!tb || sc < tb.score) tb = { x: sp.x + dx, y: sp.y + dy, score: sc };
          }
          if (!tb || tb.score > TUX_MAX_SCORE * 1.6) continue;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const sc: number = nccScore(scr, t, tb.x + dx, tb.y + dy) * 100;
            if (!best || sc < best.score) best = { x: tb.x + dx, y: tb.y + dy, score: sc, t };
          }
        }
        if (!best) continue;
        if (best.score > TUX_MAX_SCORE) continue;
        const w = toWorld(best.x, best.y);
        // Sprite image is drawn at (bbox - hitbox offset): recover the bounding-box position the game uses.
        out.push({ sx: best.x, sy: best.y, wx: w.x + best.t.action.hitbox.x, wy: w.y + best.t.action.hitbox.y, score: best.score, action: best.t.action.name, t: best.t });
      }
      out.sort((p, q) => p.score - q.score);
      const distinct: Cand[] = [];
      for (const c of out) if (!distinct.some((d) => Math.abs(d.wx - c.wx) < 20 && Math.abs(d.wy - c.wy) < 20)) distinct.push(c);
      return distinct.filter((c) => !tr!.decoys.some((d) => Math.abs(d.x - c.wx) < 8 && Math.abs(d.y - c.wy) < 8) && !this.onDecal(scr, model, camera!, c.sx, c.sy, c.t, Infinity));
    };
    let cands = collect(region);
    if (!cands.length && tr.tux && Date.now() - (tr.tuxRescanAt ?? 0) >= TUX_RESCAN_MS) {
      tr.tuxRescanAt = Date.now();
      cands = collect({ x0: 0, y0: 0, x1: scr.width, y1: scr.height });
    }
    // Prefer continuity with the tracked position; otherwise the best score.
    const prevTux = tr.tux;
    const cost = (c: Cand) => c.score + (prevTux ? Math.hypot(c.wx - prevTux.x, c.wy - prevTux.y) / 12 : 0);
    const chosen = cands.length ? cands.reduce((p, q) => (cost(q) < cost(p) ? q : p)) : undefined;
    // Static decoys: a non-chosen match at the same world spot while the camera keeps moving.
    // A Tux-like match that stays at the same world spot while the camera moves is a picture, not Tux.
    let pick = chosen;
    for (const c of cands) {
      const key = `${Math.round(c.wx / 4)},${Math.round(c.wy / 4)}`;
      const seen = tr.staticSeen.get(key);
      if (seen && Math.abs(seen.camX - camera.x) > 40) {
        seen.count++;
        seen.camX = camera.x;
        if (seen.count >= 1) {
          tr.decoys.push({ x: c.wx, y: c.wy });
          if (c === pick) pick = cands.filter((x) => x !== c && !tr!.decoys.some((d) => Math.abs(d.x - x.wx) < 8 && Math.abs(d.y - x.wy) < 8)).reduce<Cand | undefined>((p, q) => (!p || cost(q) < cost(p) ? q : p), undefined);
        }
      } else if (!seen) tr.staticSeen.set(key, { camX: camera.x, count: 0 });
    }
    if (tr.staticSeen.size > 500) tr.staticSeen.clear();
    if (pick) {
      scene.tux = { x: pick.wx, y: pick.wy, action: pick.action, big: !pick.action.startsWith('small'), score: pick.score };
      const prev = tr.tux, gap = (prev?.missed ?? 0) + 1;
      tr.tux = { x: pick.wx, y: pick.wy, action: pick.action, big: !pick.action.startsWith('small'), score: pick.score, seenAt: Date.now(), dx: prev ? (pick.wx - prev.x) / gap : 0, dy: prev ? (pick.wy - prev.y) / gap : 0, missed: 0 };
    } else if (tr.tux?.seenAt && Date.now() - tr.tux.seenAt <= TUX_COAST_MS) {
      // Not matched this frame (idle animation pose, an enemy or effect in front of him) but seen moments ago while
      // the camera is still locked: keep his last position rather than reporting "no level on screen".
      scene.tux = { x: tr.tux.x, y: tr.tux.y, action: tr.tux.action ?? 'small-stand-right', big: !!tr.tux.big, score: tr.tux.score ?? TUX_MAX_SCORE, coasted: true };
      tr.tux.missed = (tr.tux.missed ?? 0) + 1;
    } else tr.tux = undefined;
    const t2 = Date.now();
    scene.timings.tuxMs = t2 - t1;

    // Enemies: each enemy type expected near the view is searched over the whole screen (enemies walk far from
    // their spawn points); matches are then assigned to the level's enemies of that type by nearest tracked position.
    const viewW = scr.width / camera.scale;
    const near = model.entities.filter((e) => {
      if (!BADGUYS[e.type] || !BADGUY_SPRITES[e.type]) return false;
      const at = tr!.enemies.get(e.id) ?? e.px;
      return at.x > camera!.x - 640 && at.x < camera!.x + viewW + 640;
    });
    const byType = new Map<string, typeof near>();
    for (const e of near) byType.set(e.type, [...(byType.get(e.type) ?? []), e]);
    const full = { x0: -16, y0: -16, x1: scr.width, y1: scr.height };
    for (const [type, ents] of byType) {
      const tpls = this.sprites.templatesFor(BADGUY_SPRITES[type], (a) => /^(left|right|walking-left|walking-right|left-up|right-up|flying-left|flying-right|sleeping-left|sleeping-right)$/.test(a.name), camera.scale, { maxFrames: 2 });
      const found: Array<{ x: number; y: number; score: number }> = [];
      for (const t of tpls) {
        for (const m of searchTemplateTopK(scr, t, full, 4, ents.length + 2)) {
          if (m.score > ENEMY_MAX_SCORE || this.onDecal(scr, model, camera, m.x, m.y, t, m.score)) continue;
          const w = toWorld(m.x, m.y);
          const pos = { x: w.x + t.action.hitbox.x, y: w.y + t.action.hitbox.y, score: m.score };
          const dup = found.findIndex((f) => Math.abs(f.x - pos.x) < 20 && Math.abs(f.y - pos.y) < 20);
          if (dup >= 0) { if (found[dup].score > pos.score) found[dup] = pos; } else found.push(pos);
        }
      }
      found.sort((a, b) => a.score - b.score);
      const free = new Set(ents.map((x) => x.id));
      for (const f of found.slice(0, ents.length)) {
        let bestId: string | undefined, bestD = Infinity;
        for (const en of ents) {
          if (!free.has(en.id)) continue;
          const at = tr.enemies.get(en.id) ?? en.px;
          const d = Math.hypot(at.x - f.x, at.y - f.y);
          if (d < bestD) { bestD = d; bestId = en.id; }
        }
        if (!bestId) break;
        free.delete(bestId);
        tr.enemies.set(bestId, { x: f.x, y: f.y });
        scene.enemies.push({ id: bestId, type, x: f.x, y: f.y, score: f.score });
      }
    }
    const t3 = Date.now();
    scene.timings.enemiesMs = t3 - t2;

    // Coins in view: present or collected.
    const coinT = this.sprites.templatesFor(COIN_SPRITE, (a) => a.name === 'default', camera.scale, { maxFrames: 4 });
    for (const e of model.entities) {
      if (e.type !== 'coin') continue;
      const p = toScreen(e.px.x, e.px.y);
      if (p.x < 0 || p.y < 0 || p.x > scr.width - 32 * camera.scale || p.y > scr.height - 32 * camera.scale) continue;
      let best = Infinity;
      for (const t of coinT) for (let dy = -2; dy <= 2; dy += 2) for (let dx = -2; dx <= 2; dx += 2) best = Math.min(best, matchScore(scr, t, Math.round(p.x) + dx, Math.round(p.y) + dy));
      (best <= COIN_MAX_SCORE ? scene.coinsSeen : scene.coinsMissing).push(e.id);
    }
    scene.timings.coinsMs = Date.now() - t3;
    return scene;
  }
}
