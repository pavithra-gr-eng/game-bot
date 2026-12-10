import { stateKeyOf, type ActionValueFunction, type EncodedState } from '../core/types';

interface Row {
  q: number[];
  n: number[];
}

export interface SerializedQTable {
  kind: 'q-table';
  actionCount: number;
  initialValue: number;
  rows: Record<string, { q: number[]; n: number[] }>;
}

/** Tabular action-value function: Q[state][action] with per-pair visit counts. */
export class QTable implements ActionValueFunction {
  readonly kind = 'q-table';
  private readonly rows = new Map<string, Row>();

  constructor(
    readonly actionCount: number,
    readonly initialValue = 0,
  ) {
    if (actionCount <= 0) throw new Error('QTable needs at least one action');
  }

  private row(key: string, create: boolean): Row | undefined {
    let r = this.rows.get(key);
    if (!r && create) {
      r = { q: new Array(this.actionCount).fill(this.initialValue), n: new Array(this.actionCount).fill(0) };
      this.rows.set(key, r);
    }
    return r;
  }

  has(state: EncodedState | string): boolean {
    return this.rows.has(stateKeyOf(state));
  }

  values(state: EncodedState | string): number[] {
    const r = this.rows.get(stateKeyOf(state));
    return r ? [...r.q] : new Array(this.actionCount).fill(this.initialValue);
  }

  get(state: EncodedState | string, actionIndex: number): number {
    return this.values(state)[actionIndex];
  }

  update(state: EncodedState | string, actionIndex: number, target: number, alpha: number): number {
    if (actionIndex < 0 || actionIndex >= this.actionCount) throw new Error(`Bad action index ${actionIndex}`);
    const r = this.row(stateKeyOf(state), true)!;
    const td = target - r.q[actionIndex];
    r.q[actionIndex] += alpha * td;
    r.n[actionIndex] += 1;
    return td;
  }

  visits(state: EncodedState | string, actionIndex?: number): number {
    const r = this.rows.get(stateKeyOf(state));
    if (!r) return 0;
    return actionIndex === undefined ? r.n.reduce((a, b) => a + b, 0) : r.n[actionIndex];
  }

  maxValue(state: EncodedState | string): number {
    return Math.max(...this.values(state));
  }

  size(): number {
    return this.rows.size;
  }

  keys(): string[] {
    return [...this.rows.keys()];
  }

  serialize(): SerializedQTable {
    const rows: SerializedQTable['rows'] = {};
    for (const [k, r] of this.rows) rows[k] = { q: [...r.q], n: [...r.n] };
    return { kind: 'q-table', actionCount: this.actionCount, initialValue: this.initialValue, rows };
  }

  static deserialize(data: SerializedQTable): QTable {
    if (data.kind !== 'q-table') throw new Error(`Not a q-table: ${String(data.kind)}`);
    const t = new QTable(data.actionCount, data.initialValue);
    for (const [k, r] of Object.entries(data.rows)) {
      if (r.q.length !== data.actionCount || r.n.length !== data.actionCount) {
        throw new Error(`Corrupt q-table row for state ${k}`);
      }
      t.rows.set(k, { q: [...r.q], n: [...r.n] });
    }
    return t;
  }

  clone(): QTable {
    return QTable.deserialize(this.serialize());
  }
}
