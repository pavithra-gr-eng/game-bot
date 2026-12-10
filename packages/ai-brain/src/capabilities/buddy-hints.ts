/**
 * "Gaming buddy" hints: short, friendly and specific to what is on screen right now, written from the live
 * perception (what is ahead, how far, how to handle it) instead of a fixed knowledge sentence.
 *
 * Each hint has a SUBJECT (e.g. "this snowball, now close"), which is what dedupe works on: the same thing is
 * not announced twice, but it is announced again when it gets close, and something new ahead gets its own hint.
 * Wording rotates between several phrasings so even similar situations don't read the same.
 */
export interface BuddyNearby {
  id: string;
  kind: string;
  type: string;
  name: string;
  dx: number;
  dy: number;
  direction: 'ahead' | 'behind' | 'here';
  howToHandle?: string;
}

export interface BuddyHint {
  text: string;
  /** What the hint is about: dedupe key (same subject => same hint, not repeated). */
  subject: string;
}

const pick = <T,>(options: T[], seed: number): T => options[Math.abs(seed) % options.length]!;
const tiles = (dx: number) => { const n = Math.max(1, Math.round(dx)); return n === 1 ? '1 tile' : `${n} tiles`; };
const lc = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
/** Turn "Jump on top of it to defeat it." into a friendly imperative fragment. */
function advice(n: BuddyNearby): string {
  const h = (n.howToHandle ?? '').trim().replace(/\.$/, '');
  return h ? lc(h) : '';
}
function seedOf(s: string): number {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return h;
}

/** Priority of what a buddy would mention first. */
const PRIORITY: Record<string, number> = { enemy: 0, hazard: 1, gap: 2, powerup: 3, goal: 4, checkpoint: 5, collectible: 6, block: 7, obstacle: 8, interactive: 9 };

/**
 * Compose a buddy hint for the current moment, or null when nothing worth saying is in view.
 * `variant` rotates phrasings (pass something that changes per request, e.g. the hint count).
 */
export function buddyHint(nearby: BuddyNearby[], opts: { progress?: number; levelName?: string; variant?: number; isShown?: (subject: string) => boolean } = {}): BuddyHint | null {
  const v = opts.variant ?? 0;
  const shown = opts.isShown ?? (() => false);
  const ahead = nearby
    .filter((n) => n.direction !== 'behind' && n.dx <= 10 && PRIORITY[n.kind] !== undefined)
    .sort((a, b) => (PRIORITY[a.kind]! - PRIORITY[b.kind]!) || a.dx - b.dx);

  for (const n of ahead) {
    const close = n.dx <= 3;
    const subject = `${n.kind}:${n.type}:${n.id}:${close ? 'close' : 'ahead'}`;
    if (shown(subject)) continue;
    const s = seedOf(subject) + v;
    const how = advice(n);
    const where = n.direction === 'here' ? 'right where you are' : `${tiles(n.dx)} ahead`;
    let text: string;
    switch (n.kind) {
      case 'enemy': {
        // Several of the same enemy close together read better as a group.
        const same = ahead.filter((m) => m.kind === 'enemy' && m.type === n.type).length;
        const what = same > 1 ? `${same} ${n.name}s` : `a ${n.name}`;
        text = close
          ? pick([
            `Heads up, ${what} right in front of you! ${how ? `Best move: ${how}.` : 'Time your jump.'}`,
            `${n.name} incoming, just ${tiles(n.dx)} away${how ? `: ${how}` : ''}!`,
            `Careful, ${what} is close${how ? `. ${how.charAt(0).toUpperCase() + how.slice(1)}` : ''}!`,
          ], s)
          : pick([
            `There's ${what} ${where}. ${how ? `Get ready to ${how.replace(/^(jump|stomp|hit|avoid|wait|grab|run)/, (m) => m)}.` : 'Get ready for it.'}`,
            `I can see ${what} up ahead (${tiles(n.dx)}). ${how ? `Tip: ${how}.` : ''}`.trim(),
            `${what.charAt(0).toUpperCase() + what.slice(1)} waiting ${where}${how ? ` - ${how}` : ''}.`,
          ], s);
        break;
      }
      case 'hazard':
      case 'gap':
        text = close
          ? pick([
            `Watch your step, ${n.kind === 'gap' ? 'a gap' : n.name} right ahead! ${how ? `${how.charAt(0).toUpperCase() + how.slice(1)}.` : 'Jump over it.'}`,
            `${n.name} ${tiles(n.dx)} away${how ? `, ${how}` : ', jump it'}!`,
          ], s)
          : pick([
            `${n.name} coming up ${where}${how ? `, ${how}` : ''}.`,
            `Keep an eye out: ${lc(n.name)} ${where}${how ? `. ${how.charAt(0).toUpperCase() + how.slice(1)}.` : '.'}`,
          ], s);
        break;
      case 'powerup':
        text = pick([`Ooh, a ${n.name} ${where}! ${how ? `${how.charAt(0).toUpperCase() + how.slice(1)}.` : 'Grab it.'}`, `Don't miss the ${n.name} ${where}${how ? `: ${how}` : ''}.`], s);
        break;
      case 'goal':
        text = pick([`The finish is ${where}, you've almost got it!`, `Nearly there, the goal is just ${where}!`], s);
        break;
      case 'checkpoint':
        text = pick([`Checkpoint ${where}, touch it so you don't have to start over.`, `There's a checkpoint ${where}. Worth grabbing!`], s);
        break;
      case 'collectible':
        text = pick([`Coins ${where}, scoop them up on the way.`, `A few ${n.name.toLowerCase()}s ${where} if you want them.`], s);
        break;
      default:
        text = pick([`${n.name} ${where}${how ? `: ${how}` : ''}.`, `Next up: ${lc(n.name)} ${where}${how ? `. ${how.charAt(0).toUpperCase() + how.slice(1)}.` : '.'}`], s);
    }
    return { text: text.replace(/\s+/g, ' ').trim(), subject };
  }

  if (typeof opts.progress === 'number') {
    const pct = Math.round(opts.progress * 100);
    const bucket = Math.floor(pct / 10);
    const subject = `progress:${bucket}`;
    if (!shown(subject)) {
      const lvl = opts.levelName ? ` of ${opts.levelName}` : '';
      const text = pct >= 90
        ? pick([`You're ${pct}% through${lvl}, the end is close!`, `${pct}% done, almost at the finish!`], v)
        : pct >= 50
          ? pick([`Over halfway${lvl} (${pct}%), nice going! Keep heading right.`, `${pct}% done, you're doing great.`], v)
          : pick([`Path's clear for now, keep moving right (${pct}% through${lvl}).`, `Nothing scary right ahead. You're ${pct}% into the level, keep going!`, `All clear ahead for the moment, good time to pick up speed.`], v);
      return { text, subject };
    }
  }
  return null;
}
