import { createLogger, type HintResponse } from '@gaa/shared';

export const AUTO_HINT_INTERVAL_MS = 5000;

interface AutoHintState {
  timer: NodeJS.Timeout;
  intervalMs: number;
  inflight: boolean;
  previous?: string;
  sessionId: string;
  enabledAt: string;
  sent: number;
  skipped: number;
  last?: { text: string; at: string; delivered: boolean };
}

/**
 * Automatic hints, run by the Harness (not by a browser tab, so they keep coming while the player is in the game).
 * Every interval the Super Agent makes a hint from a FRESH observation; when nothing new is on screen nothing is
 * shown (no repeated messages). Hints appear on the game window, never on the web page.
 */
export class AutoHints {
  private states = new Map<string, AutoHintState>();
  private log = createLogger('harness.auto-hints');

  constructor(
    private readonly hint: (gameId: string, previousFingerprint: string | undefined, sessionId: string) => Promise<HintResponse>,
    /** Used when nothing new is ahead: a different friendly tip, so a hint still comes every interval. */
    private readonly filler?: (gameId: string) => Promise<{ text: string; delivered: boolean } | null>,
  ) {}

  enable(gameId: string, intervalMs = AUTO_HINT_INTERVAL_MS) {
    this.disable(gameId);
    // 1 s and 5 s are the player's choices; one hint is in flight at a time, so a slow hint never piles up.
    const ms = Math.max(1000, Math.min(60_000, intervalMs));
    const st: AutoHintState = {
      timer: setInterval(() => void this.run(gameId), ms), intervalMs: ms, inflight: false,
      sessionId: `auto-${gameId}-${Date.now().toString(36)}`, enabledAt: new Date().toISOString(), sent: 0, skipped: 0,
    };
    this.states.set(gameId, st);
    void this.run(gameId);
    this.log.info('Automatic hints on', { gameId, intervalMs: ms });
    return this.status(gameId);
  }

  disable(gameId: string) {
    const st = this.states.get(gameId);
    if (st) { clearInterval(st.timer); this.states.delete(gameId); this.log.info('Automatic hints off', { gameId }); }
    return this.status(gameId);
  }

  stopAll(): void {
    for (const id of [...this.states.keys()]) this.disable(id);
  }

  status(gameId: string) {
    const st = this.states.get(gameId);
    return st ? { enabled: true, intervalMs: st.intervalMs, since: st.enabledAt, shown: st.sent, unchanged: st.skipped, last: st.last ?? null } : { enabled: false };
  }

  private async run(gameId: string): Promise<void> {
    const st = this.states.get(gameId);
    if (!st || st.inflight) return; // one at a time: a slow hint never piles up requests
    st.inflight = true;
    try {
      const r = await this.hint(gameId, st.previous, st.sessionId);
      if (this.states.get(gameId) !== st) return; // switched off meanwhile
      if (r.unchanged) {
        const tip = await this.filler?.(gameId);
        if (!tip || this.states.get(gameId) !== st) { st.skipped++; return; }
        st.sent++;
        st.last = { text: tip.text, at: new Date().toISOString(), delivered: tip.delivered };
        return;
      }
      st.previous = r.hint.fingerprint;
      st.sent++;
      st.last = { text: r.hint.text, at: r.hint.createdAt, delivered: !!r.delivered };
    } catch (e) {
      this.log.warn('Automatic hint failed', { gameId, error: e instanceof Error ? e.message : String(e) });
    } finally {
      st.inflight = false;
    }
  }
}
