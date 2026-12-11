import type { RequestContext } from '@mastra/core/request-context';
import type { z } from 'zod';
import { controlsSummary } from '../../capabilities/knowledge';
import { describeStateFeatures } from '@gaa/reinforcement-learning';
import { parseKey } from '../../capabilities/strategy';
import type { Intent } from '../../orchestration/intent';
import { asAgent, brainDeps, callTool } from '../tools/context';
import { learnedStrategiesTool, learningStatusTool, policyInsightsTool, recommendActionTool, verifyActionTool } from '../tools/rl-tools';
import { searchKnowledgeTool } from '../tools/knowledge-tools';
import { playerProfileTool } from '../tools/player-tools';
import type { MemoryConsult, nearbySchema, RlConsult, situationSchema } from './shared';

export type { Intent };
type Situation = z.infer<typeof situationSchema>;
type Nearby = z.infer<typeof nearbySchema>;

export const SITUATIONAL_INTENTS: Intent[] = ['next_step', 'stuck', 'enemy', 'obstacle', 'controls'];

/** Step 1 of the priority chain: the policy learned from human play (Strategy Agent), checked by the Verification Agent. */
export async function consultRlPolicy(rc: RequestContext<any>, gameId: string, situation: Situation): Promise<RlConsult> {
  if (!situation.available || !situation.stateKey || !situation.levelId) {
    return { consulted: false, used: false, reason: 'No live game state to query the policy with.' };
  }
  if (situation.screen !== 'playing') {
    return { consulted: false, used: false, reason: `The learned policy only applies during gameplay (screen: ${situation.screen}).` };
  }
  const rec = await asAgent(rc, 'strategyAgent', 'Asking the policy learned from your play for the best move here',
    () => callTool<any>(recommendActionTool, { gameId, levelId: situation.levelId, stateKey: situation.stateKey }, rc),
    (r) => (r.actionId ? `${r.label} (${r.reliable ? 'reliable' : 'not reliable yet'})` : r.reason));
  if (!rec.available || !rec.reliable || !rec.actionId) return { consulted: true, used: false, reason: rec.reason };
  const ver = await asAgent(rc, 'verificationAgent', `Checking "${rec.label}" against recorded deaths`,
    () => callTool<any>(verifyActionTool, { gameId, levelId: situation.levelId, stateKey: situation.stateKey, actionId: rec.actionId }, rc),
    (v) => (v.verified ? 'verified' : `rejected: ${v.notes.join(' ')}`));
  const recommendation = {
    actionId: rec.actionId, label: rec.label, keys: rec.keys ?? [], qValue: rec.qValue ?? 0, margin: rec.margin ?? 0, visits: rec.visits ?? 0, confidence: rec.confidence,
  };
  if (!ver.verified) {
    return { consulted: true, used: false, reason: `Policy suggestion rejected by verification: ${ver.notes.join(' ')}`, recommendation, verification: ver };
  }
  return { consulted: true, used: true, reason: rec.reason, recommendation, verification: { verified: true, notes: ver.notes } };
}

/**
 * What was learned from watching the player (RL Learning Agent + Player Behaviour Agent): learned states, deaths
 * and their causes on this level, and what the policy does in typical situations. Plain sentences for the LLM / answer.
 */
export async function consultLearning(rc: RequestContext<any>, gameId: string, levelId: string | undefined, opts: { deaths?: boolean } = {}): Promise<string[]> {
  const lines: string[] = [];
  const d = brainDeps({ requestContext: rc });
  const status = await asAgent(rc, 'rlLearningAgent', 'Reading what was learned from your play', () => callTool<any>(learningStatusTool, { gameId, levelId }, rc),
    (r) => `${r.levels.length} level(s) with learning data`);
  for (const l of status.levels.slice(0, levelId ? 1 : 4)) {
    if (!l.humanTransitions) { lines.push(`Learned from your play on ${l.name}: nothing yet.`); continue; }
    lines.push(`Learned from your play on ${l.name}: ${l.humanTransitions} moves observed, ${l.states} situations learned, ${l.deaths} death(s), ${l.completions} completion(s).`);
  }
  if (levelId) {
    const insights = await asAgent(rc, 'rlLearningAgent', 'Summarising the learned policy for this level', () => callTool<any>(policyInsightsTool, { gameId, levelId }, rc),
      (r) => `${r.insights.length} learned behaviours`);
    for (const i of insights.insights.slice(0, 3)) lines.push(`Learned behaviour: ${i.situation} → ${i.label} (${i.keys.join(' + ') || 'wait'}), seen ${i.visits}×.`);
    const objects = d.memory.listEntityKnowledge(gameId, levelId).filter((e) => e.deathsCaused > 0).slice(0, 3);
    for (const o of objects) lines.push(`${o.entityType} caused ${o.deathsCaused} of your deaths on this level.`);
  }
  if (opts.deaths) {
    const profile = await asAgent(rc, 'playerBehaviourAgent', 'Looking at your recorded deaths and their causes', () => callTool<any>(playerProfileTool, { gameId }, rc),
      (p) => `${p.totalDeaths} deaths recorded`);
    const causes = profile.deathCauses.filter((c: any) => !levelId || c.levelId === levelId).slice(0, 3);
    if (causes.length) lines.push(`Your recorded deaths${levelId ? ' on this level' : ''}: ${causes.map((c: any) => `${c.cause} (${c.count}×)`).join(', ')}.`);
    const recent = d.memory.recentGameplayEvents(gameId, 60).filter((e) => e.type === 'player_died' && (!levelId || e.levelId === levelId)).slice(0, 1);
    if (recent[0]) lines.push(`Your last death: ${recent[0].cause ?? 'unknown cause'}${recent[0].entityType ? ` (${recent[0].entityType})` : ''}${typeof recent[0].x === 'number' ? ` at x≈${Math.round(recent[0].x)}` : ''}, ${agoText(recent[0].createdAt)}.`);
    else lines.push('No death has been recorded yet in this session data.');
  }
  if (!lines.length) {
    lines.push(levelId
      ? 'Nothing learned on this level yet: play it and I learn from every move you make.'
      : 'Nothing learned from your play yet. Start a level and play: I learn from every move you make, and it is saved between sessions.');
  }
  return lines;
}

function agoText(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso.endsWith('Z') ? iso : `${iso}Z`)) / 1000));
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

const INTENT_CATEGORIES: Partial<Record<Intent, string[]>> = {
  enemy: ['enemy', 'strategy', 'object'],
  obstacle: ['obstacle', 'strategy', 'object'],
  object_info: ['object', 'enemy', 'obstacle'],
  controls: ['control'],
  level_info: ['level', 'objective'],
};

/** Step 2: game knowledge (Knowledge Agent) plus, for some questions, what was learned from play. */
export async function consultMemory(
  rc: RequestContext<any>,
  input: { gameId: string; intent: Intent; question: string; situation: Situation; nearby: Nearby },
): Promise<MemoryConsult> {
  const d = brainDeps({ requestContext: rc });
  const manifest = d.game.getManifest(input.gameId);
  const { situation, nearby, intent } = input;
  const snippets: string[] = [];

  if (intent === 'how_to_start') {
    const k = d.memory.listKnowledge(input.gameId, { category: 'overview' }).find((x) => x.key === 'how-to-start');
    if (k) {
      const extra = situation.available && situation.screen === 'playing' ? ' (You are already playing.)' : '';
      return { consulted: true, sufficient: true, reason: 'Found "how to start" in game knowledge.', text: k.content + extra, confidence: k.confidence, snippets: [k.content] };
    }
  }
  if (intent === 'learned' || intent === 'why_died') {
    const lines = await consultLearning(rc, input.gameId, situation.levelId, { deaths: intent === 'why_died' });
    return { consulted: true, sufficient: lines.length > 0, reason: 'What was learned from your recorded gameplay.', text: lines.join('\n'), confidence: 0.85, snippets: lines };
  }

  return asAgent(rc, 'knowledgeAgent', `Looking up game knowledge for "${input.question.slice(0, 50)}"`, async () => {
    // Objects close ahead: what the game says about them.
    const close = nearby.filter((n) => n.direction !== 'behind' && Math.abs(n.dx) <= 6).slice(0, 3);
    for (const n of close) {
      const k = d.memory.listKnowledge(input.gameId).find((x) => x.key === `object:${n.type}`);
      if (k && !['collectible', 'checkpoint'].includes(n.kind)) snippets.push(`${k.title} ${Math.abs(n.dx) < 0.5 ? 'here' : `${Math.round(n.dx) <= 1 ? '1 tile' : `${Math.round(n.dx)} tiles`} ahead`}: ${k.content}`);
    }

    const query = [input.question, ...situation.tags, ...close.map((n) => n.name)].join(' ');
    const categories = INTENT_CATEGORIES[intent];
    const found = await callTool<any>(searchKnowledgeTool, { gameId: input.gameId, query, categories, levelId: situation.levelId, limit: 3 }, rc);
    for (const item of found.items) {
      const s = `${item.title}: ${item.content}`;
      if (!snippets.some((x) => x.includes(item.content))) snippets.push(s);
    }

    // Learned failures for this exact situation (from the player's gameplay).
    if (situation.stateKey && situation.levelId) {
      const failures = await callTool<any>(learnedStrategiesTool, { gameId: input.gameId, levelId: situation.levelId, stateKey: situation.stateKey, outcome: 'failure' }, rc);
      for (const f of failures.strategies.slice(0, 1)) snippets.push(`From your past play here: ${f.description} (seen ${f.count}×)`);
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
        ? `Found ${snippets.length} relevant knowledge entr${snippets.length === 1 ? 'y' : 'ies'}.`
        : snippets.length ? 'Knowledge results were only weakly related to the question.' : 'Nothing relevant in this game’s knowledge.',
      text: sufficient ? snippets.slice(0, 3).join('\n') : undefined,
      confidence,
      snippets,
    } as MemoryConsult;
  }, (r) => r.reason);
}

/** Short situational sentence for policy-backed answers. */
export function situationLead(situation: Situation): string {
  if (!situation.stateKey) return '';
  const facts = describeStateFeatures(parseKey(situation.stateKey)).filter((f) => !/^On the ground$/.test(f));
  return facts.length ? `${facts.join(', ')}.` : '';
}
