import { deflateSync, inflateSync } from 'node:zlib';

/** RGBA image, 4 bytes per pixel, row-major. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decode a non-interlaced PNG (8-bit gray / RGB / RGBA / gray+alpha, or 1-8 bit palette) into RGBA. */
export function decodePng(buf: Uint8Array): RgbaImage {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (!b.subarray(0, 8).equals(SIG)) throw new Error('Not a PNG file');
  let off = 8;
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  let palette: Buffer | undefined;
  let trns: Buffer | undefined;
  const idat: Buffer[] = [];
  while (off < b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    const body = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; color = body[9]; interlace = body[12];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (interlace) throw new Error('Interlaced PNGs are not supported');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color as 0 | 2 | 3 | 4 | 6];
  if (!channels) throw new Error(`Unsupported PNG color type ${color}`);
  if (depth !== 8 && !(color === 3 && depth <= 8) && !(color === 0 && depth <= 8)) throw new Error(`Unsupported PNG bit depth ${depth}`);
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((width * channels * depth) / 8);
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    for (let i = 0; i < stride; i++) {
      const x = raw[p++];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const up = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v: number;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + up; break;
        case 3: v = x + ((a + up) >> 1); break;
        case 4: { const pa = Math.abs(up - c), pb = Math.abs(a - c), pc = Math.abs(a + up - 2 * c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c); break; }
        default: throw new Error(`Bad PNG filter ${filter}`);
      }
      cur[i] = v & 0xff;
    }
    for (let xx = 0; xx < width; xx++) {
      const o = (y * width + xx) * 4;
      if (color === 6) { out.set(cur.subarray(xx * 4, xx * 4 + 4), o); continue; }
      if (color === 2) {
        out[o] = cur[xx * 3]; out[o + 1] = cur[xx * 3 + 1]; out[o + 2] = cur[xx * 3 + 2];
        out[o + 3] = trns && trns.length >= 6 && trns.readUInt16BE(0) === cur[xx * 3] && trns.readUInt16BE(2) === cur[xx * 3 + 1] && trns.readUInt16BE(4) === cur[xx * 3 + 2] ? 0 : 255;
        continue;
      }
      if (color === 4) { const g = cur[xx * 2]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = cur[xx * 2 + 1]; continue; }
      // Gray or palette, possibly < 8 bits per sample.
      const bitPos = xx * depth;
      const sample = depth === 8 ? cur[xx] : (cur[bitPos >> 3] >> (8 - depth - (bitPos & 7))) & ((1 << depth) - 1);
      if (color === 3) {
        out[o] = palette![sample * 3]; out[o + 1] = palette![sample * 3 + 1]; out[o + 2] = palette![sample * 3 + 2];
        out[o + 3] = trns && sample < trns.length ? trns[sample] : 255;
      } else {
        const g = depth === 8 ? sample : Math.round((sample * 255) / ((1 << depth) - 1));
        out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(tb));
  return Buffer.concat([len, tb, crc]);
}

/** Encode packed RGB (3 bytes per pixel) as a PNG. */
export function encodePngRgb(width: number, height: number, rgb: Uint8Array): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * width * 3, width * 3).copy(raw, y * (width * 3 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Nearest-neighbour downscale of packed RGB by an integer factor. */
export function downscaleRgb(width: number, height: number, rgb: Uint8Array, factor: number): { width: number; height: number; rgb: Uint8Array } {
  if (factor <= 1) return { width, height, rgb };
  const w = Math.floor(width / factor), h = Math.floor(height / factor);
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = ((y * factor) * width + x * factor) * 3, d = (y * w + x) * 3;
    out[d] = rgb[s]; out[d + 1] = rgb[s + 1]; out[d + 2] = rgb[s + 2];
  }
  return { width: w, height: h, rgb: out };
}
