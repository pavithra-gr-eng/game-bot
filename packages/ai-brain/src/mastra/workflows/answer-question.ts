import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { asAgent, callTool, brainDeps } from '../tools/context';
import { perceiveSituationTool } from '../tools/perception-tools';
import { consultLearning, consultMemory, consultRlPolicy, situationLead, type Intent } from './consult';
import {
  contextBlock,
  generateWithAgent,
  orchestrationSchema,
  llmConsultSchema,
  memoryConsultSchema,
  nearbySchema,
  rlConsultSchema,
  situationSchema,
  sourceEnum,
} from './shared';

const requestSchema = z.object({
  gameId: z.string(),
  sessionId: z.string().optional(),
  question: z.string().min(1),
  intent: z.string(),
  /** Ordered information sources the Super Agent decided to consult. */
  sourcePlan: z.array(z.enum(['rl_policy', 'memory', 'llm'])),
});

const perceivedSchema = requestSchema.extend({ situation: situationSchema, nearby: nearbySchema });
const withRlSchema = perceivedSchema.extend({ rl: rlConsultSchema });
const withMemorySchema = withRlSchema.extend({ memory: memoryConsultSchema });
const withLlmSchema = withMemorySchema.extend({ llm: llmConsultSchema });

export const answerOutputSchema = z.object({
  /** Which agent answered via the LLM, the subagents it delegated to and the tools they ran (LLM answers only). */
  orchestration: orchestrationSchema.optional(),
  answer: z.string(),
  source: sourceEnum,
  confidence: z.number(),
  uncertain: z.boolean(),
  intent: z.string(),
  decisions: z.array(z.object({ source: sourceEnum, consulted: z.boolean(), used: z.boolean(), reason: z.string() })),
  situation: situationSchema,
  recommendedAction: z
    .object({
      actionId: z.string(), label: z.string(), keys: z.array(z.string()), qValue: z.number(), margin: z.number(), visits: z.number(),
      verified: z.boolean(), verificationNotes: z.array(z.string()),
    })
    .optional(),
});

const perceiveStep = createStep({
  id: 'perceive-situation',
  description: 'Game Perception Agent observes the current game situation.',
  inputSchema: requestSchema,
  outputSchema: perceivedSchema,
  execute: async ({ inputData, requestContext }) => {
    const p = await asAgent(requestContext, 'perceptionAgent', 'Reading the latest game screenshot', () => callTool<any>(perceiveSituationTool, { gameId: inputData.gameId }, requestContext),
      (r) => r.situation.description);
    return { ...inputData, situation: p.situation, nearby: p.nearby };
  },
});

const rlStep = createStep({
  id: 'consult-rl-policy',
  description: 'Game Strategy Agent queries the policy learned from human play; Verification Agent validates the suggestion.',
  inputSchema: perceivedSchema,
  outputSchema: withRlSchema,
  execute: async ({ inputData, requestContext }) => {
    const rl = inputData.sourcePlan.includes('rl_policy')
      ? await consultRlPolicy(requestContext, inputData.gameId, inputData.situation)
      : { consulted: false, used: false, reason: 'RL policy is not relevant for this kind of question.' };
    return { ...inputData, rl };
  },
});

const memoryStep = createStep({
  id: 'consult-memory',
  description: 'Game Knowledge Agent retrieves game knowledge; for "what did you learn / why did I die" the RL Learning and Player Behaviour agents answer from recorded play.',
  inputSchema: withRlSchema,
  outputSchema: withMemorySchema,
  execute: async ({ inputData, requestContext }) => {
    const memory = inputData.sourcePlan.includes('memory')
      ? await consultMemory(requestContext, { gameId: inputData.gameId, intent: inputData.intent as Intent, question: inputData.question, situation: inputData.situation, nearby: inputData.nearby })
      : { consulted: false, sufficient: false, reason: 'Memory not in the plan.', confidence: 0, snippets: [] };
    return { ...inputData, memory };
  },
});

const llmStep = createStep({
  id: 'consult-llm',
  description: 'The Super Agent writes the answer with the chat model the Harness selected, from the live situation, the learned policy, game knowledge and what was learned from play.',
  inputSchema: withMemorySchema,
  outputSchema: withLlmSchema,
  execute: async ({ inputData: i, requestContext, mastra }) => {
    const d = brainDeps({ requestContext });
    if (!i.sourcePlan.includes('llm')) return { ...i, llm: { consulted: false, used: false, reason: 'LLM not in the plan.' } };
    if (!d.llm.enabled) return { ...i, llm: { consulted: false, used: false, reason: `LLM unavailable: ${d.llm.reason}` } };
    const manifest = d.game.getManifest(i.gameId);
    // What was learned from the player's own play on this level (unless the knowledge step already gathered it).
    const learned = i.intent === 'learned' || i.intent === 'why_died' ? [] : await consultLearning(requestContext, i.gameId, i.situation.levelId);
    const policy = i.rl.recommendation
      ? [`\nLEARNED POLICY SUGGESTS HERE: ${i.rl.recommendation.label} (${i.rl.recommendation.keys.join(' + ') || 'no key'})${i.rl.used ? '' : ` - not reliable yet: ${i.rl.reason}`}.`]
      : [];
    const prompt = [
      `Game: ${manifest.name}${manifest.isMock ? ' (development mock game)' : ''}. gameId: ${i.gameId}. Player question: "${i.question}"`,
      contextBlock(i.situation, i.memory.snippets, [...policy, ...(learned.length ? [`\nWHAT WAS LEARNED FROM WATCHING THE PLAYER:\n- ${learned.join('\n- ')}`] : [])]),
      'Answer the question for THIS situation in at most 3 short sentences. Prefer the facts above; if they do not answer it, say what you are unsure about.',
    ].join('\n\n');
    const r = await generateWithAgent(mastra, 'superAgent', prompt, requestContext, {
      task: 'chat', activity: 'Writing the answer', gameId: i.gameId,
      threadId: `${i.gameId}:${i.sessionId ?? 'default'}`,
      resourceId: `player:${i.gameId}`,
    });
    return {
      ...i,
      llm: r.text
        ? { consulted: true, used: true, reason: `Answered by the Super Agent (${r.model}).`, text: r.text, orchestration: r.orchestration }
        : { consulted: true, used: false, reason: `LLM failed: ${r.error}`, orchestration: r.orchestration },
    };
  },
});

const composeStep = createStep({
  id: 'compose-answer',
  description: 'Super Agent composes the final answer (LLM answer when available, else learned policy → knowledge → explicit uncertainty) and records it.',
  inputSchema: withLlmSchema,
  outputSchema: answerOutputSchema,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    let answer: string;
    let source: z.infer<typeof sourceEnum>;
    let confidence: number;
    if (i.llm.used && i.llm.text) {
      answer = i.llm.text;
      source = 'llm';
      confidence = i.rl.used ? Math.max(0.6, i.rl.recommendation?.confidence ?? 0.6) : i.memory.sufficient ? 0.7 : 0.5;
    } else if (i.rl.used && i.rl.recommendation) {
      const r = i.rl.recommendation;
      const lead = situationLead(i.situation);
      answer = `${lead ? lead + ' ' : ''}Best move according to the learned policy: ${r.label} (${r.keys.join(' + ') || 'no key'}).`;
      if (i.memory.snippets[0]) answer += `\nTip: ${i.memory.snippets[0]}`;
      source = 'rl_policy';
      confidence = r.confidence;
    } else if (i.memory.sufficient && i.memory.text) {
      // Situation-dependent questions lead with what is visible in the game right now.
      const situational = ['next_step', 'stuck', 'enemy', 'obstacle'].includes(i.intent) && i.situation.available && i.situation.screen === 'playing';
      answer = situational ? `${i.situation.description} (${i.situation.facts.filter((f) => /^(Level|Progress)/.test(f)).join(', ')})\n${i.memory.text}` : i.memory.text;
      source = 'memory';
      confidence = i.memory.confidence;
    } else {
      const known = i.situation.available && i.situation.facts.length ? ` What I can see: ${i.situation.facts.slice(0, 4).join(', ')}.` : '';
      const partial = i.memory.snippets[0] ? ` The closest thing I know: ${i.memory.snippets[0]}` : '';
      answer = `I'm not sure about that yet: nothing I learned from your play or know about the game answers it${d.llm.enabled ? '' : ', and no language model is configured'}.${known}${partial}`;
      source = 'uncertain';
      confidence = 0.1;
    }
    const decisions = [
      { source: 'rl_policy' as const, consulted: i.rl.consulted, used: source === 'rl_policy', reason: i.rl.reason },
      { source: 'memory' as const, consulted: i.memory.consulted, used: source === 'memory', reason: i.memory.reason },
      { source: 'llm' as const, consulted: i.llm.consulted, used: source === 'llm', reason: i.llm.reason },
    ];
    d.memory.recordQuestion({ gameId: i.gameId, sessionId: i.sessionId, question: i.question, intent: i.intent, answer, source, confidence });
    return {
      orchestration: i.llm.orchestration, answer, source, confidence, uncertain: source === 'uncertain' || confidence < 0.4, intent: i.intent, decisions, situation: i.situation,
      recommendedAction: i.rl.recommendation
        ? { ...i.rl.recommendation, verified: i.rl.verification?.verified ?? false, verificationNotes: i.rl.verification?.notes ?? [] }
        : undefined,
    };
  },
});

export const answerQuestionWorkflow = createWorkflow({
  id: 'answer-question',
  description: 'Answer a player question from the live screen, the policy learned from human play, game knowledge and the LLM.',
  inputSchema: requestSchema,
  outputSchema: answerOutputSchema,
})
  .then(perceiveStep)
  .then(rlStep)
  .then(memoryStep)
  .then(llmStep)
  .then(composeStep)
  .commit();
