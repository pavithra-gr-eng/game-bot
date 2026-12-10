import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ControlDefinition, GameActionDefinition } from '@gaa/shared';
import { sdlScancodeToKey } from '../../native/keys';
import { children, numProp, parseSExpr, prop, type SList } from './sexpr';

/** SuperTux's own control names (src/control/control.hpp). */
export type SuperTuxControl = 'left' | 'right' | 'up' | 'down' | 'jump' | 'action' | 'item' | 'menu-select' | 'escape' | 'start';

/** SuperTux's default keyboard map, used when the player has no key map in their config. */
export const DEFAULT_KEYMAP: Record<SuperTuxControl, string[]> = {
  left: ['ArrowLeft'], right: ['ArrowRight'], up: ['ArrowUp'], down: ['ArrowDown'], jump: ['Space'], action: ['ControlLeft'],
  item: ['ShiftLeft'], 'menu-select': ['Enter'], escape: ['Escape'], start: ['p'],
};

/**
 * Read the player's keyboard map from their SuperTux config (read only). The game stores SDL scancodes;
 * they are translated to key names. Unknown or missing entries fall back to SuperTux's defaults.
 */
export function readKeymap(userDataDir?: string): { keymap: Record<SuperTuxControl, string[]>; source: 'player-config' | 'defaults' } {
  const keymap: Record<SuperTuxControl, string[]> = JSON.parse(JSON.stringify(DEFAULT_KEYMAP));
  if (!userDataDir) return { keymap, source: 'defaults' };
  let src: string;
  try {
    src = readFileSync(join(userDataDir, 'config'), 'utf8');
  } catch {
    return { keymap, source: 'defaults' };
  }
  const root = parseSExpr(src).find((e) => e.t === 'list') as SList | undefined;
  const km = root ? children(children(root, 'control')[0] ?? root, 'keymap')[0] : undefined;
  if (!km) return { keymap, source: 'defaults' };
  const found: Partial<Record<SuperTuxControl, string[]>> = {};
  for (const m of children(km, 'map')) {
    const control = prop(m, 'control') as SuperTuxControl | undefined;
    const code = numProp(m, 'key', NaN);
    if (!control || !(control in DEFAULT_KEYMAP) || Number.isNaN(code)) continue;
    const key = sdlScancodeToKey(code);
    if (key) (found[control] ??= []).push(key);
  }
  for (const c of Object.keys(found) as SuperTuxControl[]) keymap[c] = found[c]!;
  return { keymap, source: Object.keys(found).length ? 'player-config' : 'defaults' };
}

const CONTROL_INFO: Array<{ id: SuperTuxControl; label: string; meaning: string; category: ControlDefinition['category'] }> = [
  { id: 'left', label: 'Left', meaning: 'Walk left', category: 'movement' },
  { id: 'right', label: 'Right', meaning: 'Walk right', category: 'movement' },
  { id: 'up', label: 'Up', meaning: 'Look up / climb / enter doors', category: 'movement' },
  { id: 'down', label: 'Down', meaning: 'Duck / slide (big Tux) / climb down', category: 'movement' },
  { id: 'jump', label: 'Jump', meaning: 'Jump (hold for a higher jump)', category: 'action' },
  { id: 'action', label: 'Action', meaning: 'Run while held; fire with a fire or ice power-up; grab objects', category: 'action' },
  { id: 'item', label: 'Item', meaning: 'Use the item in your pocket', category: 'action' },
  { id: 'menu-select', label: 'Select', meaning: 'Confirm in menus; enter a level on the world map', category: 'menu' },
  { id: 'escape', label: 'Menu', meaning: 'Open the pause menu / go back', category: 'system' },
];

export function controlDefinitions(keymap: Record<SuperTuxControl, string[]>): ControlDefinition[] {
  return CONTROL_INFO.map((c) => ({ ...c, bindings: keymap[c.id].map((key) => ({ device: 'keyboard' as const, key })) }));
}

/** RL / hint action set: combinations of held controls during one decision interval. */
export const SUPERTUX_ACTIONS: GameActionDefinition[] = [
  { id: 'idle', label: 'Wait', controlIds: [], description: 'Release all keys for one decision step', trainable: true },
  { id: 'right', label: 'Walk right', controlIds: ['right'], description: 'Hold right', trainable: true },
  { id: 'left', label: 'Walk left', controlIds: ['left'], description: 'Hold left', trainable: true },
  { id: 'jump', label: 'Jump', controlIds: ['jump'], description: 'Jump in place', trainable: true },
  { id: 'right_jump', label: 'Jump right', controlIds: ['right', 'jump'], description: 'Hold right and jump', trainable: true },
  { id: 'left_jump', label: 'Jump left', controlIds: ['left', 'jump'], description: 'Hold left and jump', trainable: true },
  { id: 'run_right', label: 'Run right', controlIds: ['right', 'action'], description: 'Hold right and the action key to run', trainable: true },
  { id: 'run_right_jump', label: 'Running jump right', controlIds: ['right', 'action', 'jump'], description: 'Run right and jump (long jumps over gaps)', trainable: true },
  { id: 'duck', label: 'Duck', controlIds: ['down'], description: 'Hold down', trainable: false },
];

/** Map the set of held SuperTux controls to the closest action (used to label the human's input). */
export function actionForControls(held: Set<SuperTuxControl>): string {
  const r = held.has('right') && !held.has('left');
  const l = held.has('left') && !held.has('right');
  const j = held.has('jump');
  const run = held.has('action');
  if (r && j) return run ? 'run_right_jump' : 'right_jump';
  if (l && j) return 'left_jump';
  if (j) return 'jump';
  if (r) return run ? 'run_right' : 'right';
  if (l) return 'left';
  if (held.has('down')) return 'duck';
  return 'idle';
}
