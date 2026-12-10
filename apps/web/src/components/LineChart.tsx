'use client';

import { useMemo, useRef, useState } from 'react';

export interface Point {
  x: number;
  y: number;
}

/**
 * Single-series, single-axis line chart (hand-written SVG) with a crosshair tooltip.
 * Different measures go in separate charts — never a dual axis.
 */
export function LineChart(props: {
  points: Point[];
  xLabel: string;
  yLabel: string;
  formatY?: (y: number) => string;
  yDomain?: [number, number];
  /** Optional horizontal reference line (e.g. target success rate). */
  reference?: { y: number; label: string };
  color?: string;
  height?: number;
  ariaLabel: string;
  showMarkers?: boolean;
}) {
  const { points, formatY = (y) => y.toFixed(1), height = 220, color = 'var(--series-1)' } = props;
  const W = 640;
  const H = height;
  const m = { l: 48, r: 16, t: 12, b: 32 };
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);

  const { sx, sy, yTicks, xTicks, path } = useMemo(() => {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const x0 = Math.min(...xs, 0);
    const x1 = Math.max(...xs, 1);
    let [y0, y1] = props.yDomain ?? [Math.min(...ys, props.reference?.y ?? Infinity), Math.max(...ys, props.reference?.y ?? -Infinity)];
    if (!Number.isFinite(y0) || !Number.isFinite(y1)) [y0, y1] = [0, 1];
    if (y0 === y1) [y0, y1] = [y0 - 1, y1 + 1];
    const pad = props.yDomain ? 0 : (y1 - y0) * 0.05;
    y0 -= pad;
    y1 += pad;
    const sx = (x: number) => m.l + ((x - x0) / (x1 - x0 || 1)) * (W - m.l - m.r);
    const sy = (y: number) => H - m.b - ((y - y0) / (y1 - y0)) * (H - m.t - m.b);
    const yTicks = niceTicks(y0, y1, 4);
    const xTicks = niceTicks(x0, x1, 5).filter((x) => Number.isInteger(x));
    const path = points.map((p, i) => `${i ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join('');
    return { sx, sy, yTicks, xTicks, path };
  }, [points, props.yDomain, props.reference, H]);

  if (points.length === 0) return <div className="empty">No data yet.</div>;

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = ref.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bd = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(sx(p.x) - px);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    setHover(best);
  };

  const hp = hover !== null ? points[hover] : null;
  return (
    <div className="chart">
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={props.ariaLabel} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {yTicks.map((t) => (
          <g key={`y${t}`}>
            <line x1={m.l} x2={W - m.r} y1={sy(t)} y2={sy(t)} stroke="#2a2a2a" strokeWidth={1} />
            <text x={m.l - 6} y={sy(t) + 4} textAnchor="end" fontSize={11} fill="var(--text-secondary)">{formatY(t)}</text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={`x${t}`} x={sx(t)} y={H - m.b + 16} textAnchor="middle" fontSize={11} fill="var(--text-secondary)">{t}</text>
        ))}
        <text x={W - m.r} y={H - 4} textAnchor="end" fontSize={11} fill="var(--text-secondary)">{props.xLabel}</text>
        <text x={m.l} y={m.t - 2} fontSize={11} fill="var(--text-secondary)">{props.yLabel}</text>
        {props.reference && (
          <g>
            <line x1={m.l} x2={W - m.r} y1={sy(props.reference.y)} y2={sy(props.reference.y)} stroke="var(--text-secondary)" strokeDasharray="4 4" strokeWidth={1} />
            <text x={W - m.r} y={sy(props.reference.y) - 4} textAnchor="end" fontSize={11} fill="var(--text-secondary)">{props.reference.label}</text>
          </g>
        )}
        <path d={path} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {props.showMarkers && points.map((p, i) => <circle key={i} cx={sx(p.x)} cy={sy(p.y)} r={4} fill={color} stroke="var(--surface-1)" strokeWidth={2} />)}
        {hp && (
          <g>
            <line x1={sx(hp.x)} x2={sx(hp.x)} y1={m.t} y2={H - m.b} stroke="var(--text-secondary)" strokeWidth={1} />
            <circle cx={sx(hp.x)} cy={sy(hp.y)} r={5} fill={color} stroke="var(--surface-1)" strokeWidth={2} />
          </g>
        )}
      </svg>
      {hp && (
        <div className="tooltip" style={{ left: `${(sx(hp.x) / W) * 100}%`, top: `${(sy(hp.y) / H) * 100}%` }}>
          {props.xLabel} {hp.x}: <b>{formatY(hp.y)}</b>
        </div>
      )}
    </div>
  );
}

function niceTicks(min: number, max: number, count: number): number[] {
  const span = max - min;
  if (span <= 0) return [min];
  const step0 = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => span / s <= count) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(Number(v.toFixed(10)));
  return out;
}
