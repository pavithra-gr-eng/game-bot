// Assistant check on a real SuperTux window (a separate, isolated SuperTux driven by an AI stand-in, NOT the user's game).
import { rmSync } from 'node:fs';
import { GameAIHarness } from '@gaa/harness';
import { AdapterRegistry, buildManifest, controlDefinitions, detectSuperTux, readKeymap, SuperTuxAdapter, SuperTuxData, SuperTuxTrainingInstance, windowsBridge } from '@gaa/game-integration';
const [work, level, steps] = process.argv.slice(2);
const install = detectSuperTux()!;
const data = new SuperTuxData(install.dataDir);
const km = readKeymap(install.userDataDir);
const manifest = buildManifest(data, controlDefinitions(km.keymap), { keymapSource: km.source });
const standIn = new SuperTuxTrainingInstance({ install, data, manifest, capabilities: {} as any, workDir: `${work}/standin`, instanceId: 'standin', execution: { mode: 'frame-step' }, decisionSeconds: 0.1 });
await standIn.navigateMenu({ type: 'select_level', levelId: level }, 'ai');
for (let i = 0; i < Number(steps ?? 20); i++) { const o = await standIn.performAction(i % 6 === 5 ? 'right_jump' : 'right', 'ai'); if (o.done) break; }
const reg = new AdapterRegistry();
reg.register({ gameId: 'supertux', adapterId: 'supertux', displayName: 'SuperTux', isMock: false, create: () => new SuperTuxAdapter({ install, attachPid: standIn.processId }) });
const h = new GameAIHarness({ dataDir: `${work}/data`, registry: reg }).init();
try {
  h.setLevelContext('supertux', level);
  await h.liveStatus('supertux');
  const t = standIn.telemetry!;
  console.log('TRUTH tux x', (t.x / 32).toFixed(1), 'tiles, y', (t.y / 32).toFixed(1));
  { const ad: any = h.games.get('supertux').adapter; for (let k = 0; k < 2; k++) { const o2 = await ad.observe(); const sc = ad.scene; console.log('DEBUG observe', o2.screen, 'win', JSON.stringify(ad.window ? { w: ad.window.width, h: ad.window.height, min: ad.window.minimized } : null), 'scene', JSON.stringify(sc ? { rec: sc.recognised, cam: sc.camera, tux: sc.tux, t: sc.timings } : null)); } }
  const hint = await h.hint('supertux', 'manual', undefined, 'check');
  console.log('\nGET HINT ->', JSON.stringify({ text: hint.hint.text, source: hint.hint.source, confidence: hint.hint.confidence }));
  const obs = h.games.get('supertux').lastObservation;
  console.log('OBSERVED', JSON.stringify({ screen: obs?.screen, level: obs?.levelId, player: obs?.player?.position, progress: obs?.progress, entities: obs?.entities.length }));
  for (const q of ['What is ahead of me right now?', 'How do I get past the next enemy?', 'Which level am I on and how far have I got?', 'What are the controls?']) {
    const r = await h.chat('supertux', q, 'check');
    console.log(`\nQ: ${q}\nA (${r.source}, ${Math.round(r.confidence * 100)}%): ${r.answer}\n   orchestration: ${JSON.stringify(r.orchestration ?? null)}`);
  }
  console.log('\nLLM:', h.brain.deps.llm.reason, '| live control granted:', h.permissions.isGranted('supertux'));
} catch (e) { console.log('ERR', (e as Error).stack); }
finally { await h.shutdown(); await standIn.shutdown(); windowsBridge().close(); try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} }
