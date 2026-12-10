'use client';

import { useState } from 'react';
import { ago, usePoll } from '@/lib/api';
import { Badge, Empty, ErrorBox, Panel } from '@/components/ui';

export default function ObservabilityPage() {
  const [level, setLevel] = useState('info');
  const { data: logs, error } = usePoll<any[]>(`/api/observability/logs?limit=200&level=${level}`, 3000);
  const { data: wf } = usePoll<any>('/api/observability/workflows?limit=60', 3000);

  return (
    <main className="container">
      <h1>Observability</h1>
      <p className="subtle" style={{ marginTop: 0 }}>Workflow traces from the Super Agent orchestrator and structured logs from the Harness and AI Brain.</p>
      <ErrorBox error={error} />
      <div className="grid" style={{ gap: 16 }}>
        <Panel title="Workflow runs" tag="Mastra workflows" accent="var(--c-workflows)">
          {!wf?.recent?.length ? <Empty>No workflow runs since the server started.</Empty> : (
            <table>
              <thead><tr><th>When</th><th>Workflow</th><th>Status</th><th className="num">ms</th><th>Plan (Super Agent decision)</th><th>Steps</th></tr></thead>
              <tbody>
                {wf.recent.map((r: any) => (
                  <tr key={r.runId}>
                    <td className="small">{ago(r.startedAt)}</td>
                    <td className="mono">{r.workflowId}</td>
                    <td><Badge tone={r.status === 'success' ? 'good' : 'critical'}>{r.status}</Badge>{r.error && <div className="small" style={{ color: '#ffb3b3' }}>{r.error}</div>}</td>
                    <td className="num">{r.durationMs}</td>
                    <td className="small">{r.plan.reason}</td>
                    <td className="small mono">{r.steps.map((s: any) => `${s.id}:${s.status}`).join(' → ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
        <Panel title="Logs" tag="Structured logs" actions={
          <select value={level} onChange={(e) => setLevel(e.target.value)}>
            {['debug', 'info', 'warn', 'error'].map((l) => <option key={l}>{l}</option>)}
          </select>
        }>
          {!logs?.length ? <Empty>No log records.</Empty> : (
            <table>
              <thead><tr><th>Time</th><th>Level</th><th>Component</th><th>Message</th></tr></thead>
              <tbody>
                {logs.map((l, i) => (
                  <tr key={i}>
                    <td className="small mono">{new Date(l.ts).toLocaleTimeString()}</td>
                    <td><Badge tone={l.level === 'error' ? 'critical' : l.level === 'warn' ? 'warning' : 'neutral'}>{l.level}</Badge></td>
                    <td className="mono small">{l.component}</td>
                    <td className="small">{l.message}{l.data && <div className="mono subtle">{JSON.stringify(l.data).slice(0, 240)}</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </main>
  );
}
