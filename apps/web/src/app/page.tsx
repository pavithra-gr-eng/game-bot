'use client';

import Link from 'next/link';
import type { LevelLearningStatusDTO } from '@gaa/shared';
import { useEffect, useState } from 'react';
import { ago, usePoll } from '@/lib/api';
import { useGameId } from '@/lib/game';
import { Badge, Empty, ErrorBox, MockBadge, Panel, Stat, TrainingStatusBadge } from '@/components/ui';

export default function OverviewPage() {
  const { data: s, error } = usePoll<any>('/api/status', 3000);
  const [gameId] = useGameId();
  const studio = useStudioStatus();

  return (
    <main className="container">
      <h1>Game AI Learning &amp; Assistance Platform</h1>
      <p className="subtle" style={{ marginTop: 0 }}>
        The <b>Harness</b> controls sessions, modes, training and routing; the <b>AI Brain</b> (Mastra Super Agent, subagents, workflows,
        memory) provides the intelligence; <b>reinforcement learning</b> (Q-learning) learns policies; games plug in through replaceable adapters.
      </p>
      <ErrorBox error={error} />
      {!s ? (
        !error && <Empty>Loading status…</Empty>
      ) : (
        <div className="grid" style={{ gap: 16 }}>
          <div className="grid cols-4">
            <Stat label="Harness" value={<Badge tone="good">{s.harness.status}</Badge>} note={`up ${s.harness.uptimeSec}s`} />
            <Stat label="Games integrated" value={s.games.length} note={s.games.some((g: any) => g.isMock) ? 'includes development mock' : undefined} />
            <Stat label="Active training runs" value={s.harness.activeTrainingRuns.length} />
            <Stat
              label="LLM"
              value={s.brain.superAgent.llm.enabled ? <Badge tone="good">enabled</Badge> : <Badge tone="warning">off</Badge>}
              note={s.brain.superAgent.llm.reason}
            />
          </div>

          <div className="grid cols-2">
            <Panel title="AI Harness" tag="Central controller" accent="var(--c-harness)">
              <table>
                <tbody>
                  <tr><th>Started</th><td>{new Date(s.harness.startedAt).toLocaleString()}</td></tr>
                  <tr><th>Gameplay sessions</th><td>{s.harness.activeSessions}</td></tr>
                  <tr><th>Modes</th><td>{s.games.map((g: any) => <div key={g.gameId}><code>{g.gameId}</code>: <b>{g.mode.mode}</b> <span className="subtle small">{new Date(g.mode.since).getTime() > 0 ? `since ${ago(g.mode.since)}` : 'since start'}</span></div>)}</td></tr>
                  <tr><th>Responsibilities</th><td className="small">{s.harness.responsibilities.join(' · ')}</td></tr>
                </tbody>
              </table>
            </Panel>

            <Panel title="AI Brain" tag="Intelligence layer" accent="var(--c-brain)">
              <table>
                <tbody>
                  <tr><th>Framework</th><td>Mastra ({s.brain.agents.length} agents, {s.brain.workflows.length} workflows)</td></tr>
                  <tr><th>Mastra Studio</th><td>{studio === null ? <Badge>checking…</Badge> : studio ? <><Badge tone="good">running</Badge> <a href={STUDIO_URL} target="_blank" rel="noreferrer" className="small">open {STUDIO_URL.replace(/^https?:\/\//, '')} ↗</a> <span className="subtle small">same agents, workflows and data</span></> : <><Badge>not running</Badge> <span className="subtle small">start it with <code>npm run studio</code></span></>}</td></tr>
                  <tr><th>Super Agent requests</th><td>{s.brain.superAgent.requests} <span className="subtle small">({s.brain.superAgent.failures} failed, last {ago(s.brain.superAgent.lastRequestAt)})</span></td></tr>
                  <tr><th>LLM model</th><td><code>{s.brain.superAgent.llm.model}</code></td></tr>
                  <tr><th>Source priority</th><td className="small">RL policy → game memory → LLM → explicit uncertainty</td></tr>
                </tbody>
              </table>
            </Panel>
          </div>

          <Panel title="Super Agent & Subagents" tag="Agents" accent="var(--c-agents)">
            <table>
              <thead><tr><th>Agent</th><th>Role</th><th>Tools</th><th>Registered</th></tr></thead>
              <tbody>
                {s.brain.agents.map((a: any) => (
                  <tr key={a.id}>
                    <td><b>{a.name}</b><div className="subtle small mono">{a.id}</div></td>
                    <td>{a.role}</td>
                    <td className="mono">{a.tools.join(', ')}</td>
                    <td>{a.registered ? <Badge tone="good">yes</Badge> : <Badge tone="critical">no</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>

          <div className="grid cols-2">
            <Panel title="Workflows" tag="Mastra workflows" accent="var(--c-workflows)">
              <table>
                <thead><tr><th>Workflow</th><th>Steps</th><th className="num">Runs</th><th className="num">Failed</th><th className="num">Avg ms</th></tr></thead>
                <tbody>
                  {s.brain.workflows.map((w: any) => (
                    <tr key={w.id}>
                      <td><b className="mono">{w.id}</b><div className="subtle small">{w.description}</div></td>
                      <td className="small mono">{w.steps.join(' → ')}</td>
                      <td className="num">{w.stats?.runs ?? 0}</td>
                      <td className="num">{w.stats?.failures ?? 0}</td>
                      <td className="num">{w.stats?.avgMs ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="chart-caption">Counts are persisted runs; high-frequency gameplay-learning batches are traced in memory (see Observability).</div>
            </Panel>

            <Panel title="Memory" tag="Persistent memory" accent="var(--c-memory)">
              <div className="small subtle" style={{ marginBottom: 8 }}>{s.brain.memory.store} · conversations: {s.brain.memory.conversationStore}</div>
              <div className="grid cols-3" style={{ gap: 8 }}>
                {Object.entries(s.brain.memory.counts as Record<string, number>).map(([k, v]) => (
                  <Stat key={k} label={k.replace(/_/g, ' ')} value={v} />
                ))}
              </div>
            </Panel>
          </div>

          <div className="grid cols-2">
            <Panel title="Game Integration" tag="Adapters" accent="var(--c-games)">
              {s.games.map((g: any) => (
                <div key={g.gameId}>
                  <div className="row"><b>{g.name}</b> <MockBadge isMock={g.isMock} /> <Badge tone={g.running ? 'good' : 'neutral'}>{g.running ? 'running' : 'not running'}</Badge></div>
                  <div className="small subtle">adapter <code>{g.adapterId}</code> · window: {g.window.found ? `${g.window.title}` : 'not detected'}</div>
                  <div className="row small" style={{ marginTop: 6 }}>
                    {Object.entries(g.capabilities as Record<string, boolean>).map(([k, v]) => (
                      <Badge key={k} tone={v ? 'good' : 'neutral'}>{k}</Badge>
                    ))}
                  </div>
                </div>
              ))}
            </Panel>

            <Panel title="Reinforcement Learning" tag="Q-learning" accent="var(--c-rl)" actions={<Link href="/training">Training →</Link>}>
              <div className="small subtle" style={{ marginBottom: 8 }}>{s.reinforcementLearning.algorithm} · {s.reinforcementLearning.stateEncoder}</div>
              <table>
                <thead><tr><th>Level</th><th>Status</th><th className="num">States</th><th className="num">Human tr.</th><th className="num">AI tr.</th></tr></thead>
                <tbody>
                  {s.reinforcementLearning.levels.filter((l: LevelLearningStatusDTO) => l.gameId === gameId).map((l: LevelLearningStatusDTO & { name: string }) => (
                    <tr key={`${l.gameId}-${l.levelId}`}>
                      <td>{l.name}<div className="subtle small">{l.reason}</div></td>
                      <td><TrainingStatusBadge status={l.status} /></td>
                      <td className="num">{l.states}</td>
                      <td className="num">{l.humanTransitions}</td>
                      <td className="num">{l.aiTransitions}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="chart-caption">{s.reinforcementLearning.valueFunction}</div>
            </Panel>
          </div>
        </div>
      )}
    </main>
  );
}

const STUDIO_URL = process.env.NEXT_PUBLIC_STUDIO_URL ?? 'http://localhost:4111';

/** Mastra Studio runs as its own process (npm run studio); check whether it answers. */
function useStudioStatus(): boolean | null {
  const [up, setUp] = useState<boolean | null>(null);
  useEffect(() => {
    let stop = false;
    const check = () => fetch(`${STUDIO_URL}/api/agents`, { cache: 'no-store' }).then((r) => !stop && setUp(r.ok)).catch(() => !stop && setUp(false));
    void check();
    const t = setInterval(check, 15000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  return up;
}
