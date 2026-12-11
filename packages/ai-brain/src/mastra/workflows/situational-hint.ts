import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { asAgent, brainDeps, callTool } from '../tools/context';
import { perceiveSituationTool } from '../tools/perception-tools';
import { showHintInGameTool } from '../tools/game-tools';
import { buddyHint } from '../../capabilities/buddy-hints';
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
  /** Fingerprint of the hint shown last (automatic hints: nothing new is shown when nothing changed). */
  previousFingerprint: z.string().optional(),
  /** Hint session: automatic hints are never repeated to the same session within the repeat window. */
  sessionId: z.string().optional(),
});

/** An automatic hint already shown within this window is not shown again (prevents A → B → A). */
/** Friendly openers with an emoji that fits the situation. */
export const OPENERS: Record<string, string[]> = {
  enemy: ['Whoa dude! 👾', 'Ohh, watch out! 😬', 'Heads up, buddy! 👀', 'Careful, pal! 🐧', 'Yikes, enemy ahead! 😮'],
  gap: ['Ohh careful! 🕳️', 'Whoa dude, mind the gap! 😲', 'Jump time, buddy! 🦘', 'Easy there, champ! 👣'],
  hazard: ['Yikes! ⚠️', 'Ouch, spiky stuff! 🌵', 'Careful, dude! 🔥', 'Watch your step, buddy! ⚠️'],
  coin: ['Ooh shiny! 🪙', 'Coins, dude! 💰', 'Grab them, buddy! ✨'],
  other: ['Hey buddy! 😊', 'Psst, dude! 🤫', 'Ohh nice! 👍', "You've got this! 💪"],
};
export function openerFor(subject?: string): string {
  const kind = /enemy/.test(subject ?? '') ? 'enemy' : /gap/.test(subject ?? '') ? 'gap' : /hazard/.test(subject ?? '') ? 'hazard' : /coin|collectible/.test(subject ?? '') ? 'coin' : 'other';
  const list = OPENERS[kind];
  return list[Math.floor(Math.random() * list.length)];
}
export const CONTINUOUS_REPEAT_WINDOW_MS = 120_000;
/** How long a hint stays on the game window. */
export const HINT_DISPLAY_MS = 4500;
const perceived = inputSchema.extend({ situation: situationSchema, nearby: nearbySchema });
const consulted = perceived.extend({ rl: rlConsultSchema, memory: memoryConsultSchema });
const draftSchema = z.object({ text: z.string(), source: sourceEnum, confidence: z.number(), subject: z.string().optional() });
const withDraft = consulted.extend({ llm: llmConsultSchema, draft: draftSchema.optional(), skip: z.boolean().optional() });

export const hintOutputSchema = z.object({
  hint: z.object({
    id: z.string(), text: z.string(), source: sourceEnum, confidence: z.number(), fingerprint: z.string(), situation: situationSchema, createdAt: z.string(),
  }),
  unchanged: z.boolean(),
  /** True when the hint was withheld because it was already shown recently (not only "same as displayed"). */
  suppressedRepeat: z.boolean().optional(),
  /** Whether the hint was shown on the game window. */
  delivered: z.boolean().optional(),
});

const perceiveStep = createStep({
  id: 'perceive-situation',
  description: 'Game Perception Agent reads the latest screenshot of the game window.',
  inputSchema,
  outputSchema: perceived,
  execute: async ({ inputData, requestContext }) => {
    const p = await asAgent(requestContext, 'perceptionAgent', 'Reading the latest game screenshot', () => callTool<any>(perceiveSituationTool, { gameId: inputData.gameId }, requestContext),
      (r) => r.situation.description);
    return { ...inputData, situation: p.situation, nearby: p.nearby };
  },
});

const consultStep = createStep({
  id: 'consult-policy-and-knowledge',
  description: 'Strategy Agent asks the policy learned from human play (checked by the Verification Agent); Knowledge Agent looks up what is ahead.',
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
  id: 'write-hint',
  description: 'Hint Agent writes one short friendly line for this moment with the hint model the Harness selected; without an LLM the line is composed from perception directly.',
  inputSchema: consulted,
  outputSchema: withDraft,
  execute: async ({ inputData: i, requestContext, mastra }) => {
    const d = brainDeps({ requestContext });
    const manifest = d.game.getManifest(i.gameId);
    const noLlm = { consulted: false, used: false, reason: 'Not needed.' };
    if (!i.situation.available) {
      return { ...i, llm: noLlm, draft: { text: `${openerFor()} Open SuperTux and jump into a level. I'll be right here with tips!`, source: 'memory' as const, confidence: 0.9, subject: 'not-running' } };
    }
    if (i.situation.screen && i.situation.screen !== 'playing') {
      const subject = `screen:${i.situation.screen}`;
      const text = i.situation.screen === 'level_complete'
        ? 'Woohoo, level complete! 🎉 Awesome job, dude!'
        : i.situation.screen === 'game_over'
          ? "Ohh no! 😵 Shake it off, dude, you'll nail it this time! 💪"
          : i.situation.facts.some((f) => /not recognised|not on screen|menu/i.test(f))
            ? `${openerFor()} Pick Start Game, walk Tux to a level dot and press Enter. I'll watch your back in there!`
            : `${openerFor()} Jump into a level and I'll watch your back! 🐧`;
      return { ...i, llm: noLlm, draft: { text, source: 'memory' as const, confidence: 0.8, subject } };
    }
    // What is ahead right now, as a friendly line; the subject (this enemy / this gap / progress stage) is what
    // automatic hints de-duplicate on, so the same thing is not announced twice.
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
    const rec = i.rl.used ? i.rl.recommendation : undefined;
    if (!buddy && i.kind === 'continuous') return { ...i, llm: noLlm, draft: undefined, skip: true }; // nothing new to say
    let fallback = buddy
      ? { text: rec ? `${buddy.text} I'd ${rec.label.toLowerCase()} (${rec.keys.join(' + ') || 'wait'}).` : buddy.text, source: rec ? 'rl_policy' as const : 'memory' as const, confidence: rec ? rec.confidence : 0.8, subject: buddy.subject }
      : rec
        ? { text: `${situationLead(i.situation)} Try: ${rec.label} (${rec.keys.join(' + ') || 'wait'}).`.trim(), source: 'rl_policy' as const, confidence: rec.confidence, subject: `rl:${rec.actionId}` }
        : i.memory.sufficient && i.memory.snippets[0]
          ? { text: i.memory.snippets[0], source: 'memory' as const, confidence: i.memory.confidence, subject: `memory:${i.memory.snippets[0].slice(0, 40)}` }
          : undefined;
    if (fallback && !/^(hey|heads up|careful|watch|ooh|nearly|woohoo)/i.test(fallback.text) && /enemy|hazard|gap/.test(fallback.subject ?? '')) fallback = { ...fallback, text: `${openerFor(fallback.subject)} ${fallback.text}` };
    if (!d.llm.enabled) return { ...i, llm: { consulted: false, used: false, reason: `LLM unavailable: ${d.llm.reason}` }, draft: fallback };
    // Automatic hints keep the player's chosen pace (1 s or 5 s): the buddy line composed from the current observation
    // is already specific and friendly, and an LLM rewrite (~2 s) would make hints lag behind the game. Get Hint
    // (manual) still goes through the Hint Agent.
    if (i.kind === 'continuous' && fallback) return { ...i, llm: { consulted: false, used: false, reason: 'Automatic hint: written from the current observation directly, to keep the selected pace.' }, draft: fallback };
    const recent = d.memory.listHints(i.gameId, 3).map((h) => h.text);
    const ahead = i.nearby.filter((n) => n.direction !== 'behind' && n.dx <= 12).slice(0, 5)
      .map((n) => `${n.name} (${n.kind}) ${n.direction === 'here' ? 'right here' : `${Math.max(1, Math.round(n.dx))} tiles ahead`}${n.dy < -1 ? ', above' : n.dy > 1 ? ', below' : ''}${n.howToHandle ? ` - ${n.howToHandle}` : ''}`);
    const prompt = [
      contextBlock(i.situation, i.memory.snippets.slice(0, 3), [
        ahead.length ? `\nAHEAD OF THE PLAYER:\n- ${ahead.join('\n- ')}` : '\nAHEAD OF THE PLAYER: nothing recognised.',
        rec ? `\nPOLICY LEARNED FROM THE PLAYER'S PLAY SUGGESTS: ${rec.label} (${rec.keys.join(' + ') || 'wait'}).` : '',
        fallback ? `\nDRAFT: ${fallback.text}` : '',
        recent.length ? `\nRECENT HINTS (do not repeat): ${recent.join(' | ')}` : '',
      ]),
      'Write the one hint line now.',
    ].join('\n\n');
    const r = await generateWithAgent(mastra, 'hintAgent', prompt, requestContext, { task: 'hint', activity: 'Writing the hint', gameId: i.gameId, maxSteps: 1 });
    const text = r.text?.replace(/^["'“]|["'”]$/g, '').split('\n')[0].trim();
    if (text) {
      return { ...i, llm: { consulted: true, used: true, reason: `Written by the Hint Agent (${r.model}).`, text, orchestration: r.orchestration }, draft: { text, source: 'llm' as const, confidence: fallback ? Math.max(0.6, fallback.confidence) : 0.5, subject: fallback?.subject } };
    }
    return { ...i, llm: { consulted: true, used: false, reason: `LLM failed: ${r.error}`, orchestration: r.orchestration }, draft: fallback };
  },
});

const deliverStep = createStep({
  id: 'deliver-hint',
  description: 'Hint Agent shows the hint on top of the game window (never taking focus); automatic hints show nothing when nothing changed.',
  inputSchema: withDraft,
  outputSchema: hintOutputSchema,
  execute: async ({ inputData: i, requestContext }) => {
    const d = brainDeps({ requestContext });
    let draft = i.draft;
    const createdAt = new Date().toISOString();
    if (!draft) {
      if (i.skip) {
        return { hint: { id: 'unchanged', text: '', source: 'memory' as const, confidence: 0, fingerprint: i.previousFingerprint ?? '', situation: i.situation, createdAt }, unchanged: true, suppressedRepeat: false, delivered: false };
      }
      draft = { text: "Nothing tricky in sight right now. Keep going, buddy!", source: 'uncertain', confidence: 0.2, subject: 'nothing' };
    }
    const fp = draft.subject ? fingerprint(i.gameId, i.situation.levelId, `subject:${draft.subject}`) : fingerprint(i.gameId, i.situation.levelId, draft.text);
    if (i.kind === 'continuous') {
      const same = i.previousFingerprint === fp;
      const recent = !same && d.memory.hintShownRecently(i.gameId, fp, { sessionId: i.sessionId, withinMs: CONTINUOUS_REPEAT_WINDOW_MS, kinds: ['continuous', 'manual'] });
      if (same || recent) {
        return { hint: { id: 'unchanged', text: draft.text, source: draft.source, confidence: draft.confidence, fingerprint: fp, situation: i.situation, createdAt }, unchanged: true, suppressedRepeat: recent, delivered: false };
      }
    }
    const rec = d.memory.recordHint({ gameId: i.gameId, levelId: i.situation.levelId, sessionId: i.sessionId, kind: i.kind, fingerprint: fp, text: draft.text, source: draft.source, confidence: draft.confidence });
    const shown = await asAgent(requestContext, 'hintAgent', 'Showing the hint on the game window',
      () => callTool<{ shown: boolean }>(showHintInGameTool, { gameId: i.gameId, text: draft!.text.slice(0, 160), durationMs: HINT_DISPLAY_MS }, requestContext),
      (r) => (r.shown ? 'shown on the game window' : 'game window not available'));
    return { hint: { id: rec.id, text: draft.text, source: draft.source, confidence: draft.confidence, fingerprint: fp, situation: i.situation, createdAt: rec.createdAt }, unchanged: false, delivered: shown.shown };
  },
});

export const situationalHintWorkflow = createWorkflow({
  id: 'situational-hint',
  description: 'Get Hint / automatic hints: fresh perception, learned policy and game knowledge → one friendly line on the game window.',
  inputSchema,
  outputSchema: hintOutputSchema,
})
  .then(perceiveStep)
  .then(consultStep)
  .then(draftStep)
  .then(deliverStep)
  .commit();
