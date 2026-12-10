import type { RequestContext } from '@mastra/core/request-context';
import type { z } from 'zod';
import { controlsSummary } from '../capabilities/knowledge';
import { describeStateFeatures } from '@gaa/reinforcement-learning';
import { parseKey } from '../capabilities/strategy';
import { brainDeps, callTool } from '../tools/context';
import { learnedStrategiesTool, recommendActionTool, trainingStatusTool, verifyActionTool } from '../tools/rl-tools';
import { searchKnowledgeTool } from '../tools/knowledge-tools';
import type { MemoryConsult, nearbySchema, RlConsult, situationSchema } from './shared';
import { TRAINING_STATUS_LABELS, type TrainingStatus } from '@gaa/shared';

type Situation = z.infer<typeof situationSchema>;
type Nearby = z.infer<typeof nearbySchema>;

export type Intent =
  | 'how_to_start'
  | 'controls'
  | 'next_step'
  | 'stuck'
  | 'enemy'
  | 'obstacle'
  | 'object_info'
  | 'level_info'
  | 'training_status'
  | 'general';

export const SITUATIONAL_INTENTS: Intent[] = ['next_step', 'stuck', 'enemy', 'obstacle', 'controls'];

/** Step 1 of the priority chain: the learned RL policy, verified before use. */
export async function consultRlPolicy(rc: RequestContext<any>, gameId: string, situation: Situation): Promise<RlConsult> {
  if (!situation.available || !situation.stateKey || !situation.levelId) {
    return { consulted: false, used: false, reason: 'No live game state to query the policy with.' };
  }
  if (situation.screen !== 'playing') {
    return { consulted: false, used: false, reason: `RL policy only applies during gameplay (screen: ${situation.screen}).` };
  }
  const rec = await callTool<any>(recommendActionTool, { gameId, levelId: situation.levelId, stateKey: situation.stateKey }, rc);
  if (!rec.available || !rec.reliable || !rec.actionId) return { consulted: true, used: false, reason: rec.reason };
  const ver = await callTool<any>(verifyActionTool, { gameId, levelId: situation.levelId, stateKey: situation.stateKey, actionId: rec.actionId }, rc);
  const recommendation = {
    actionId: rec.actionId, label: rec.label, keys: rec.keys ?? [], qValue: rec.qValue ?? 0, margin: rec.margin ?? 0, visits: rec.visits ?? 0, confidence: rec.confidence,
  };
  if (!ver.verified) {
    return { consulted: true, used: false, reason: `Policy suggestion rejected by verification: ${ver.notes.join(' ')}`, recommendation, verification: ver };
  }
  return { consulted: true, used: true, reason: rec.reason, recommendation, verification: { verified: true, notes: ver.notes } };
}

const INTENT_CATEGORIES: Partial<Record<Intent, string[]>> = {
  enemy: ['enemy', 'strategy', 'object'],
  obstacle: ['obstacle', 'strategy', 'object'],
  object_info: ['object', 'enemy', 'obstacle'],
  controls: ['control'],
  level_info: ['level', 'objective'],
};

/** Step 2: game knowledge and gameplay memory. */
export async function consultMemory(
  rc: RequestContext<any>,
  input: { gameId: string; intent: Intent; question: string; situation: Situation; nearby: Nearby },
): Promise<MemoryConsult> {
  const d = brainDeps({ requestContext: rc });
  const manifest = d.game.getManifest(input.gameId);
  const { situation, nearby, intent } = input;
  const snippets: string[] = [];

  // Intents fully answerable from adapter-provided knowledge.
  if (intent === 'how_to_start') {
    const k = d.memory.listKnowledge(input.gameId, { category: 'overview' }).find((x) => x.key === 'how-to-start');
    if (k) {
      const extra = situation.available && situation.screen === 'playing' ? ' (You are already playing.)' : '';
      return { consulted: true, sufficient: true, reason: 'Found "how to start" in game knowledge.', text: k.content + extra, confidence: k.confidence, snippets: [k.content] };
    }
  }
  if (intent === 'training_status') {
    const s = await callTool<any>(trainingStatusTool, { gameId: input.gameId }, rc);
    const lines = s.levels.map((l: any) => {
      const label = TRAINING_STATUS_LABELS[l.status as TrainingStatus] ?? l.status;
      const best = typeof l.bestSuccessRate === 'number' ? `, best evaluated success ${(l.bestSuccessRate * 100).toFixed(0)}%` : '';
      return `${l.name}: ${label}${best}. ${l.reason}`;
    });
    return { consulted: true, sufficient: true, reason: 'Training status from RL training records.', text: lines.join('\n'), confidence: 0.95, snippets: lines };
  }

  // Objects close ahead: what the game says about them.
  const close = nearby.filter((n) => n.direction !== 'behind' && Math.abs(n.dx) <= 4).slice(0, 3);
  for (const n of close) {
    const k = d.memory.listKnowledge(input.gameId).find((x) => x.key === `object:${n.type}`);
    if (k && !['collectible', 'checkpoint'].includes(n.kind)) snippets.push(`${k.title} ${Math.abs(n.dx) < 0.5 ? 'here' : `${Math.round(n.dx) <= 1 ? "1 tile" : `${Math.round(n.dx)} tiles`} ahead`}: ${k.content}`);
  }

  // Lexical search over this game's knowledge.
  const query = [input.question, ...situation.tags, ...close.map((n) => n.name)].join(' ');
  const categories = INTENT_CATEGORIES[intent];
  const found = await callTool<any>(searchKnowledgeTool, { gameId: input.gameId, query, categories, levelId: situation.levelId, limit: 3 }, rc);
  for (const item of found.items) {
    const s = `${item.title}: ${item.content}`;
    if (!snippets.some((x) => x.includes(item.content))) snippets.push(s);
  }

  // Learned failures for this exact situation (from human gameplay and training).
  if (situation.stateKey && situation.levelId) {
    const failures = await callTool<any>(learnedStrategiesTool, { gameId: input.gameId, levelId: situation.levelId, stateKey: situation.stateKey, outcome: 'failure' }, rc);
    for (const f of failures.strategies.slice(0, 1)) snippets.push(`From past gameplay: ${f.description} (seen ${f.count}×)`);
  }

  if (intent === 'controls') {
    snippets.push(`Controls: ${controlsSummary(manifest)}`);
    return { consulted: true, sufficient: true, reason: 'Controls come from the game adapter definition.', text: snippets.slice(0, 3).join('\n'), confidence: 0.9, snippets };
  }
  if (intent === 'level_info' && situation.levelId) {
    const lvl = d.memory.listKnowledge(input.gameId, { category: 'level' }).find((k) => k.levelId === situation.levelId);
    if (lvl) snippets.unshift(`${lvl.title}: ${lvl.content}`);
  }

  const strongSearch = found.topScore >= 1.0;
  const sufficient = close.length > 0 && snippets.length > 0 ? true : strongSearch && snippets.length > 0;
  const confidence = sufficient ? Math.min(0.85, 0.5 + found.topScore / 10 + (close.length ? 0.2 : 0)) : 0.2;
  return {
    consulted: true,
    sufficient,
    reason: sufficient
      ? `Found ${snippets.length} relevant memory entr${snippets.length === 1 ? 'y' : 'ies'}.`
      : snippets.length
        ? 'Memory results were only weakly related to the question.'
        : 'Nothing relevant in this game’s memory.',
    text: sufficient ? snippets.slice(0, 3).join('\n') : undefined,
    confidence,
    snippets,
  };
}

/** Short situational sentence for RL-backed answers. */
export function situationLead(situation: Situation): string {
  if (!situation.stateKey) return '';
  const facts = describeStateFeatures(parseKey(situation.stateKey)).filter((f) => !/^On the ground$/.test(f));
  return facts.length ? `${facts.join(', ')}.` : '';
}
