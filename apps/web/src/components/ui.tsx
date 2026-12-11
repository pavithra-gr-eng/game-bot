'use client';

import type { ReactNode } from 'react';

export function Panel(props: { title: ReactNode; right?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={`panel ${props.className ?? ''}`}>
      <div className="panel-head">
        <h2>{props.title}</h2>
        {props.right}
      </div>
      {props.children}
    </section>
  );
}

export type Tone = 'good' | 'warning' | 'critical' | 'info' | 'neutral';

export function Dot({ tone = 'neutral', pulse = false }: { tone?: Tone; pulse?: boolean }) {
  return <span className={`dot ${tone} ${pulse ? 'pulse' : ''}`} aria-hidden />;
}

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className="badge">
      <Dot tone={tone} />
      {children}
    </span>
  );
}
