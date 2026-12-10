import type { Intent } from '../workflows/consult';

/**
 * Deterministic intent recognition for player questions. Rules are ordered: the first match wins.
 * (Rule-based so the system works without an LLM; the LLM is only consulted for answers.)
 */
const RULES: Array<[Intent, RegExp]> = [
  ['training_status', /\b(is (the )?ai trained|trained|training|checkpoint|learning progress|how well .*(learn|train))\b/i],
  ['how_to_start', /\b(how (do|can|to) i (start|begin|play)|how to (start|begin|play)|start (the|a) (game|level)|new game|get started|how do i start)\b/i],
  ['controls', /\b(which|what) (key|button)s?\b|\bcontrols?\b|\bkeys?\b.*\b(press|use)\b|\bhow (do|can) i (jump|run|move|crouch)\b/i],
  // Questions about the current moment (what is ahead, where am I, how far): answered from the live situation first.
  ['next_step', /\b(ahead|in front of me|right now|around me|where am i|how far)\b/i],
  ['enemy', /\b(enem(y|ies)|monster|walker|defeat|kill|stomp|beat (it|this|that|him|them))\b/i],
  ['obstacle', /\b(cross|gap|pit|hole|obstacle|spikes?|wall|climb|jump over|get over|get past)\b/i],
  ['level_info', /\b(objective|goal|mission)\b/i],
  ['object_info', /\bwhat (does|is) (this|that|the) .*(do|for)?\b|\b(object|item|power-?up|coin|orb|block|flag)\b/i],
  ['stuck', /\b(stuck|can'?t|cannot|keep dying|help me|i'?m lost|so hard)\b/i],
  ['next_step', /\b(what (should|do) i do|what now|next|where (should|do) i go|what('?s| is) the best move)\b/i],
  ['level_info', /\b(level|objective|goal|mission)\b/i],
];

export function classifyIntent(message: string): Intent {
  for (const [intent, re] of RULES) if (re.test(message)) return intent;
  return 'general';
}

/** Which information sources are relevant to an intent, in priority order. */
export function sourcePlanFor(intent: Intent): Array<'rl_policy' | 'memory' | 'llm'> {
  switch (intent) {
    case 'how_to_start':
    case 'training_status':
    case 'object_info':
    case 'level_info':
    case 'general':
      return ['memory', 'llm'];
    case 'controls':
    case 'next_step':
    case 'stuck':
    case 'enemy':
    case 'obstacle':
      return ['rl_policy', 'memory', 'llm'];
  }
}
