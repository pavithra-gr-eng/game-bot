/**
 * DEVELOPMENT MOCK DATA — levels for the mock tile platformer used to develop and test the
 * platform without a real game installed. Coordinates are tiles; y grows downward.
 * Row GROUND_ROW is the floor; the player stands on row GROUND_ROW - 1.
 */
export const LEVEL_HEIGHT = 8;
export const GROUND_ROW = 7;
export const STAND_ROW = GROUND_ROW - 1;

export type TileChar = '#' | 'B' | '?';
export type ItemChar = 'C' | 'P' | 'E' | '^' | 'K' | 'G';

export interface MockLevelSpec {
  id: string;
  name: string;
  index: number;
  objective: string;
  description: string;
  width: number;
  /** [startColumn, width] of bottomless gaps in the floor. */
  gaps: Array<[number, number]>;
  tiles: Array<{ ch: TileChar; x: number; y: number }>;
  items: Array<{ ch: ItemChar; x: number; y?: number }>;
  start: number;
  timeLimit: number;
  features: string[];
}

const wall = (x: number, height: number) =>
  Array.from({ length: height }, (_, i) => ({ ch: 'B' as const, x, y: STAND_ROW - i }));

export const MOCK_LEVELS: MockLevelSpec[] = [
  {
    id: 'level-1',
    name: 'Meadow Run',
    index: 1,
    objective: 'Reach the goal flag at the far right.',
    description: 'A gentle introduction: two small gaps, a couple of walking enemies and some coins.',
    width: 40,
    gaps: [[10, 2], [24, 3]],
    tiles: [{ ch: '?', x: 18, y: 4 }],
    items: [
      { ch: 'C', x: 5 }, { ch: 'C', x: 6 }, { ch: 'C', x: 11, y: 4 },
      { ch: 'E', x: 16 }, { ch: 'C', x: 29 }, { ch: 'E', x: 33 },
      { ch: 'G', x: 38 },
    ],
    start: 1,
    timeLimit: 120,
    features: ['2-tile gap', '3-tile gap (jump at the edge)', 'walker enemies', 'question block', 'coins'],
  },
  {
    id: 'level-2',
    name: 'Spike Hollow',
    index: 2,
    objective: 'Cross the spikes and walls and reach the goal flag.',
    description: 'Spikes, a two-tile wall, a shield orb and a checkpoint halfway through.',
    width: 48,
    gaps: [[15, 3], [35, 2]],
    tiles: [...wall(21, 2), { ch: '?', x: 28, y: 4 }, ...wall(41, 1), ...wall(42, 2)],
    items: [
      { ch: 'P', x: 4 }, { ch: '^', x: 8 }, { ch: '^', x: 9 }, { ch: 'E', x: 12 },
      { ch: 'K', x: 24 }, { ch: '^', x: 27 }, { ch: 'E', x: 31 }, { ch: 'C', x: 33 },
      { ch: 'E', x: 45 }, { ch: 'G', x: 46 },
    ],
    start: 1,
    timeLimit: 160,
    features: ['spike pits', 'two-tile wall', 'shield orb', 'checkpoint', 'staircase'],
  },
  {
    id: 'level-3',
    name: 'Twin Pits',
    index: 3,
    objective: 'Run-jump across the wide pits and reach the goal.',
    description: 'Four-tile pits that cannot be cleared with a normal jump — hold Run (Ctrl) while jumping.',
    width: 52,
    gaps: [[10, 4], [27, 4], [41, 3]],
    tiles: [],
    items: [
      { ch: 'E', x: 7 }, { ch: '^', x: 18 }, { ch: 'E', x: 21 }, { ch: 'C', x: 12, y: 3 },
      { ch: 'K', x: 33 }, { ch: '^', x: 37 }, { ch: 'E', x: 47 }, { ch: 'G', x: 50 },
    ],
    start: 1,
    timeLimit: 160,
    features: ['4-tile pits (run-jump required)', 'spikes', 'walker enemies', 'checkpoint'],
  },
];
