/**
 * Step the isolated test instance through a key script and capture frames (menu / navigation probing).
 *   npx tsx scripts/supertux/isolated/probe.mts "wait:4000 cap enter wait:800 cap down cap"
 * Tokens: wait:<ms>, cap (capture), hold:<key>:<ms>, or a key name (left right up down space ctrl enter escape).
 */
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { detectSuperTux } from '@gaa/game-integration';
import { offscreen, prepareTestUserdir, setTestPids, TEST_DIR, TEST_USERDIR, TestDriver, VK } from './driver.mts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const install = detectSuperTux()!;
const out = join(TEST_DIR, 'probe');
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
prepareTestUserdir(); // config only; profile saves are kept
const d = new TestDriver();
const pos = offscreen();
const { pid } = await d.launch(install.exe, `--userdir "${TEST_USERDIR}" --disable-sound --disable-music -w -g 1280x720`, dirname(install.exe), pos.x, pos.y);
setTestPids([pid]);
let n = 0;
try {
  for (const tok of (process.argv.slice(2).find((a) => !a.startsWith('--')) ?? '').split(/\s+/).filter(Boolean)) {
    const [k, a, b] = tok.split(':');
    if (k === 'wait') await sleep(Number(a));
    else if (k === 'cap') { await d.capture(join(out, `${String(n).padStart(2, '0')}.png`)); console.log(`captured ${n}`); n++; }
    else if (k === 'hold') { const vk = (VK as any)[a]; await d.keys([vk]); await sleep(Number(b)); await d.keys([], [vk]); }
    else { const vk = (VK as any)[k]; await d.keys([vk]); await sleep(80); await d.keys([], [vk]); await sleep(300); }
  }
  console.log(JSON.stringify(await d.safety()));
} finally {
  await d.kill(); setTestPids([]);
}
