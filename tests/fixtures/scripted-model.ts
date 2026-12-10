import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';

/**
 * Offline, deterministic language model for testing the Mastra orchestration (no network, no API key).
 * Each turn is decided by a script keyed on the calling agent's system prompt, so one model instance can
 * play the Super Agent and its subagents. Tool calls are real: Mastra executes the actual tools / subagents.
 */
export type ScriptTurn = { text: string } | { tool: string; input: Record<string, unknown> };
export type Script = (ctx: { system: string; toolResults: Array<{ toolName: string; output: unknown }>; calls: number }) => ScriptTurn;

export function scriptedModel(script: Script) {
  let calls = 0;
  const prompts: Array<{ system: string; toolNames: string[] }> = [];
  const model = new MastraLanguageModelV2Mock({
    provider: 'scripted',
    modelId: 'orchestration-test',
    doGenerate: async (opts: any) => {
      calls++;
      const system = (opts.prompt as any[]).filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
      const toolResults = (opts.prompt as any[])
        .filter((m) => m.role === 'tool')
        .flatMap((m) => m.content)
        .map((p: any) => ({ toolName: p.toolName, output: p.output?.value ?? p.output }));
      prompts.push({ system, toolNames: (opts.tools ?? []).map((t: any) => t.name) });
      const turn = script({ system, toolResults, calls });
      const content =
        'text' in turn
          ? [{ type: 'text', text: turn.text }]
          : [{ type: 'tool-call', toolCallId: `call-${calls}`, toolName: turn.tool, input: JSON.stringify(turn.input) }];
      return {
        content,
        finishReason: 'text' in turn ? 'stop' : 'tool-calls',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
        request: {},
        response: { id: `r${calls}`, modelId: 'orchestration-test', timestamp: new Date(0) },
      } as any;
    },
  });
  return { model, prompts, get calls() { return calls; } };
}
