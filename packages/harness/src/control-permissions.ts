import { createLogger } from '@gaa/shared';

export interface ControlGrant {
  gameId: string;
  grantedAt: string;
  expiresAt: string;
  reason: string;
}

/**
 * Explicit, time-limited permission for the platform to send input to the user's LIVE game window.
 * Nothing may control the user's game without an active grant: AI actions and menu commands for the
 * live instance are refused by adapters unless the Harness has propagated a grant to them.
 */
export class ControlPermissions {
  private grants = new Map<string, ControlGrant>();
  private listeners = new Set<(gameId: string, granted: boolean) => void>();
  private timers = new Map<string, NodeJS.Timeout>();
  private log = createLogger('harness.permissions');

  grant(gameId: string, opts: { ttlMs?: number; reason?: string } = {}): ControlGrant {
    const ttl = Math.min(Math.max(opts.ttlMs ?? 10 * 60_000, 1_000), 2 * 60 * 60_000);
    const now = Date.now();
    const g: ControlGrant = { gameId, grantedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl).toISOString(), reason: opts.reason ?? 'user approval' };
    this.grants.set(gameId, g);
    clearTimeout(this.timers.get(gameId));
    const t = setTimeout(() => this.revoke(gameId, 'expired'), ttl);
    t.unref?.();
    this.timers.set(gameId, t);
    this.log.warn('Live game control GRANTED', { gameId, expiresAt: g.expiresAt, reason: g.reason });
    this.listeners.forEach((l) => l(gameId, true));
    return g;
  }

  revoke(gameId: string, why = 'revoked'): boolean {
    const had = this.grants.delete(gameId);
    clearTimeout(this.timers.get(gameId));
    this.timers.delete(gameId);
    if (had) {
      this.log.info('Live game control revoked', { gameId, why });
      this.listeners.forEach((l) => l(gameId, false));
    }
    return had;
  }

  isGranted(gameId: string): boolean {
    const g = this.grants.get(gameId);
    if (!g) return false;
    if (Date.parse(g.expiresAt) <= Date.now()) {
      this.revoke(gameId, 'expired');
      return false;
    }
    return true;
  }

  get(gameId: string): ControlGrant | null {
    return this.isGranted(gameId) ? this.grants.get(gameId)! : null;
  }

  onChange(l: (gameId: string, granted: boolean) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  revokeAll(): void {
    for (const g of [...this.grants.keys()]) this.revoke(g, 'shutdown');
  }
}
