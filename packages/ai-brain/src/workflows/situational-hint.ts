import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { brainDeps, callTool } from '../tools/context';
import { perceiveSituationTool } from '../tools/perception-tools';
import { buddyHint } from '../capabilities/buddy-hints';
import { consultMemory, consultRlPolicy, situationLead } from './consult';
import {
  contextBlock,
  fingerprint,
  generateWithAgent,
  llmConsultSchema,
  memoryConsultSchema,
  nearbySchema,
  rlConsultSchema,
  situationSchema,
  sourceEnum,
} from './shared';

const inputSchema = z.object({
  gameId: z.string(),
  kind: z.enum(['manual', 'continuous']),
  /** Fingerprint of the hint currently displayed (continuous mode dedupe). */
  previousFingerprint: z.string().optional(),
  /** Chat/UI session: continuous hints are never repeated to the same session within the repeat window. */
  sessionId: z.string().optional(),
});

/** A continuous hint already shown within this window is not shown again (prevents A → B → A). */
export const CONTINUOUS_REPEAT_WINDOW_MS = 120_000;
const perceived = inputSchema.extend({ situation: situationSchema, nearby: nearbySchema });
const consulted = perceived.extend({ rl: rlConsultSchema, memory: memoryConsultSchema });
const withLlm = consulted.extend({ llm: llmConsultSchema, draft: z.object({ text: z.string(), source: sourceEnum, confidence: z.number(), subject: z.string().optional() }).optional() });

export const hintOutputSchema = z.object({
  hint: z.object({
    id: z.string(), text: z.string(), source: sourceEnum, confidence: z.number(), fingerprint: z.string(), situation: situationSchema, createdAt: z.string(),
  }),
  unchanged: z.boolean(),
  /** True when the hint was withheld because it was already shown recently (not only "same as displayed"). */
  suppressedRepeat: z.boolean().optional(),
});

const perceiveStep = createStep({
  id: 'perceive-situation',
  inputSchema,
  outputSchema: perceived,
  execute: async ({ inputData, requestContext }) => {
    const p = await callTool<any>(perceiveSituationTool, { gameId: inputData.gameId }, requestContext);
    return { ...inputData, situation: p.situation, nearby: p.nearby };
  },
});

const consultStep = createStep({
  id: 'consult-rl-and-memory',
  description: 'Hint Agent consults the RL policy first (verified), then game memory.',
  inputSchema: perceived,
  outputSchema: consulted,
  execute: async ({ inputData, requestContext }) => {
    const rl = await consultRlPolicy(requestContext, inputData.gameId, inputData.situation);
    const memory = await consultMemory(requestContext, {
      gameId: inputData.gameId,
      intent: inputData.situation.screen && inputData.situation.screen !== 'playing' ? 'how_to_start' : 'next_step',
      question: 'what should I do next here',
      situation: inputData.situation,
      nearby: inputData.nearby,
    });
    return { ...inputData, rl, memory };
  },
});

const draftStep = createStep({
  id: 'draft-hint',
  description: 'Draft the hint from the highest-priority source; use the Hint Agent (LLM) only as a fallback.',
  inputSchema: consulted,
  outputSchema: withLlm,
  execute: async ({ inputData: i, requestContext, mastra }) => {
    const d = brainDeps({ requestContext });
    const manifest = d.game.getManifest(i.gameId);
    const notNeeded = { consulted: false, used: false, reason: 'Not needed: a higher-priority source produced the hint.' };
    if (!i.situation.available) {
      const start = d.memory.listKnowledge(i.gameId, { category: 'overview' }).find((k) => k.key === 'how-to-start');
      return { ...i, llm: notNeeded, draft: start ? { text: `Start the game first. ${start.content}`, source: 'memory' as const, confidence: 0.9 } : undefined };
    }
    if (i.situation.screen && i.situation.screen !== 'playing') {
      const menuControls = manifest.controls.filter((c) => c.category === 'menu' || c.category === 'system').map((c) => `${c.label}: ${c.meaning}`);
      const text = i.situation.screen === 'level_complete' ? `Level complete! ${menuControls.find((m) => /next level/i.test(m)) ?? menuControls[0] ?? ''}` : i.memory.text ?? menuControls.join('; ');
      return { ...i, llm: notNeeded, draft: { text, source: 'memory' as const, confidence: 0.85 } };
    }
    // In gameplay: a friendly, specific "gaming buddy" hint about what is ahead right now. Dedupe is by subject
    // (this enemy / this gap / this progress stage), so automatic hints never repeat the same thing.
    const level = manifest.levels.find((l) => l.id === i.situation.levelId);
    const progressFact = i.situation.facts.find((f) => /^Progress: \d+%/.test(f));
    const progress = progressFact ? Number(progressFact.match(/(\d+)%/)![1]) / 100 : undefined;
    const subjectFp = (subject: string) => fingerprint(i.gameId, i.situation.levelId, `subject:${subject}`);
    const buddy = buddyHint(i.nearby, {
      progress, levelName: level?.name, variant: Math.floor(Date.now() / 1000),
      isShown: i.kind === 'continuous'
        ? (subject) => i.previousFingerprint === subjectFp(subject) || d.memory.hintShownRecently(i.gameId, subjectFp(subject), { sessionId: i.sessionId, withinMs: CONTINUOUS_REPEAT_WINDOW_MS, kinds: ['continuous', 'manual'] })
        : undefined,
    });
    if (buddy) {
      const r = i.rl.used ? i.rl.recommendation : undefined;
      const text = r ? `${buddy.text} (My pick: ${r.label}, ${r.keys.join(' + ') || 'wait'}.)` : buddy.text;
      return { ...i, llm: notNeeded, draft: { text, source: r ? 'rl_policy' as const : 'memory' as const, confidence: r ? r.confidence : 0.8, subject: buddy.subject } };
    }
    if (i.rl.used && i.rl.recommendation) {
      const r = i.rl.recommendation;
      const lead = situationLead(i.situation);
      return { ...i, llm: notNeeded, draft: { text: `${lead ? lead + ' ' : ''}Try: ${r.label} (${r.keys.join(' + ') || 'wait'}).`, source: 'rl_policy' as const, confidence: r.confidence } };
    }
    if (i.memory.sufficient && i.memory.snippets[0]) {
      return { ...i, llm: notNeeded, draft: { text: i.memory.snippets[0], source: 'memory' as const, confidence: i.memory.confidence } };
    }
    if (d.llm.enabled) {
      const recent = d.memory.listHints(i.gameId, 3).map((h) => h.text);
      const prompt = [contextBlock(i.situation, i.memory.snippets, recent.length ? [`\nRECENT HINTS (do not repeat): ${recent.join(' | ')}`] : []), 'Give one short hint for this exact moment.'].join('\n\n');
      const r = await generateWithAgent(mastra, 'hintAgent', prompt, requestContext, { gameId: i.gameId, maxSteps: 3 });
      if (r.text) return { ...i, llm: { consulted: true, used: true, reason: `Generated by the Hint Agent (${r.model}).`, text: r.text, orchestration: r.orchestration }, draft: { text: r.text, source: 'llm' as const, confidence: 0.45 } };
      return { ...i, llm: { consulted: true, used: false, reason: `LLM failed: ${r.error}`, orchestration: r.orchestration }, draft: undefined };
    }
    return { ...i, llm: { consulted: false, used: false, reason: `LLM unavailable: ${d.llm.reason}` }, draft: undefined };
  },
});

const finalizeStep = createStep({
  id: 'finalize-hint',
  description: 'Fallback to the level objective or explicit uncertainty, dedupe against the displayed hint, and record it.',
  inputSchema: withLlm,
  outputSchema: hintOutputSchema,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    let draft = i.draft;
    if (!draft) {
      const level = i.situation.levelId ? d.game.getManifest(i.gameId).levels.find((l) => l.id === i.situation.levelId) : undefined;
      draft = level
        ? { text: `No specific advice for this spot yet (no trained policy or memory for it). Level objective: ${level.objective}`, source: 'uncertain', confidence: 0.2 }
        : { text: 'I am not sure what to suggest here yet: no trained policy or relevant memory for this situation.', source: 'uncertain', confidence: 0.1 };
    }
    const fp = draft.subject ? fingerprint(i.gameId, i.situation.levelId, `subject:${draft.subject}`) : fingerprint(i.gameId, i.situation.levelId, draft.text);
    const createdAt = new Date().toISOString();
    if (i.kind === 'continuous') {
      const same = i.previousFingerprint === fp;
      const recent = !same && d.memory.hintShownRecently(i.gameId, fp, { sessionId: i.sessionId, withinMs: CONTINUOUS_REPEAT_WINDOW_MS, kinds: ['continuous', 'manual'] });
      if (same || recent) {
        return { hint: { id: 'unchanged', text: draft.text, source: draft.source, confidence: draft.confidence, fingerprint: fp, situation: i.situation, createdAt }, unchanged: true, suppressedRepeat: recent };
      }
    }
    const rec = d.memory.recordHint({ gameId: i.gameId, levelId: i.situation.levelId, sessionId: i.sessionId, kind: i.kind, fingerprint: fp, text: draft.text, source: draft.source, confidence: draft.confidence });
    return { hint: { id: rec.id, text: draft.text, source: draft.source, confidence: draft.confidence, fingerprint: fp, situation: i.situation, createdAt: rec.createdAt }, unchanged: false };
  },
});

export const situationalHintWorkflow = createWorkflow({
  id: 'situational-hint',
  description: 'Generate a hint for the current game situation (manual or continuous).',
  inputSchema,
  outputSchema: hintOutputSchema,
})
  .then(perceiveStep)
  .then(consultStep)
  .then(draftStep)
  .then(finalizeStep)
  .commit();
