// Mastra Studio check: runs one real agent and one real workflow through the Studio server (http://localhost:4111)
// while a SuperTux window is open. The window is a separate, isolated stand-in SuperTux (own user dir, AI-driven
// here only to reach gameplay); the user's own game and settings are never touched.
// Usage: npx tsx scripts/supertux/studio-check.mts <workDir> [levelId]
import { rmSync } from 'node:fs';
import { buildManifest, controlDefinitions, detectSuperTux, readKeymap, SuperTuxData, SuperTuxTrainingInstance, windowsBridge } from '@gaa/game-integration';

const [work, level = 'welcome_antarctica'] = process.argv.slice(2);
const STUDIO = process.env.STUDIO_URL ?? 'http://localhost:4111';
const API = process.env.API_URL ?? 'http://localhost:4000';
const post = async (url: string, body: unknown) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${url} -> ${r.status} ${text.slice(0, 400)}`);
  return JSON.parse(text);
};

const install = detectSuperTux()!;
const data = new SuperTuxData(install.dataDir);
const km = readKeymap(install.userDataDir);
const manifest = buildManifest(data, controlDefinitions(km.keymap), { keymapSource: km.source });
const standIn = new SuperTuxTrainingInstance({ install, data, manifest, capabilities: {} as any, workDir: `${work}/standin`, instanceId: 'studio-standin', execution: { mode: 'frame-step' }, decisionSeconds: 0.1 });
try {
  await standIn.navigateMenu({ type: 'select_level', levelId: level }, 'ai');
  for (let i = 0; i < 12; i++) { const o = await standIn.performAction(i % 6 === 5 ? 'right_jump' : 'right', 'ai'); if (o.done) break; }
  const t = standIn.telemetry!;
  console.log(`STAND-IN pid ${standIn.processId}: truth Tux x ${(t.x / 32).toFixed(1)} y ${(t.y / 32).toFixed(1)} tiles`);

  // The level the player says they are playing, chosen in the web app; Studio reads it from data/live-context.json.
  await post(`${API}/api/games/supertux/level-context`, { levelId: level });

  // 1) Agent: the perception subagent, called through Studio's agent API (what Studio's chat sends).
  const t0 = Date.now();
  const agent = await post(`${STUDIO}/api/agents/game-perception-agent/generate`, {
    messages: [{ role: 'user', content: 'gameId: supertux. Use your tools to look at the game right now: which level is it, where is Tux and what is just ahead?' }],
  });
  const calls = (agent.steps ?? []).flatMap((s: any) => (s.toolCalls ?? []).map((c: any) => c.payload?.toolName ?? c.toolName));
  const results = (agent.steps ?? []).flatMap((s: any) => (s.toolResults ?? []).map((c: any) => c.payload?.result ?? c.result));
  const situation = results.find((r: any) => r?.situation)?.situation;
  console.log(`\nAGENT game-perception-agent (${Date.now() - t0} ms)\n  tools called: ${JSON.stringify(calls)}`);
  console.log(`  tool saw: ${JSON.stringify(situation ? { available: situation.available, level: situation.levelId, screen: situation.screen, facts: situation.facts.slice(0, 4) } : null)}`);
  console.log(`  answer: ${String(agent.text).replace(/\s+/g, ' ').slice(0, 500)}`);

  // 2) Workflow: situationalHint (what the companion's Get Hint button runs), started through Studio's workflow API.
  const t1 = Date.now();
  const run = await post(`${STUDIO}/api/workflows/situationalHint/create-run`, {});
  const wf = await post(`${STUDIO}/api/workflows/situationalHint/start-async?runId=${run.runId}`, { inputData: { gameId: 'supertux', kind: 'manual' } });
  console.log(`\nWORKFLOW situationalHint run ${run.runId} (${Date.now() - t1} ms): status ${wf.status}`);
  console.log(`  steps: ${Object.entries(wf.steps ?? {}).map(([k, v]: any) => `${k}=${v.status}`).join(', ')}`);
  console.log(`  result: ${JSON.stringify(wf.result ?? wf.error).slice(0, 700)}`);
} catch (e) {
  console.log('ERR', (e as Error).message);
} finally {
  await post(`${API}/api/games/supertux/level-context`, { levelId: null }).catch(() => undefined);
  await standIn.shutdown();
  windowsBridge().close();
  try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* ignore */ }
}
