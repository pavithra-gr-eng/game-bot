import { AppError, notFound } from '@gaa/shared';
import type { GameAdapterFactory } from '../interfaces/game-adapter';

/** Registry of available game adapters. Adding a game = registering a factory. */
export class AdapterRegistry {
  private factories = new Map<string, GameAdapterFactory>();

  register(factory: GameAdapterFactory): void {
    if (this.factories.has(factory.gameId)) {
      throw new AppError(`Game ${factory.gameId} already registered`, 'DUPLICATE_GAME', 409);
    }
    this.factories.set(factory.gameId, factory);
  }

  /** Replace the adapter used for a game without touching Harness/Brain code. */
  replace(factory: GameAdapterFactory): void {
    this.factories.set(factory.gameId, factory);
  }

  get(gameId: string): GameAdapterFactory {
    const f = this.factories.get(gameId);
    if (!f) throw notFound(`Game adapter for "${gameId}"`);
    return f;
  }

  has(gameId: string): boolean {
    return this.factories.has(gameId);
  }

  list(): GameAdapterFactory[] {
    return [...this.factories.values()];
  }
}
