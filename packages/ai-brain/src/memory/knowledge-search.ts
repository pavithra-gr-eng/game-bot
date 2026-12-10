/**
 * Lightweight lexical relevance scoring (BM25-style term weighting) for game knowledge.
 * No embeddings are required, so retrieval works offline and deterministically.
 */
const STOP = new Set(
  'a an the to of and or in on at for is are be do does i me my it this that how what which where when why can should with from by you your get go up'.split(' '),
);

const SYNONYMS: Record<string, string[]> = {
  enemy: ['enemies', 'monster', 'walker', 'foe', 'baddie'],
  gap: ['pit', 'hole', 'chasm', 'cross', 'gaps', 'pits'],
  key: ['keys', 'button', 'press', 'control', 'controls'],
  start: ['begin', 'starting', 'play'],
  spikes: ['spike', 'hazard', 'trap'],
  jump: ['jumping', 'leap', 'hop'],
  defeat: ['kill', 'beat', 'stomp', 'destroy'],
  wall: ['brick', 'block', 'obstacle', 'climb'],
  powerup: ['power', 'shield', 'orb', 'power-up'],
  goal: ['flag', 'finish', 'end', 'exit'],
};

const CANON = new Map<string, string>();
for (const [k, vs] of Object.entries(SYNONYMS)) {
  CANON.set(k, k);
  vs.forEach((v) => CANON.set(v, k));
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_\-\s]/g, ' ')
    .split(/[\s_\-]+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map((t) => CANON.get(t) ?? CANON.get(t.replace(/s$/, '')) ?? t.replace(/s$/, ''));
}

export interface Scorable {
  id: string;
  text: string;
  boost?: number;
}

export function rankByRelevance<T extends Scorable>(query: string, docs: T[], limit = 5): Array<T & { score: number }> {
  const q = [...new Set(tokenize(query))];
  if (q.length === 0 || docs.length === 0) return [];
  const tokenized = docs.map((d) => tokenize(d.text));
  const avgLen = tokenized.reduce((a, t) => a + t.length, 0) / tokenized.length || 1;
  const df = new Map<string, number>();
  for (const toks of tokenized) for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  const N = docs.length;
  const k1 = 1.2;
  const b = 0.75;
  const scored = docs.map((d, i) => {
    const toks = tokenized[i];
    let s = 0;
    for (const term of q) {
      const tf = toks.filter((t) => t === term).length;
      if (!tf) continue;
      const idf = Math.log(1 + (N - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      s += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * toks.length) / avgLen)));
    }
    return { ...d, score: s * (d.boost ?? 1) };
  });
  return scored.filter((d) => d.score > 0).sort((a, b2) => b2.score - a.score).slice(0, limit);
}
