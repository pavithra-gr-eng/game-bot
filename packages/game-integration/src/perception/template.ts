import type { RgbaImage } from './png';

/** A screen image: packed RGB, 3 bytes per pixel. */
export interface Screen {
  width: number;
  height: number;
  rgb: Uint8Array;
}

/**
 * A sprite template prepared for masked matching: a sparse list of opaque pixels (offset + colour) at a
 * given render scale. Generic — any game's sprites can be turned into templates.
 */
export interface Template {
  id: string;
  width: number;
  height: number;
  /** [dx, dy, r, g, b] per sample. */
  samples: Int16Array;
  count: number;
}

/** Build a template from an RGBA sprite at a render scale, keeping every `stride`-th opaque pixel. */
export function makeTemplate(id: string, img: RgbaImage, scale = 1, stride = 2, opts: { region?: { x: number; y: number; w: number; h: number }; mirror?: boolean } = {}): Template {
  const r = opts.region ?? { x: 0, y: 0, w: img.width, h: img.height };
  const w = Math.max(1, Math.round(r.w * scale));
  const h = Math.max(1, Math.round(r.h * scale));
  const out: number[] = [];
  for (let y = 0; y < h; y += stride) {
    for (let x = 0; x < w; x += stride) {
      let sx = Math.min(r.w - 1, Math.floor(x / scale));
      const sy = Math.min(r.h - 1, Math.floor(y / scale));
      if (opts.mirror) sx = r.w - 1 - sx;
      const o = ((r.y + sy) * img.width + (r.x + sx)) * 4;
      if (img.data[o + 3] < 230) continue;
      out.push(x, y, img.data[o], img.data[o + 1], img.data[o + 2]);
    }
  }
  return { id, width: w, height: h, samples: Int16Array.from(out), count: out.length / 5 };
}

/** Mean absolute colour difference of a template placed with its top-left at (x, y). Infinity if mostly off-screen. */
export function matchScore(s: Screen, t: Template, x: number, y: number, maxSamples = Infinity): number {
  let sum = 0;
  let n = 0;
  const step = t.count > maxSamples ? Math.ceil(t.count / maxSamples) : 1;
  for (let i = 0; i < t.count; i += step) {
    const px = x + t.samples[i * 5];
    const py = y + t.samples[i * 5 + 1];
    if (px < 0 || py < 0 || px >= s.width || py >= s.height) continue;
    const o = (py * s.width + px) * 3;
    sum += Math.abs(s.rgb[o] - t.samples[i * 5 + 2]) + Math.abs(s.rgb[o + 1] - t.samples[i * 5 + 3]) + Math.abs(s.rgb[o + 2] - t.samples[i * 5 + 4]);
    n++;
  }
  const needed = Math.ceil(t.count / step) * 0.6;
  return n >= needed && n > 0 ? sum / (n * 3) : Infinity;
}

export interface Match {
  id: string;
  x: number;
  y: number;
  score: number;
}

/** Coarse-to-fine search of a template in a screen region. Lower score = better. */
export function searchTemplate(s: Screen, t: Template, region: { x0: number; y0: number; x1: number; y1: number }, coarse = 4): Match | null {
  return searchTemplateTopK(s, t, region, coarse, 1)[0] ?? null;
}

/** Up to k best, spatially distinct matches (at least half a template apart). */
export function searchTemplateTopK(s: Screen, t: Template, region: { x0: number; y0: number; x1: number; y1: number }, coarse = 4, k = 3, opts: { keep?: number; samples?: number } = {}): Match[] {
  const x0 = Math.max(-t.width + 1, Math.floor(region.x0));
  const y0 = Math.max(-t.height + 1, Math.floor(region.y0));
  const x1 = Math.min(s.width - 1, Math.ceil(region.x1));
  const y1 = Math.min(s.height - 1, Math.ceil(region.y1));
  // Coarse candidates kept for refinement: large regions (whole screen) need more, or textured backgrounds crowd out the target.
  const keep = opts.keep ?? Math.max(6, k * 4);
  const candidates: Match[] = [];
  for (let y = y0; y <= y1; y += coarse) {
    for (let x = x0; x <= x1; x += coarse) {
      const sc = matchScore(s, t, x, y, opts.samples ?? 40);
      if (sc === Infinity) continue;
      if (candidates.length < keep || sc < candidates[candidates.length - 1].score) {
        candidates.push({ id: t.id, x, y, score: sc });
        candidates.sort((a, b) => a.score - b.score);
        if (candidates.length > keep) candidates.pop();
      }
    }
  }
  const refined: Match[] = [];
  for (const c of candidates) {
    let best: Match | null = null;
    for (let dy = -coarse + 1; dy < coarse; dy++) {
      for (let dx = -coarse + 1; dx < coarse; dx++) {
        const sc = matchScore(s, t, c.x + dx, c.y + dy);
        if (!best || sc < best.score) best = { id: t.id, x: c.x + dx, y: c.y + dy, score: sc };
      }
    }
    if (best && best.score < Infinity) refined.push(best);
  }
  refined.sort((a, b) => a.score - b.score);
  const out: Match[] = [];
  const minD = Math.max(8, Math.min(t.width, t.height) / 2);
  for (const m of refined) {
    if (out.some((o) => Math.abs(o.x - m.x) < minD && Math.abs(o.y - m.y) < minD)) continue;
    out.push(m);
    if (out.length >= k) break;
  }
  return out;
}

/**
 * Tint-invariant match: 1 - normalised cross-correlation of luminance between the template's opaque pixels and
 * the screen (0 = identical pattern). Robust to colour tints and lighting the game applies to a sprite (SuperTux
 * 0.7 draws Tux tinted: a white belly appears peach), where a plain colour difference fails.
 */
export function nccScore(s: Screen, t: Template, x: number, y: number, maxSamples = Infinity): number {
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  const step = t.count > maxSamples ? Math.ceil(t.count / maxSamples) : 1;
  for (let i = 0; i < t.count; i += step) {
    const px = x + t.samples[i * 5];
    const py = y + t.samples[i * 5 + 1];
    if (px < 0 || py < 0 || px >= s.width || py >= s.height) continue;
    const o = (py * s.width + px) * 3;
    const a = 0.299 * t.samples[i * 5 + 2] + 0.587 * t.samples[i * 5 + 3] + 0.114 * t.samples[i * 5 + 4];
    const b = 0.299 * s.rgb[o] + 0.587 * s.rgb[o + 1] + 0.114 * s.rgb[o + 2];
    sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
  }
  if (n < Math.ceil(t.count / step) * 0.6 || n < 8) return Infinity;
  const va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
  if (va <= 0 || vb <= 1) return Infinity;
  return 1 - (sab - (sa * sb) / n) / Math.sqrt(va * vb);
}

/** Coarse-to-fine NCC search: up to k best, spatially distinct matches (score = 1 - NCC, lower is better). */
export function searchTemplateNccTopK(s: Screen, t: Template, region: { x0: number; y0: number; x1: number; y1: number }, coarse = 3, k = 3, samples = 70): Match[] {
  const x0 = Math.max(0, Math.floor(region.x0)), y0 = Math.max(0, Math.floor(region.y0));
  const x1 = Math.min(s.width - 1, Math.ceil(region.x1)), y1 = Math.min(s.height - 1, Math.ceil(region.y1));
  const keep = Math.max(6, k * 4);
  const cands: Match[] = [];
  for (let y = y0; y <= y1; y += coarse) {
    for (let x = x0; x <= x1; x += coarse) {
      const sc = nccScore(s, t, x, y, samples);
      if (sc === Infinity) continue;
      if (cands.length < keep || sc < cands[cands.length - 1].score) {
        cands.push({ id: t.id, x, y, score: sc });
        cands.sort((a, b) => a.score - b.score);
        if (cands.length > keep) cands.pop();
      }
    }
  }
  const refined: Match[] = [];
  for (const c of cands) {
    let best: Match | null = null;
    for (let dy = -coarse + 1; dy < coarse; dy++) {
      for (let dx = -coarse + 1; dx < coarse; dx++) {
        const sc = nccScore(s, t, c.x + dx, c.y + dy);
        if (!best || sc < best.score) best = { id: t.id, x: c.x + dx, y: c.y + dy, score: sc };
      }
    }
    if (best && best.score < Infinity) refined.push(best);
  }
  refined.sort((a, b) => a.score - b.score);
  const out: Match[] = [];
  const minD = Math.max(8, Math.min(t.width, t.height) / 2);
  for (const m of refined) {
    if (out.some((o) => Math.abs(o.x - m.x) < minD && Math.abs(o.y - m.y) < minD)) continue;
    out.push(m);
    if (out.length >= k) break;
  }
  return out;
}
