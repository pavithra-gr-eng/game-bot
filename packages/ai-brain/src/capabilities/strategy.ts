import type { GameManifest } from '@gaa/shared';
import type { PolicyView } from '../ports';
import { keysForAction } from './perception';

/** Thresholds deciding when an RL policy answer is reliable enough to be used. */
export const RL_RELIABILITY = {
  /** Minimum visits of the state when the level is NOT yet trained. */
  minStateVisitsUntrained: 40,
  minBestActionVisitsUntrained: 10,
  /** Minimum visits when the level has a trained checkpoint. */
  minStateVisitsTrained: 3,
  minMargin: 0.01,
};

export interface PolicyRecommendation {
  available: boolean;
  reliable: boolean;
  reason: string;
  actionId?: string;
  label?: string;
  keys?: string[];
  qValue?: number;
  margin?: number;
  visits?: number;
  bestVisits?: number;
  confidence: number;
}

/** Strategy capability: query the learned Q-policy for the current state. */
export function recommendFromPolicy(manifest: GameManifest, policy: PolicyView, stateKey: string | undefined): PolicyRecommendation {
  if (!stateKey) return { available: false, reliable: false, reason: 'No current game state available.', confidence: 0 };
  if (!policy.agent) {
    return { available: false, reliable: false, reason: `No learned policy exists yet for ${policy.levelId}.`, confidence: 0 };
  }
  const c = policy.agent.confidence(stateKey);
  if (!c.known || !c.bestActionId) {
    return { available: true, reliable: false, reason: 'This exact situation has never been experienced by the policy.', confidence: 0 };
  }
  const action = manifest.actions.find((a) => a.id === c.bestActionId);
  const t = RL_RELIABILITY;
  const enoughVisits = policy.trained
    ? c.visits >= t.minStateVisitsTrained
    : c.visits >= t.minStateVisitsUntrained && c.bestVisits >= t.minBestActionVisitsUntrained;
  const reliable = enoughVisits && c.margin > t.minMargin;
  const confidence = Math.min(
    0.97,
    (policy.trained ? 0.6 : 0.3) + (Math.min(c.visits, 200) / 200) * 0.3 + (Math.min(c.margin, 5) / 5) * 0.07,
  );
  const reason = reliable
    ? `${policy.trained ? 'Trained policy' : 'Partially trained policy'}: state seen ${c.visits} times, best action tried ${c.bestVisits} times, Q-margin ${c.margin.toFixed(2)}.`
    : !enoughVisits
      ? `Policy has too little experience here (${c.visits} visits${policy.trained ? '' : `, need ${t.minStateVisitsUntrained}`}).`
      : 'Policy cannot clearly distinguish the best action here (Q-values too close).';
  return {
    available: true, reliable, reason, actionId: c.bestActionId, label: action?.label ?? c.bestActionId,
    keys: keysForAction(manifest, c.bestActionId), qValue: c.bestValue, margin: c.margin, visits: c.visits, bestVisits: c.bestVisits,
    confidence: reliable ? confidence : Math.min(confidence, 0.3),
  };
}

export interface PolicyInsight {
  situation: string;
  actionId: string;
  label: string;
  keys: string[];
  visits: number;
}

const SIGNATURES: Array<{ feature: string; value: string | number; text: string }> = [
  { feature: 'gapAhead', value: 'near', text: 'When a gap is right in front of you' },
  { feature: 'threatAhead', value: 'near', text: 'When an enemy or hazard is right in front of you' },
  { feature: 'threatAhead', value: 'mid', text: 'When an enemy or hazard is a few tiles ahead' },
  { feature: 'obstacleAhead', value: 'near', text: 'When a wall or block is right in front of you' },
  { feature: 'enemyBelow', value: 1, text: 'When an enemy is directly below you' },
];

/**
 * Summarise what a learned Q-table does in signature situations (visit-weighted Q-values).
 * Derived purely from the RL policy — no LLM involved.
 */
export function summarizePolicy(manifest: GameManifest, policy: PolicyView, minVisits = 20): PolicyInsight[] {
  const agent = policy.agent;
  if (!agent || !('keys' in agent.q)) return [];
  const keys = (agent.q as unknown as { keys(): string[] }).keys();
  const out: PolicyInsight[] = [];
  for (const sig of SIGNATURES) {
    const totals = new Array(agent.actions.size).fill(0);
    let visits = 0;
    for (const k of keys) {
      const f = parseKey(k);
      if (String(f[sig.feature]) !== String(sig.value)) continue;
      if (sig.feature !== 'enemyBelow' && f.ground !== '1') continue;
      const v = agent.q.visits(k);
      if (!v) continue;
      visits += v;
      agent.q.values(k).forEach((q, i) => (totals[i] += q * v));
    }
    if (visits < minVisits) continue;
    const best = totals.indexOf(Math.max(...totals));
    const actionId = agent.actions.idAt(best);
    const action = manifest.actions.find((a) => a.id === actionId);
    out.push({ situation: sig.text, actionId, label: action?.label ?? actionId, keys: keysForAction(manifest, actionId), visits });
  }
  return out;
}

export function parseKey(key: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of key.split('|')) {
    const [k, v] = part.split('=');
    if (k) out[k] = v;
  }
  return out;
}
