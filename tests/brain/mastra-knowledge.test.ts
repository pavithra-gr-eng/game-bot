import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdapterRegistry, mockPlatformerFactory } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';
import { gameScope, hashedEmbedding } from '@gaa/ai-brain';
import { CORRIDOR_ID, corridorFactory } from '../fixtures/corridor-adapter';
import { LLM_OFF } from '../fixtures/helpers';

const MOCK = 'mock-platformer';
const dir = mkdtempSync(join(tmpdir(), 'gaa-knowledge-'));

describe('Mastra Knowledge: per-game pages from the knowledge base, searchable, kept apart per game', () => {
  let h: GameAIHarness;
  beforeAll(() => {
    const registry = new AdapterRegistry();
    registry.register(mockPlatformerFactory);
    registry.register(corridorFactory);
    h = new GameAIHarness({ dataDir: dir, registry, llm: LLM_OFF, syncKnowledge: false }).init();
  });
  afterAll(async () => {
    await h.shutdown();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows may hold the files */ }
  });
  const search = async (gameId: string, query: string) => {
    const tools: any = h.brain.knowledge.createTools({ principals: [gameScope(gameId)], write: false, pinnedContext: false });
    const r = await tools.knowledge_search.execute({ query, limit: 5 }, {});
    return (r.results as any[]).map((x) => x.page?.ref ?? x.note?.pageRef ?? '');
  };

  it('writes the game documentation, controls, objects and levels as pages; a re-sync changes nothing', async () => {
    const [mock] = await h.syncKnowledge([MOCK]);
    expect(mock.pages).toBeGreaterThan(10);
    expect(mock.created).toBe(mock.pages);
    const [again] = await h.syncKnowledge([MOCK]);
    expect(again.unchanged).toBe(again.pages);
  });

  it("finds the right page for a real question through Mastra's knowledge_search", async () => {
    const refs = await search(MOCK, 'how do I deal with the walker enemy');
    expect(refs.slice(0, 3).some((r) => /#enemies\/walker/.test(r))).toBe(true);
    expect((await search(MOCK, 'which key jumps')).some((r) => r === `${gameScope(MOCK)}#guide/controls`)).toBe(true);
  });

  it("never returns one game's pages to another game's run", async () => {
    await h.syncKnowledge([CORRIDOR_ID]);
    const refs = await search(CORRIDOR_ID, 'walker enemy meadow run coins');
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((r) => r.startsWith(`${gameScope(CORRIDOR_ID)}#`))).toBe(true);
  });

  it('the offline embedder is deterministic and normalised', () => {
    const a = hashedEmbedding('stomp the snowball');
    expect(a).toEqual(hashedEmbedding('stomp the snowball'));
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
  });
});
