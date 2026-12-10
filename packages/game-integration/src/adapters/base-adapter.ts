import { badRequest, type ActionSource, type GameManifest, type InputBinding } from '@gaa/shared';
import type { AdapterEvent } from '../interfaces/game-adapter';

/**
 * Shared helpers for adapter implementations: event fan-out and mapping raw inputs
 * to manifest actions. Real adapters (e.g. a future SuperTux adapter) extend this.
 */
export abstract class BaseAdapterSupport {
  private listeners = new Set<(e: AdapterEvent) => void>();

  onEvent(listener: (e: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(e: AdapterEvent): void {
    for (const l of this.listeners) {
      try {
        l(e);
      } catch {
        /* listener errors are isolated */
      }
    }
  }

  /** Resolve a set of pressed keys to the manifest action whose controls match exactly. */
  static resolveActionFromKeys(manifest: GameManifest, keys: string[]): string | undefined {
    const pressedControls = manifest.controls
      .filter((c) => c.bindings.some((b) => b.device === 'keyboard' && b.key && keys.includes(b.key)))
      .map((c) => c.id)
      .sort();
    const match = manifest.actions.find((a) => {
      const ids = [...a.controlIds].sort();
      return ids.length === pressedControls.length && ids.every((id, i) => id === pressedControls[i]);
    });
    return match?.id;
  }

  static keysForAction(manifest: GameManifest, actionId: string): string[] {
    const action = manifest.actions.find((a) => a.id === actionId);
    if (!action) return [];
    return action.controlIds.flatMap((cid) => {
      const c = manifest.controls.find((x) => x.id === cid);
      return c ? c.bindings.filter((b) => b.device === 'keyboard' && b.key).map((b) => b.key!) : [];
    });
  }

  protected assertSource(source: ActionSource): void {
    if (source !== 'human' && source !== 'ai') throw badRequest(`Invalid action source: ${String(source)}`);
  }

  protected emitInput(inputs: InputBinding[], source: ActionSource, tick: number): void {
    this.emit({ kind: 'input', inputs, source, tick });
  }
}
