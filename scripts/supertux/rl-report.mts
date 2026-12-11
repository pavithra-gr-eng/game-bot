/**
 * Per-level RL report. SIMULATOR results (from `npm run train:levels`, data/reports/sim-training-*.json) and REAL
 * SuperTux gameplay results (the player's recorded play in data/game-ai.db) are shown as separate tables.
 *
 *   npm run rl:report
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GameMemoryStore } from '@gaa/ai-brain';
import { detectSuperTux, SuperTuxData } from '@gaa/game-integration';

const root = resolve(import.meta.dirname, '..', '..');
const data = new SuperTuxData(detectSuperTux()!.dataDir);
const memory = new GameMemoryStore(join(root, 'data', 'game-ai.db'));
const pct = (v: number) => `${Math.round(v * 100)}%`.padStart(4);

console.log('SIMULATOR (offline training from the level files; not real gameplay)');
console.log('  #  Level                           Completion  Furthest  Situations  Failures');
let completable = 0;
for (const l of data.levels) {
  const f = join(root, 'data', 'reports', `sim-training-${l.id}.json`);
  if (!existsSync(f)) { console.log(`  ${String(l.index).padStart(2)} ${l.name.padEnd(32)} not trained yet`); continue; }
  const r = JSON.parse(readFileSync(f, 'utf8'));
  if (r.completionRate >= 0.8) completable++;
  const causes = [...new Set((r.failures as Array<{ cause?: string; atTile?: number }>).map((x) => `${x.cause}${x.atTile ? ` @tile ${x.atTile}` : ''}`))].slice(0, 2).join('; ');
  console.log(`  ${String(l.index).padStart(2)} ${l.name.padEnd(32)} ${pct(r.completionRate)} (5)  ${pct(r.furthestProgress)}      ${String(r.situationsLearned).padStart(6)}   ${causes || '-'}`);
}
console.log(`  Levels completed in >= 4 of 5 simulator runs: ${completable}/${data.levels.length}`);

console.log('\nREAL SUPERTUX GAMEPLAY (your own play, observed; the AI never plays your game)');
const events = memory.recentGameplayEvents('supertux', 100000);
console.log('  Level                           Human moves  Completions  Deaths');
for (const l of data.levels) {
  const ev = events.filter((e) => e.levelId === l.id);
  const human = memory.experienceCounts('supertux', l.id).human;
  if (!human && !ev.length) continue;
  console.log(`  ${l.name.padEnd(32)} ${String(human).padStart(11)}  ${String(ev.filter((e) => e.type === 'level_complete').length).padStart(11)}  ${String(ev.filter((e) => e.type === 'player_died').length).padStart(6)}`);
}
