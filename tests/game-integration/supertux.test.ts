import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  actionForControls, decodePng, DEFAULT_KEYMAP, detectSuperTux, downscaleRgb, encodePngRgb, keyToVk, makeTemplate,
  registryFromEnvironment, searchTemplateTopK, SuperTuxAdapter, vkToKey, type SuperTuxControl,
} from '@gaa/game-integration';
import { parseSExpr, writeSExpr } from '../../packages/game-integration/src/adapters/supertux/sexpr';
import { Tileset, TileFlag } from '../../packages/game-integration/src/adapters/supertux/tileset';
import { decodeTiles, parseLevel, terrainObstacles } from '../../packages/game-integration/src/adapters/supertux/level';
import { readKeymap } from '../../packages/game-integration/src/adapters/supertux/controls';
import { sdlScancodeToKey } from '../../packages/game-integration/src/native/keys';

// -- Synthetic game data (no SuperTux installation needed) -------------------
const TILESET = `(supertux-tiles
  (tile (id 1) (solid #t) (images "ground.png"))
  (tile (id 2) (coin #t) (images "coin.png"))
  (tile (id 3) (hurts #t) (solid #t) (images "spikes.png"))
  (tile (id 44) (images "objects/coin/coin-0.png") (object-name "coin"))
  (tile (id 45) (images "objects/bonus_block/full-0.png") (object-name "bonusblock"))
  (tiles (width 2) (ids 10 11 12 13) (attributes 1 0 0 ${TileFlag.GOAL}) (images "sheet.png")))`;

// 20 x 6 level: ground on the bottom row with a 2-column pit at x=8..9, a coin at (4,3), spikes at (12,4), goal tile at (17,4).
function levelTiles(): number[] {
  const t = new Array(20 * 6).fill(0);
  for (let x = 0; x < 20; x++) if (x !== 8 && x !== 9) t[5 * 20 + x] = 1;
  t[3 * 20 + 4] = 2;
  t[4 * 20 + 12] = 3;
  t[4 * 20 + 17] = 13;
  t[4 * 20 + 6] = 1; // a one-tile wall at x=6
  t[2 * 20 + 5] = 44; // coin tile object
  t[1 * 20 + 3] = 45; // bonus block tile object
  return t;
}
const LEVEL = `(supertux-level (version 3) (name (_ "Test level"))
  (sector (name "main") (init-script "setup();")
    (tilemap (solid #t) (width 20) (height 6) (z-pos 0) (tiles ${levelTiles().join(' ')}))
    (tilemap (solid #f) (width 20) (height 6) (z-pos -100) (speed 0.5) (tiles ${new Array(120).fill(0).join(' ')}))
    (spawnpoint (name "main") (x 64) (y 96))
    (snowball (x 320) (y 128))
    (mrbomb (x 400) (y 128))
    (firefly (x 200) (y 128))
    (sequencetrigger (x 600) (y 0) (sequence "endsequence"))))`;

describe('SuperTux data parsing', () => {
  it('parses and re-writes S-expressions losslessly', () => {
    const src = '(a (b 1 -2.5 "s \\"q\\"") (c #t #f) (_ "tr"))';
    const once = writeSExpr(parseSExpr(src));
    expect(writeSExpr(parseSExpr(once))).toBe(once);
    expect(once).toContain('-2.5');
    expect(once).toContain('#t');
  });

  it('decodes run-length encoded tiles', () => {
    expect(decodeTiles([-3, 7, 1, 2], 5)).toEqual([7, 7, 7, 1, 2]);
  });

  it('reads tile attributes and tile images from the tileset', () => {
    const ts = Tileset.parse(TILESET);
    expect(ts.attributes(1) & TileFlag.SOLID).toBeTruthy();
    expect(ts.attributes(2) & TileFlag.COIN).toBeTruthy();
    expect(ts.attributes(3) & TileFlag.HURTS).toBeTruthy();
    expect(ts.attributes(13) & TileFlag.GOAL).toBeTruthy();
    expect(ts.images.get(13)).toEqual({ file: 'sheet.png', x: 32, y: 32 });
  });

  it('builds a level model with enemies, coins, hazards, gaps, goal and layers', () => {
    const lv = parseLevel(LEVEL, Tileset.parse(TILESET), 'test.stl');
    expect(lv.widthTiles).toBe(20);
    expect(lv.spawn).toEqual({ x: 64, y: 96 });
    const byType = (t: string) => lv.entities.filter((e) => e.type === t);
    expect(byType('snowball')[0]).toMatchObject({ id: 'gaa_snowball_0', kind: 'enemy', position: { x: 10, y: 4 } });
    expect(byType('mrbomb')[0].id).toBe('gaa_mrbomb_1');
    expect(lv.badguyNames).toEqual(['gaa_snowball_0', 'gaa_mrbomb_1']);
    expect(byType('coin').find((e) => e.id === 'coin_4_3')).toMatchObject({ kind: 'collectible' });
    expect(byType('spikes')[0]).toMatchObject({ kind: 'hazard', position: { x: 12, y: 4 } });
    expect(lv.entities.find((e) => e.kind === 'gap')).toMatchObject({ position: { x: 8 }, size: { w: 2, h: 1 } });
    // Goal = the nearer of the end sequence trigger (x 600) and the goal tile (17 * 32 = 544).
    expect(lv.goalX).toBe(544);
    // Parallax layer (speed 0.5) is excluded from the camera-registration layers.
    expect(lv.layers.map((l) => l.z)).toEqual([0]);
  });

  it('turns object tiles into coins and solid blocks, like the game does at load time', () => {
    const lv = parseLevel(LEVEL, Tileset.parse(TILESET));
    expect(lv.entities.find((e) => e.id === 'coin_5_2')).toMatchObject({ kind: 'collectible', type: 'coin' });
    expect(lv.entities.find((e) => e.id === 'bonus_block_3_1')).toMatchObject({ kind: 'block' });
    expect(lv.attrs[1 * 20 + 3] & TileFlag.SOLID).toBeTruthy();
  });

  it('reports terrain walls that block the player', () => {
    const lv = parseLevel(LEVEL, Tileset.parse(TILESET));
    // Small Tux (32x32) standing on the ground at x=3 tiles: the wall at x=6 is ahead, one tile high.
    const obs = terrainObstacles(lv, { x: 96, y: 128, w: 32, h: 32 });
    expect(obs).toEqual([{ id: 'wall_6_4', kind: 'obstacle', type: 'wall', position: { x: 6, y: 4 }, size: { w: 1, h: 1 } }]);
    // Past the wall: the solid spike block at x=12 is the next obstacle ahead, the wall is behind.
    expect(terrainObstacles(lv, { x: 224, y: 128, w: 32, h: 32 }).map((e) => e.id)).toEqual(['wall_12_4', 'wall_6_4']);
  });
});

describe('SuperTux controls', () => {
  it('maps held controls to actions', () => {
    const a = (...c: SuperTuxControl[]) => actionForControls(new Set(c));
    expect(a()).toBe('idle');
    expect(a('right')).toBe('right');
    expect(a('right', 'action')).toBe('run_right');
    expect(a('right', 'jump')).toBe('right_jump');
    expect(a('right', 'jump', 'action')).toBe('run_right_jump');
    expect(a('left', 'jump')).toBe('left_jump');
    expect(a('left', 'right')).toBe('idle');
    expect(a('down')).toBe('duck');
  });

  it('translates keys between names, virtual keys and SDL scancodes', () => {
    expect(sdlScancodeToKey(79)).toBe('ArrowRight');
    expect(sdlScancodeToKey(44)).toBe('Space');
    const vk = keyToVk('ArrowLeft')!;
    expect(vkToKey(vk)).toBe('ArrowLeft');
    expect(DEFAULT_KEYMAP.jump).toContain('Space');
  });

  it('falls back to default controls when no player config exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gaa-km-'));
    try {
      const km = readKeymap(dir);
      expect(km.source).toBe('defaults');
      expect(km.keymap.right).toEqual(DEFAULT_KEYMAP.right);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Screenshot perception primitives', () => {
  it('round-trips PNG encoding and downscales', () => {
    const w = 6, h = 4;
    const rgb = new Uint8Array(w * h * 3).map((_, i) => (i * 37) % 256);
    const img = decodePng(encodePngRgb(w, h, rgb));
    expect(img.width).toBe(w);
    for (let p = 0; p < w * h; p++) for (let c = 0; c < 3; c++) expect(img.data[p * 4 + c]).toBe(rgb[p * 3 + c]);
    const small = downscaleRgb(w, h, rgb, 2);
    expect([small.width, small.height]).toEqual([3, 2]);
  });

  it('finds a masked sprite template in a screen, including its mirror', () => {
    // 8x8 sprite: an asymmetric shape on a transparent background.
    const sw = 8, sh = 8;
    const data = new Uint8Array(sw * sh * 4);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      if (x + y < 9 && x > 0) { const i = (y * sw + x) * 4; data.set([200, 40 + x * 20, 30 + y * 25, 255], i); }
    }
    const sprite = { width: sw, height: sh, data };
    const W = 64, H = 48;
    const rgb = new Uint8Array(W * H * 3).fill(90);
    const blit = (ox: number, oy: number, mirror: boolean) => {
      for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
        const sx = mirror ? sw - 1 - x : x;
        const i = (y * sw + sx) * 4;
        if (data[i + 3]) rgb.set([data[i], data[i + 1], data[i + 2]], ((oy + y) * W + ox + x) * 3);
      }
    };
    blit(37, 21, false);
    const t = makeTemplate('s', sprite, 1, 1);
    const [best] = searchTemplateTopK({ width: W, height: H, rgb }, t, { x0: 0, y0: 0, x1: W - sw, y1: H - sh }, 2, 1);
    expect([best.x, best.y]).toEqual([37, 21]);
    const rgb2 = new Uint8Array(W * H * 3).fill(90);
    rgb.set(rgb2);
    blit(10, 30, true);
    const tm = makeTemplate('s-m', sprite, 1, 1, { mirror: true });
    const [m] = searchTemplateTopK({ width: W, height: H, rgb }, tm, { x0: 0, y0: 0, x1: W - sw, y1: H - sh }, 2, 1);
    expect([m.x, m.y]).toEqual([10, 30]);
  });
});

describe('Installed-game registration', () => {
  it('registers only the mock game when GAME_ADAPTERS=mock', () => {
    const r = registryFromEnvironment({ GAME_ADAPTERS: 'mock' });
    expect(r.list().map((f) => f.gameId)).toEqual(['mock-platformer']);
  });

  it('skips a requested real game that is not installed', () => {
    const r = registryFromEnvironment({ GAME_ADAPTERS: 'supertux', SUPERTUX_EXE: join(tmpdir(), 'no-such-dir', 'supertux2.exe') });
    const ids = r.list().map((f) => f.gameId);
    expect(ids).not.toContain('mock-platformer');
  });
});

// -- Real SuperTux (runs only on Windows with SuperTux installed) ------------
const install = process.platform === 'win32' ? detectSuperTux() : null;
const realGame = !!install && existsSync(install.exe) && !process.env.SKIP_REAL_GAME_TESTS;

describe.skipIf(!realGame)('Real SuperTux (observation only)', () => {
  it('exposes a real manifest from the installed game data', () => {
    const a = new SuperTuxAdapter({ install: install! });
    const m = a.getManifest();
    expect(m.isMock).toBe(false);
    expect(m.levels.length).toBeGreaterThan(10);
    expect(m.levels.some((l) => l.id === 'welcome_antarctica')).toBe(true);
    const caps = a.getCapabilities();
    expect(caps.isolation).toBe('none');
    expect(caps.liveControl).toBe(false);
    expect(caps.trainingExecution).toEqual([]);
  });

  it('never sends input to the game, for any source', async () => {
    const a = new SuperTuxAdapter({ install: install! });
    await expect(a.performAction('right', 'ai')).rejects.toThrow(/never/i);
    await expect(a.performAction('right', 'human')).rejects.toThrow(/never/i);
    await expect(a.sendInput([{ device: 'keyboard', key: 'Space', kind: 'click' }], 'ai')).rejects.toThrow(/never/i);
  });
});
