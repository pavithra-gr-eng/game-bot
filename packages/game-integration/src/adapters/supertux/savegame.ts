/**
 * Which level the player entered, from SuperTux's own savegame (read only; never written).
 *
 * SuperTux saves the world-map state when the player enters a level: Tux's world-map position is then the dot of
 * the level being played. Matching that position against the world map's level dots names the level reliably,
 * which screenshot registration alone cannot (many levels share the same tiles).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSExpr, type SExpr, type SList } from './sexpr';

export interface SavegameLevel { levelId: string; worldmap: string; savedAt: number; file: string }

/** Where the player's SuperTux user data may be: player mode (`npm run play`), an explicit dir, or the default. */
export function savegameUserDirs(defaultUserDir?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
  return [...new Set([
    env.SUPERTUX_PLAYER_USERDIR,
    env.SUPERTUX2_USER_DIR,
    join(repoRoot, 'data', 'supertux-player-userdir'),
    defaultUserDir,
  ].filter((d): d is string => !!d && existsSync(d)))];
}

const nameOf = (e: SExpr): string | undefined => {
  if (e.t !== 'list') return undefined;
  const h = e.items[0];
  return h && (h.t === 'sym' || h.t === 'str') ? String(h.v) : undefined;
};
const lists = (e: SExpr): SList[] => (e.t === 'list' ? e.items.filter((x): x is SList => x.t === 'list') : []);
const find = (e: SExpr, name: string): SList | undefined => lists(e).find((l) => nameOf(l) === name);
const atom = (e: SList | undefined, name: string): string | number | boolean | undefined => {
  const l = e && find(e, name);
  const v = l?.items[1];
  return v && v.t !== 'list' ? (v.v as string | number | boolean) : undefined;
};

const dotCache = new Map<string, Array<{ level: string; x: number; y: number; sector: string }>>();
function levelDots(dataDir: string, worldmap: string) {
  const key = `${dataDir}|${worldmap}`;
  let dots = dotCache.get(key);
  if (dots) return dots;
  dots = [];
  try {
    const root = parseSExpr(readFileSync(join(dataDir, worldmap), 'utf8'))[0];
    for (const sector of lists(root).filter((l) => nameOf(l) === 'sector')) {
      const sname = String(atom(sector, 'name') ?? 'main');
      for (const lv of lists(sector).filter((l) => nameOf(l) === 'level')) {
        const level = atom(lv, 'level') ?? atom(lv, 'name');
        const x = atom(lv, 'x'), y = atom(lv, 'y');
        if (typeof level === 'string' && typeof x === 'number' && typeof y === 'number') dots.push({ level, x, y, sector: sname });
      }
    }
  } catch { /* unknown world map */ }
  dotCache.set(key, dots);
  return dots;
}

export interface SavegameState { levelId?: string; worldmap?: string; solved: string[]; savedAt: number; file: string }

/**
 * The most recently saved profile: the level whose world-map dot Tux stood on at the last save, and the levels
 * SuperTux marks as solved.
 */
export function readSavegame(dataDir: string, userDirs: string[], knownLevels: Set<string>): SavegameState | undefined {
  let newest: { file: string; at: number } | undefined;
  for (const dir of userDirs) {
    let profiles: string[] = [];
    try { profiles = readdirSync(dir).filter((p) => /^profile\d+$/.test(p)); } catch { continue; }
    for (const p of profiles) {
      let files: string[] = [];
      try { files = readdirSync(join(dir, p)).filter((f) => f.endsWith('.stsg')); } catch { continue; }
      for (const f of files) {
        const file = join(dir, p, f);
        try { const at = statSync(file).mtimeMs; if (!newest || at > newest.at) newest = { file, at }; } catch { /* gone */ }
      }
    }
  }
  if (!newest) return undefined;
  let root: SExpr | undefined;
  try { root = parseSExpr(readFileSync(newest.file, 'utf8'))[0]; } catch { return undefined; }
  const worlds = root && find(find(find(root, 'save') ?? root, 'state') ?? root, 'worlds');
  const state: SavegameState = { solved: [], savedAt: newest.at, file: newest.file };
  if (!worlds) return state;
  for (const wm of lists(worlds)) {
    const worldmap = nameOf(wm);
    if (!worldmap?.endsWith('.stwm')) continue;
    const sector = String(atom(wm, 'sector') ?? 'main');
    for (const sec of lists(wm)) {
      const levels = find(sec, 'levels');
      for (const lv of levels ? lists(levels) : []) {
        const id = nameOf(lv)?.replace(/\.stl$/, '').split('/').pop();
        if (id && knownLevels.has(id) && atom(lv, 'solved') === true) state.solved.push(id);
      }
    }
    if (state.levelId) continue;
    const tux = find(find(wm, sector) ?? wm, 'tux');
    const x = atom(tux, 'x'), y = atom(tux, 'y');
    if (typeof x !== 'number' || typeof y !== 'number') continue;
    const dot = levelDots(dataDir, worldmap).find((d) => d.x === x && d.y === y && d.sector === sector);
    const levelId = dot?.level.replace(/\.stl$/, '').split('/').pop();
    if (levelId && knownLevels.has(levelId)) { state.levelId = levelId; state.worldmap = worldmap; }
  }
  return state;
}

/** The level whose world-map dot Tux stood on at the last save. */
export function levelFromSavegame(dataDir: string, userDirs: string[], knownLevels: Set<string>): SavegameLevel | undefined {
  const s = readSavegame(dataDir, userDirs, knownLevels);
  return s?.levelId ? { levelId: s.levelId, worldmap: s.worldmap!, savedAt: s.savedAt, file: s.file } : undefined;
}
