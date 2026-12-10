import { afterAll, describe, expect, it } from 'vitest';
import { createTool } from '@mastra/core/tools';
import { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import { AdapterRegistry, mockPlatformerFactory } from '@gaa/game-integration';
import { GameAIHarness } from '@gaa/harness';
import { ORCHESTRATION_TRACE_KEY, newTrace, tracedTools } from '@gaa/ai-brain';
import { scriptedModel } from '../fixtures/scripted-model';

const G = 'mock-platformer';

function harnessWith(model: unknown) {
  const registry = new AdapterRegistry();
  registry.register(mockPlatformerFactory);
  return new GameAIHarness({ inMemory: true, registry, llm: { enabled: true, model: model as any, reason: 'scripted test model', timeoutMs: 20_000 } }).init();
}

describe('Mastra Super Agent → subagent orchestration (scripted model, offline)', () => {
  const s = scriptedModel(({ system, toolResults: all }) => {
    if (system.startsWith('You are the Super Agent')) {
      const toolResults = all.filter((t) => t.toolName === 'agent-perceptionAgent');
      if (!toolResults.length) return { tool: 'agent-perceptionAgent', input: { prompt: `Describe the situation in game ${G}.` } };
      return { text: `Based on the perception agent: ${JSON.stringify(toolResults[0].output).slice(0, 80)}` };
    }
    if (system.startsWith('You are the Game Perception Agent')) {
      const toolResults = all.filter((t) => t.toolName === 'perceive-situation');
      if (!toolResults.length) return { tool: 'perceive-situation', input: { gameId: G } };
      const out: any = toolResults[0].output;
      return { text: `Situation: ${out?.situation?.description ?? 'unknown'}` };
    }
    return { text: 'unexpected agent' };
  });
  const h = harnessWith(s.model);
  afterAll(() => h.shutdown());

  it('delegates from the Super Agent to a subagent which runs its real tool with Harness dependencies', async () => {
    const r = await h.chat(G, 'zzqx florbo wibble');
    expect(r.source).toBe('llm');
    expect(r.answer).toMatch(/^Based on the perception agent: "Situation: /);
    expect(r.orchestration?.agent).toBe('superAgent');
    expect(r.orchestration?.delegations.map((d) => d.agent)).toEqual(['perceptionAgent']);
    expect(r.orchestration?.delegations[0].success).toBe(true);
    expect(r.orchestration?.toolsUsed).toEqual([{ agent: 'perceptionAgent', tool: 'perceive-situation', ok: true }]);
    // The Super Agent was offered every subagent as a delegation tool.
    const superPrompt = s.prompts.find((p) => p.system.startsWith('You are the Super Agent'))!;
    for (const k of ['perceptionAgent', 'knowledgeAgent', 'rlTrainingAgent', 'strategyAgent', 'playerBehaviourAgent', 'hintAgent', 'verificationAgent']) {
      expect(superPrompt.toolNames).toContain(`agent-${k}`);
    }
  });

  it('with a model configured, asks the Super Agent even when memory has a match (memory is the fallback)', async () => {
    const before = s.calls;
    await h.chat(G, 'How do I start the game?');
    expect(s.calls).toBeGreaterThan(before);
  });

  it('reports the Brain as using the configured model with Mastra Studio disconnected', () => {
    const st = h.brain.status();
    expect(st.studioConnected).toBe(false);
    expect(st.superAgent.llm.model).toBe('scripted/orchestration-test');
  });
});

describe('Agent tool tracing and live-control guard', () => {
  it('records tool use per agent and strips allowLiveControl from agent-issued tool calls', async () => {
    let seen: any;
    const probe = createTool({ id: 'probe', description: 'probe', inputSchema: z.object({ allowLiveControl: z.boolean().optional(), x: z.number() }), execute: async (i: any) => { seen = i; return { ok: true }; } });
    const { probe: traced } = tracedTools('rlTrainingAgent', { probe });
    const rc = new RequestContext();
    const trace = newTrace('superAgent');
    rc.set(ORCHESTRATION_TRACE_KEY, trace);
    await (traced as any).execute({ allowLiveControl: true, x: 1 }, { requestContext: rc });
    expect(seen).toEqual({ allowLiveControl: false, x: 1 });
    expect(trace.toolsUsed).toEqual([{ agent: 'rlTrainingAgent', tool: 'probe', ok: true }]);
  });
});
