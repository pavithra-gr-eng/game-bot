import { conflict, type HarnessMode } from '@gaa/shared';

/**
 * Per-game mode state machine. Human gameplay observation and AI training are separate,
 * mutually exclusive modes, so AI-generated actions can never be recorded as human gameplay
 * and the shared policy is never updated by both at once.
 */
export class ModeController {
  private modes = new Map<string, { mode: HarnessMode; since: string; detail?: string }>();
  private listeners: Array<(gameId: string, mode: HarnessMode, previous: HarnessMode) => void> = [];

  get(gameId: string): HarnessMode {
    return this.modes.get(gameId)?.mode ?? 'idle';
  }

  info(gameId: string) {
    return this.modes.get(gameId) ?? { mode: 'idle' as HarnessMode, since: new Date(0).toISOString() };
  }

  onChange(l: (gameId: string, mode: HarnessMode, previous: HarnessMode) => void): void {
    this.listeners.push(l);
  }

  /** Enter a mode; only allowed from idle (or re-entering the same mode). */
  enter(gameId: string, mode: Exclude<HarnessMode, 'idle'>, detail?: string): void {
    const current = this.get(gameId);
    if (current !== 'idle' && current !== mode) {
      const hint = current === 'observing' ? 'Stop the current gameplay session first.' : current === 'training' ? 'Stop the training run first.' : '';
      throw conflict(`Cannot switch ${gameId} to ${mode} while it is ${current}. ${hint}`.trim(), { current, requested: mode });
    }
    this.set(gameId, mode, detail);
  }

  /** Temporary sub-mode (training ↔ evaluating) used by the training manager. */
  transition(gameId: string, from: HarnessMode, to: HarnessMode): void {
    if (this.get(gameId) === from) this.set(gameId, to);
  }

  exit(gameId: string, ...expected: HarnessMode[]): void {
    if (expected.length && !expected.includes(this.get(gameId))) return;
    this.set(gameId, 'idle');
  }

  private set(gameId: string, mode: HarnessMode, detail?: string): void {
    const previous = this.get(gameId);
    this.modes.set(gameId, { mode, since: new Date().toISOString(), detail });
    if (previous !== mode) this.listeners.forEach((l) => l(gameId, mode, previous));
  }
}
