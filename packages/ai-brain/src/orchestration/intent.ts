/** What a player question is about: decides which agents and sources the Super Agent uses. */
export type Intent =
  | 'how_to_start'
  | 'controls'
  | 'next_step'
  | 'stuck'
  | 'why_died'
  | 'enemy'
  | 'obstacle'
  | 'object_info'
  | 'level_info'
  | 'learned'
  | 'general';

/**
 * Deterministic intent recognition for player questions (the Super Agent's routing rules). Rules are ordered:
 * the first match wins. Rule-based routing is instant, so the LLM's time is spent on the answer itself.
 */
const RULES: Array<[Intent, RegExp]> = [
  ['why_died', /\bwhy (did|do|have) i (die|died|dying|keep dying|lose)\b|\bwhat killed me\b|\bhow did i die\b|\bkeep dying\b/i],
  ['learned', /\b(what (have|did) you learn(ed|t)?|what do you know about (this|the) level|learn(ed|ing)? (from|about) (me|my play|this level)|is (the )?ai trained|learning progress|how well .*learn)\b/i],
  ['how_to_start', /\b(how (do|can|to) i (start|begin|play)|how to (start|begin|play)|start (the|a) (game|level)|new game|get started|how do i start)\b/i],
  ['controls', /\b(which|what) (key|button)s?\b|\bcontrols?\b|\bkeys?\b.*\b(press|use)\b|\bhow (do|can) i (jump|run|move|crouch|duck)\b/i],
  // Questions about the current moment (what is ahead, where am I, how far): answered from the live situation first.
  ['next_step', /\b(ahead|in front of me|right now|around me|where am i|how far)\b/i],
  ['enemy', /\b(enem(y|ies)|monster|walker|defeat|kill|stomp|beat (it|this|that|him|them)|snowball|bouncing|iceblock|spiky|mr\.? ?(bomb|tree|iceblock))\b/i],
  ['obstacle', /\b(cross|gap|pit|hole|obstacle|spikes?|wall|climb|jump over|get over|get past|water|lava)\b/i],
  ['level_info', /\b(objective|goal|mission)\b/i],
  ['object_info', /\bwhat (does|is) (this|that|the) .*(do|for)?\b|\b(object|item|power-?up|coin|orb|block|flag|egg|flower)\b/i],
  ['stuck', /\b(stuck|can'?t|cannot|help me|i'?m lost|so hard)\b/i],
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
    case 'learned':
    case 'why_died':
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
