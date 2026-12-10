import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ControlDefinition, GameManifest, LevelInfo, ObjectCatalogEntry } from '@gaa/shared';
import { SUPERTUX_ACTIONS } from './controls';
import { BADGUYS, parseLevel, TILE, type LevelModel } from './level';
import { children, head, numProp, parseSExpr, prop, type SList } from './sexpr';
import { Tileset } from './tileset';

export const SUPERTUX_GAME_ID = 'supertux';

/** A level as the adapter knows it: worldmap entry + parsed level model (lazy). */
export interface SuperTuxLevelEntry {
  id: string;
  file: string;
  /** Path relative to the data dir, e.g. "levels/world1/welcome_antarctica.stl". */
  relPath: string;
  worldmap: string;
  dot: { x: number; y: number };
  name: string;
  index: number;
  cutscene: boolean;
}

/** Game data loaded from the installation (read only): tileset, worldmap level dots, level models. */
export class SuperTuxData {
  readonly tileset: Tileset;
  readonly levels: SuperTuxLevelEntry[];
  private models = new Map<string, LevelModel>();

  constructor(readonly dataDir: string, readonly worldmap = 'levels/world1/worldmap.stwm') {
    this.tileset = Tileset.load(join(dataDir, 'images', 'tiles.strf'));
    this.levels = this.readWorldmap();
  }

  private readWorldmap(): SuperTuxLevelEntry[] {
    const wmPath = join(this.dataDir, this.worldmap);
    const root = parseSExpr(readFileSync(wmPath, 'utf8')).find((e) => e.t === 'list') as SList;
    const sector = children(root, 'sector')[0];
    const dir = this.worldmap.replace(/\/[^/]+$/, '');
    const out: SuperTuxLevelEntry[] = [];
    for (const o of sector?.items ?? []) {
      if (o.t !== 'list' || head(o) !== 'level') continue;
      const file = String(prop(o, 'level') ?? '');
      const relPath = `${dir}/${file}`;
      if (!file.endsWith('.stl') || !existsSync(join(this.dataDir, relPath))) continue;
      let name = file;
      try {
        const lroot = parseSExpr(readFileSync(join(this.dataDir, relPath), 'utf8')).find((e) => e.t === 'list') as SList;
        name = String(prop(lroot, 'name') ?? file);
      } catch { /* keep file name */ }
      const id = basename(file, '.stl');
      out.push({ id, file, relPath, worldmap: this.worldmap, dot: { x: numProp(o, 'x'), y: numProp(o, 'y') }, name, index: 0, cutscene: /cutscene|^intro$/.test(id) });
    }
    // Playable levels first (worldmap order), cutscenes are not offered.
    const playable = out.filter((l) => !l.cutscene);
    playable.forEach((l, i) => (l.index = i + 1));
    return playable;
  }

  level(id: string): SuperTuxLevelEntry | undefined {
    return this.levels.find((l) => l.id === id);
  }

  model(id: string): LevelModel {
    let m = this.models.get(id);
    if (!m) {
      const entry = this.level(id);
      if (!entry) throw new Error(`Unknown SuperTux level ${id}`);
      m = parseLevel(readFileSync(join(this.dataDir, entry.relPath), 'utf8'), this.tileset, entry.relPath);
      this.models.set(id, m);
    }
    return m;
  }
}

const STATIC_OBJECTS: ObjectCatalogEntry[] = [
  { type: 'coin', kind: 'collectible', name: 'Coin', description: 'Collect coins; 100 coins are worth an extra try and dying costs coins.', howToHandle: 'Collect it.' },
  { type: 'powerup', kind: 'powerup', name: 'Power-up', description: 'Egg (grow big), fire flower or ice flower.', howToHandle: 'Collect it to become stronger; big Tux survives one hit.' },
  { type: 'bonus_block', kind: 'block', name: 'Bonus block', description: 'Hit it from below to release a coin or power-up.', howToHandle: 'Jump into it from below.' },
  { type: 'info_block', kind: 'interactive', name: 'Info block', description: 'Shows a message when hit from below.' },
  { type: 'spikes', kind: 'hazard', name: 'Spikes / hurting tiles', description: 'Hurts Tux on contact.', howToHandle: 'Jump over them.' },
  { type: 'pit', kind: 'gap', name: 'Bottomless pit', description: 'Falling in loses the attempt.', howToHandle: 'Jump across; take a running jump for wide gaps.' },
  { type: 'goal', kind: 'goal', name: 'Level end', description: 'Reach the end of the level to finish it.' },
  { type: 'checkpoint', kind: 'checkpoint', name: 'Checkpoint bell', description: 'After touching it you restart from here when you die.' },
  { type: 'trampoline', kind: 'interactive', name: 'Trampoline', description: 'Bounces Tux high.', howToHandle: 'Jump on it, hold jump for extra height.' },
];

function describeLevel(m: LevelModel): string[] {
  const counts = new Map<string, number>();
  for (const e of m.entities) if (e.kind === 'enemy' || e.kind === 'hazard' || e.kind === 'gap') counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, n]) => `${n}× ${t}`);
}

/** Build the manifest from the installed game's data (levels, objects) and the player's controls. */
export function buildManifest(data: SuperTuxData, controls: ControlDefinition[], opts: { version?: string; keymapSource: string }): GameManifest {
  const levels: LevelInfo[] = data.levels.map((l) => {
    let features: string[] = [];
    let length: number | undefined;
    try {
      const m = data.model(l.id);
      features = describeLevel(m);
      length = m.widthTiles;
    } catch { /* unparsable level: listed without features */ }
    return { id: l.id, name: l.name, index: l.index, objective: 'Reach the end of the level without falling into pits or touching enemies from the side.', length, features };
  });
  const enemyTypes = new Set<string>();
  for (const l of data.levels) {
    try { for (const e of data.model(l.id).entities) if (BADGUYS[e.type]) enemyTypes.add(e.type); } catch { /* skip */ }
  }
  const objects: ObjectCatalogEntry[] = [
    ...[...enemyTypes].sort().map((t) => ({ type: t, kind: BADGUYS[t].kind, name: t.replace(/^./, (c) => c.toUpperCase()), description: `SuperTux ${BADGUYS[t].kind}: ${BADGUYS[t].behaviour}.`, howToHandle: BADGUYS[t].behaviour })),
    ...STATIC_OBJECTS,
  ];
  const k = (id: string) => controls.find((c) => c.id === id)?.bindings.map((b) => b.key).join('/') ?? '?';
  return {
    gameId: SUPERTUX_GAME_ID,
    name: 'SuperTux',
    genre: 'platformer',
    description: `SuperTux ${opts.version ?? ''} (real game, installed locally). Help Tux run and jump through Antarctica. Controls from ${opts.keymapSource}.`.replace('  ', ' '),
    howToStart: `Start SuperTux, choose "Start Game", pick the world, then walk Tux on the world map (${k('left')}/${k('right')}/${k('up')}/${k('down')}) to a level dot and press ${k('menu-select')}.`,
    controls,
    actions: SUPERTUX_ACTIONS,
    levels,
    objects,
    isMock: false,
  };
}

export { TILE };
