import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { callTool, brainDeps } from '../tools/context';
import { perceiveSituationTool } from '../tools/perception-tools';
import { consultMemory, consultRlPolicy, situationLead, type Intent } from './consult';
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
    const p = await callTool<any>(perceiveSituationTool, { gameId: inputData.gameId }, requestContext);
    return { ...inputData, situation: p.situation, nearby: p.nearby };
  },
});

const rlStep = createStep({
  id: 'consult-rl-policy',
  description: 'Game Strategy Agent queries the learned Q-policy; Verification Agent validates the suggestion.',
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
  description: 'Game Knowledge Agent retrieves game knowledge and gameplay memory.',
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
  description: 'If the RL policy did not answer: the Super Agent reasons with the LLM over the gathered memory and situation.',
  inputSchema: withMemorySchema,
  outputSchema: withLlmSchema,
  execute: async ({ inputData, requestContext, mastra }) => {
    const d = brainDeps({ requestContext });
    // The learned RL policy always has priority. Game memory alone answers only when no language model is configured;
    // with one, the Super Agent writes the answer from the memory and live-situation context (memory stays the fallback).
    if (inputData.rl.used || (inputData.memory.sufficient && !d.llm.enabled)) {
      return { ...inputData, llm: { consulted: false, used: false, reason: 'Not needed: a higher-priority source answered.' } };
    }
    if (!inputData.sourcePlan.includes('llm')) return { ...inputData, llm: { consulted: false, used: false, reason: 'LLM not in the plan.' } };
    if (!d.llm.enabled) return { ...inputData, llm: { consulted: false, used: false, reason: `LLM unavailable: ${d.llm.reason}` } };
    const manifest = d.game.getManifest(inputData.gameId);
    const prompt = [
      `Game: ${manifest.name}${manifest.isMock ? ' (development mock game)' : ''}. Player question: "${inputData.question}"`,
      contextBlock(inputData.situation, inputData.memory.snippets),
      'Use only the facts above about this game and the current situation; ignore facts that are not relevant to the question. Answer in at most 3 sentences. If the facts do not support an answer, say clearly that you are not sure.',
    ].join('\n\n');
    const r = await generateWithAgent(mastra, 'superAgent', prompt, requestContext, {
      gameId: inputData.gameId,
      threadId: `${inputData.gameId}:${inputData.sessionId ?? 'default'}`,
      resourceId: `player:${inputData.gameId}`,
    });
    return {
      ...inputData,
      llm: r.text
        ? { consulted: true, used: true, reason: `Answered by the Super Agent (${r.model}).`, text: r.text, orchestration: r.orchestration }
        : { consulted: true, used: false, reason: `LLM failed: ${r.error}`, orchestration: r.orchestration },
    };
  },
});

const composeStep = createStep({
  id: 'compose-answer',
  description: 'Super Agent composes the final answer following the source priority and records it in memory.',
  inputSchema: withLlmSchema,
  outputSchema: answerOutputSchema,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    let answer: string;
    let source: z.infer<typeof sourceEnum>;
    let confidence: number;
    if (i.rl.used && i.rl.recommendation) {
      const r = i.rl.recommendation;
      const lead = situationLead(i.situation);
      answer = `${lead ? lead + ' ' : ''}Best move according to the learned policy: ${r.label} (${r.keys.join(' + ') || 'no key'}).`;
      if (i.memory.snippets[0]) answer += `\nTip: ${i.memory.snippets[0]}`;
      source = 'rl_policy';
      confidence = r.confidence;
    } else if (i.llm.used && i.llm.text) {
      answer = i.llm.text;
      source = 'llm';
      confidence = 0.5;
    } else if (i.memory.sufficient && i.memory.text) {
      // Situation-dependent questions lead with what is visible in the game right now.
      const situational = ['next_step', 'stuck', 'enemy', 'obstacle'].includes(i.intent) && i.situation.available && i.situation.screen === 'playing';
      answer = situational ? `${i.situation.description} (${i.situation.facts.filter((f) => /^(Level|Progress)/.test(f)).join(', ')})\n${i.memory.text}` : i.memory.text;
      source = 'memory';
      confidence = i.memory.confidence;
    } else {
      const known = i.situation.available && i.situation.facts.length ? ` What I can see: ${i.situation.facts.slice(0, 4).join(', ')}.` : '';
      const partial = i.memory.snippets[0] ? ` The closest thing I know: ${i.memory.snippets[0]}` : '';
      answer = `I'm not sure about that yet: I have no reliable learned policy or game knowledge that answers it${d.llm.enabled ? '' : ', and no language model is configured'}.${known}${partial}`;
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
  description: 'Answer a player question using RL policy → game memory → LLM → explicit uncertainty.',
  inputSchema: requestSchema,
  outputSchema: answerOutputSchema,
})
  .then(perceiveStep)
  .then(rlStep)
  .then(memoryStep)
  .then(llmStep)
  .then(composeStep)
  .commit();
