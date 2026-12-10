/**
 * Discrete action space built from action definitions supplied by a game adapter.
 * The RL system never hardcodes controls: it only sees ids provided at runtime.
 */
export interface ActionSpec {
  id: string;
  label: string;
  trainable: boolean;
}

export class ActionSpace {
  private readonly indexById = new Map<string, number>();
  readonly actions: ReadonlyArray<ActionSpec>;

  constructor(actions: ActionSpec[]) {
    const trainable = actions.filter((a) => a.trainable);
    if (trainable.length === 0) throw new Error('ActionSpace requires at least one trainable action');
    this.actions = trainable;
    trainable.forEach((a, i) => {
      if (this.indexById.has(a.id)) throw new Error(`Duplicate action id: ${a.id}`);
      this.indexById.set(a.id, i);
    });
  }

  get size(): number {
    return this.actions.length;
  }

  indexOf(actionId: string): number {
    const i = this.indexById.get(actionId);
    if (i === undefined) throw new Error(`Unknown action id: ${actionId}`);
    return i;
  }

  has(actionId: string): boolean {
    return this.indexById.has(actionId);
  }

  idAt(index: number): string {
    const a = this.actions[index];
    if (!a) throw new Error(`Action index out of range: ${index}`);
    return a.id;
  }

  ids(): string[] {
    return this.actions.map((a) => a.id);
  }
}
