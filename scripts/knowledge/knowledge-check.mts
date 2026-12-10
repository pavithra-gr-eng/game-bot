// Mastra Knowledge check: sync the per-game pages and run real SuperTux questions through Mastra's own
// knowledge_search tool (keyword + vector). No game is launched. Usage: npx tsx scripts/knowledge/knowledge-check.mts <dataDir>
import { GameAIHarness } from '@gaa/harness';
import { registryFromEnvironment } from '@gaa/game-integration';
import { gameScope } from '@gaa/ai-brain';

const dataDir = process.argv[2];
const h = new GameAIHarness({ dataDir, registry: registryFromEnvironment(), syncKnowledge: false }).init();
try {
  const t0 = Date.now();
  console.log('SYNC', JSON.stringify(await h.syncKnowledge()), `${Date.now() - t0} ms`);
  console.log('RESYNC (should be all unchanged)', JSON.stringify((await h.syncKnowledge(['supertux']))[0]));
  const search = async (gameId: string, query: string) => {
    const tools: any = h.brain.knowledge.createTools({ principals: [gameScope(gameId)], write: false, pinnedContext: false });
    const r = await tools.knowledge_search.execute({ query, limit: 4 }, {});
    return r;
  };
  for (const q of ['how do I deal with snowballs', 'which key makes Tux jump', 'what enemies are in The Journey Begins', 'spikes hurt me what should I do', 'first level objective']) {
    const r: any = await search('supertux', q);
    const hits = (r.results ?? r.hits ?? r.items ?? []).map((x: any) => `${x.ref ?? x.page?.ref ?? x.path}${x.match ? ' [' + x.match + ']' : ''}`);
    console.log(`\nQ (supertux): ${q}\n  -> ${hits.length ? hits.join('\n     ') : JSON.stringify(r).slice(0, 400)}`);
  }
  const iso: any = await search('mock-platformer', 'snowball smartball Tux');
  console.log('\nISOLATION mock-platformer scope searching SuperTux words ->', JSON.stringify(iso).slice(0, 300));
} finally {
  await h.shutdown();
}
