import type { Transition } from '../core/types';

/** Bounded experience buffer (also used later for DQN replay). Tracks human vs AI provenance. */
export class ExperienceBuffer {
  private items: Transition[] = [];
  constructor(readonly capacity = 50_000) {}

  add(t: Transition): void {
    this.items.push(t);
    if (this.items.length > this.capacity) this.items.shift();
  }

  get size(): number {
    return this.items.length;
  }

  countBySource(): Record<'human' | 'ai', number> {
    const c = { human: 0, ai: 0 };
    for (const t of this.items) c[t.source]++;
    return c;
  }

  recent(n: number): Transition[] {
    return this.items.slice(-n);
  }

  sample(n: number, rng: () => number = Math.random): Transition[] {
    const out: Transition[] = [];
    for (let i = 0; i < Math.min(n, this.items.length); i++) {
      out.push(this.items[Math.floor(rng() * this.items.length)]);
    }
    return out;
  }
}
