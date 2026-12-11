import { createLogger } from '@gaa/shared';
import type { GameAIHarness } from './harness';

const POLL_MS = Number(process.env.WATCH_POLL_MS ?? 2000);
const KNOWLEDGE_REFRESH_MS = 60_000;

/**
 * Continuous observation of the player's own game, run by the Harness itself (independent of any chat or web page).
 * For every game played in its own window it looks for the window; when it appears it attaches and starts recording
 * the player's gameplay (screenshots + perception every ~150 ms, keys only while the game has focus), which the
 * Super Agent turns into RL learning. When the window closes the session is saved and the game's knowledge is
 * refreshed with what was learned. It never starts, focuses or sends input to the game.
 */
export class LiveGameWatcher {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private log = createLogger('harness.watcher');
  private windows = new Map<string, boolean>();
  private framesAt = new Map<string, { at: number; frames: number; fps: number }>();
  private lastKnowledgeSync = new Map<string, { at: number; steps: number }>();

  constructor(private readonly h: GameAIHarness) {}

  /** Games the player plays in their own window, whose input the adapter can observe. */
  private watched() {
    return this.h.games.list().filter((g) => !g.manifest.isMock && g.adapter.getCapabilities().humanInput === 'os-polling' && g.adapter.readHumanInput);
  }

  start(): void {
    if (this.timer) return;
    const games = this.watched().map((g) => g.gameId);
    this.log.info('Watching for the player\'s game', { games, pollMs: POLL_MS, sendsInput: false });
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.busy) await new Promise((r) => setTimeout(r, 20));
  }

  stats(gameId: string) {
    const f = this.framesAt.get(gameId);
    return { watching: !!this.timer, windowFound: this.windows.get(gameId) ?? false, framesPerSecond: f?.fps ?? 0, session: this.h.observer.session(gameId) };
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const g of this.watched()) {
        const gameId = g.gameId;
        const win = await g.adapter.detectWindow();
        this.windows.set(gameId, win.found);
        const observing = this.h.observer.isObserving(gameId);
        if (win.found && !observing && this.h.modes.get(gameId) === 'idle') {
          try {
            await this.h.startPlay(gameId, { attachOnly: true });
            this.log.info('SuperTux window found: observing and learning from the player', { gameId, session: this.h.observer.session(gameId)?.sessionId });
          } catch (e) {
            this.log.warn('Could not start observing', { gameId, error: e instanceof Error ? e.message : String(e) });
          }
        } else if (!win.found && observing) {
          const s = this.h.observer.session(gameId);
          await this.h.stopPlay(gameId);
          this.log.info('Game closed: session saved', { gameId, session: s?.sessionId, steps: s?.steps });
          await this.syncKnowledge(gameId, s?.steps ?? 0);
        } else if (observing) {
          const s = this.h.observer.session(gameId);
          const last = this.lastKnowledgeSync.get(gameId);
          if (s && s.steps > (last?.steps ?? 0) && Date.now() - (last?.at ?? 0) > KNOWLEDGE_REFRESH_MS) await this.syncKnowledge(gameId, s.steps);
        }
        // Observed frame rate (screenshots per second).
        const frames = (g.adapter as { frames?: number }).frames ?? 0;
        const prev = this.framesAt.get(gameId);
        const now = Date.now();
        this.framesAt.set(gameId, { at: now, frames, fps: prev ? Math.round(((frames - prev.frames) / ((now - prev.at) / 1000)) * 10) / 10 : 0 });
      }
    } catch (e) {
      this.log.warn('Watcher tick failed', { error: e instanceof Error ? e.message : String(e) });
    } finally {
      this.busy = false;
    }
  }

  private async syncKnowledge(gameId: string, steps: number) {
    this.lastKnowledgeSync.set(gameId, { at: Date.now(), steps });
    await this.h.observer.idle(); // learning first, so the pages include it
    await this.h.syncKnowledge([gameId]);
  }
}
