/**
 * Minimal S-expression reader/writer for SuperTux data files (.stl levels, .stwm worldmaps, config,
 * .strf tilesets, .stsg savegames). Handles strings with escapes, `;` comments, #t/#f, numbers, symbols.
 */
export type SExpr = SList | SAtom;
export interface SList { t: 'list'; items: SExpr[] }
export type SAtom =
  | { t: 'sym'; v: string }
  | { t: 'str'; v: string }
  | { t: 'num'; v: number; raw: string }
  | { t: 'bool'; v: boolean };

export function parseSExpr(src: string): SExpr[] {
  let i = 0;
  const n = src.length;
  const out: SExpr[] = [];
  const stack: SList[] = [];
  const push = (e: SExpr) => (stack.length ? stack[stack.length - 1].items.push(e) : out.push(e));
  while (i < n) {
    const c = src[i];
    if (c === ';') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '(') {
      stack.push({ t: 'list', items: [] });
      i++;
    } else if (c === ')') {
      const l = stack.pop();
      if (!l) throw new Error(`Unbalanced ')' at ${i}`);
      push(l);
      i++;
    } else if (c === '"') {
      let s = '';
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n) {
          const e = src[i + 1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          i += 2;
        } else s += src[i++];
      }
      if (i >= n) throw new Error('Unterminated string');
      i++;
      push({ t: 'str', v: s });
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++;
    } else {
      const start = i;
      while (i < n && !' \t\r\n()";'.includes(src[i])) i++;
      const tok = src.slice(start, i);
      if (tok === '#t' || tok === '#f') push({ t: 'bool', v: tok === '#t' });
      else if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(tok)) push({ t: 'num', v: Number(tok), raw: tok });
      else push({ t: 'sym', v: tok });
    }
  }
  if (stack.length) throw new Error('Unbalanced "(": missing closing parenthesis');
  return out;
}

const escStr = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

export function writeSExpr(e: SExpr | SExpr[], indent = 0): string {
  if (Array.isArray(e)) return e.map((x) => writeSExpr(x, indent)).join('\n') + '\n';
  const pad = '  '.repeat(indent);
  switch (e.t) {
    case 'sym': return e.v;
    case 'str': return escStr(e.v);
    case 'num': return e.raw;
    case 'bool': return e.v ? '#t' : '#f';
    case 'list': {
      const simple = e.items.every((x) => x.t !== 'list');
      if (simple) return '(' + e.items.map((x) => writeSExpr(x, 0)).join(' ') + ')';
      const [head, ...rest] = e.items;
      return '(' + writeSExpr(head, 0) + rest.map((x) => '\n' + pad + '  ' + writeSExpr(x, indent + 1)).join('') + ')';
    }
  }
}

// ── Helpers for (name value...) property lists ─────────────────────────────
export const head = (l: SExpr): string | undefined => (l.t === 'list' && l.items[0]?.t === 'sym' ? l.items[0].v : undefined);
export const children = (l: SExpr, name?: string): SList[] =>
  l.t === 'list' ? (l.items.filter((x) => x.t === 'list' && (!name || head(x) === name)) as SList[]) : [];
export const child = (l: SExpr, name: string): SList | undefined => children(l, name)[0];

/** Value of a property `(name value)`; translation forms `(_ "text")` resolve to their text. */
export function prop(l: SExpr, name: string): string | number | boolean | undefined {
  const c = child(l, name);
  const v = c?.items[1];
  if (!v) return undefined;
  if (v.t === 'list' && head(v) === '_' && v.items[1]?.t === 'str') return v.items[1].v;
  return v.t === 'list' ? undefined : v.v;
}
export const numProp = (l: SExpr, name: string, def = 0): number => {
  const v = prop(l, name);
  return typeof v === 'number' ? v : def;
};
export const numbersOf = (l: SList | undefined): number[] => (l ? l.items.slice(1).filter((x) => x.t === 'num').map((x) => (x as { v: number }).v) : []);

export function setProp(l: SList, name: string, value: SAtom): void {
  const c = child(l, name);
  if (c) c.items = [c.items[0], value];
  else l.items.splice(1, 0, { t: 'list', items: [{ t: 'sym', v: name }, value] });
}
export const sym = (v: string): SAtom => ({ t: 'sym', v });
export const str = (v: string): SAtom => ({ t: 'str', v });
export const num = (v: number): SAtom => ({ t: 'num', v, raw: String(v) });
export const bool = (v: boolean): SAtom => ({ t: 'bool', v });
