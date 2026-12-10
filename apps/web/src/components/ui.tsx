'use client';

import { TRAINING_STATUS_LABELS, type TrainingStatus } from '@gaa/shared';
import type { ReactNode } from 'react';

export function Panel(props: { title: ReactNode; tag?: string; accent?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className={`panel ${props.accent ? 'accent' : ''}`} style={props.accent ? ({ '--accent': props.accent } as React.CSSProperties) : undefined}>
      <div className="panel-title">
        <div>
          {props.tag && <div className="tag">{props.tag}</div>}
          <h2 style={{ margin: 0 }}>{props.title}</h2>
        </div>
        {props.actions}
      </div>
      {props.children}
    </section>
  );
}

export function Stat(props: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="stat">
      <div className="label">{props.label}</div>
      <div className="value">{props.value}</div>
      {props.note && <div className="note">{props.note}</div>}
    </div>
  );
}

export type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`badge ${tone}`}>
      <span className="dot" aria-hidden />
      {children}
    </span>
  );
}

const STATUS_TONE: Record<TrainingStatus, Tone> = {
  not_trained: 'neutral',
  training: 'info',
  learning: 'info',
  evaluation: 'warning',
  trained_checkpoint_available: 'good',
  continuing_learning: 'info',
};

export function TrainingStatusBadge({ status }: { status: TrainingStatus }) {
  return <Badge tone={STATUS_TONE[status] ?? 'neutral'}>{TRAINING_STATUS_LABELS[status] ?? status}</Badge>;
}

export function MockBadge({ isMock }: { isMock: boolean }) {
  return isMock ? <span className="badge mock">DEV MOCK</span> : null;
}

export function ErrorBox({ error }: { error: string | null | undefined }) {
  return error ? <div className="error-box">{error}</div> : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
