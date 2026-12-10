// Live-game pipeline check on a real SuperTux window driven by an AI stand-in (NOT the user's game).
import { rmSync } from 'node:fs';
import { GameAIHarness } from '@gaa/harness';
import { AdapterRegistry, buildManifest, controlDefinitions, detectSuperTux, readKeymap, SuperTuxAdapter, SuperTuxData, SuperTuxTrainingInstance, windowsBridge } from '@gaa/game-integration';
const [work, level] = process.argv.slice(2);
const install = detectSuperTux()!;
const data = new SuperTuxData(install.dataDir);
const km = readKeymap(install.userDataDir);
const manifest = buildManifest(data, controlDefinitions(km.keymap), { keymapSource: km.source });
const standIn = new SuperTuxTrainingInstance({ install, data, manifest, capabilities: {} as any, workDir: `${work}/standin`, instanceId: 'standin', execution: { mode: 'frame-step' }, decisionSeconds: 0.1 });
const fg0 = await windowsBridge().foreground();
let o = await standIn.navigateMenu({ type: 'select_level', levelId: level }, 'ai');
const reg = new AdapterRegistry();
reg.register({ gameId: 'supertux', adapterId: 'supertux', displayName: 'SuperTux', isMock: false, create: () => new SuperTuxAdapter({ install, attachPid: standIn.processId }) });
const h = new GameAIHarness({ dataDir: `${work}/data`, registry: reg }).init();
const out: any = {};
try {
  h.setLevelContext('supertux', level);
  const st = await h.liveStatus('supertux');
  out.windowDetected = st.window.found; out.windowSize = st.window.bounds;
  await h.startPlay('supertux');
  const evCounts: Record<string, number> = {};
  h.games.get('supertux').adapter.onEvent((e: any) => { if (e.kind === 'game') evCounts[e.event.type] = (evCounts[e.event.type] ?? 0) + 1; });
  const frame = await h.frame('supertux');
  out.frame = frame ? `${frame.format} ${frame.width}x${frame.height}` : null;
  const errs: number[] = []; let samples = 0, playingObs = 0, entKinds: Record<string, number> = {};
  const truthDeaths0 = standIn.telemetry!.life; let liveDeaths = 0; const seenEvents = new Set<string>();
  const t0 = Date.now();
  let actions = 0;
  while (Date.now() - t0 < 60_000) {
    o = await standIn.performAction(actions % 7 === 3 ? 'run_right_jump' : 'run_right', 'ai'); actions++;
    if (o.done) { o = await standIn.navigateMenu({ type: 'restart' }, 'ai'); }
    await new Promise((r) => setTimeout(r, 250)); // frame-step: the game holds still while the observer looks
    const rt = h.games.get('supertux'); const ob = rt.lastObservation; const t = standIn.telemetry!;
    samples++;
    if (ob?.screen === 'playing') playingObs++;
    if (ob?.player) errs.push(Math.hypot(ob.player.position.x * 32 - t.x, ob.player.position.y * 32 - t.y));
    for (const e of ob?.entities ?? []) entKinds[e.kind] = (entKinds[e.kind] ?? 0) + 1;
    for (const e of ob?.events ?? []) seenEvents.add(e.type);
  }
  const session = h.observer.session('supertux');
  errs.sort((a, b) => a - b);
  Object.assign(out, {
    seconds: 60, aiActionsOnStandIn: actions, samples, playingObs, playerFound: errs.length,
    playerErrPx: { median: errs[Math.floor(errs.length / 2)]?.toFixed(1), p90: errs[Math.floor(errs.length * 0.9)]?.toFixed(1) },
    entityKindsSeen: entKinds, liveEvents: evCounts, truthDeaths: standIn.telemetry!.life - truthDeaths0, session,
    experiences: h.memory.experienceCounts('supertux'),
    foregroundUnchanged: (await windowsBridge().foreground()) === fg0,
  });
  await h.stopPlay('supertux');
} catch (e) { out.error = (e as Error).stack; }
finally { await h.shutdown(); await standIn.shutdown(); windowsBridge().close(); try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {} }
console.log(JSON.stringify(out, null, 1));
