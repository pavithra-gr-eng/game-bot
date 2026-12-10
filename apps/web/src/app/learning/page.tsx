'use client';

import { usePoll, ago } from '@/lib/api';
import { useGameId } from '@/lib/game';
import { Badge, Empty, Panel, Stat, TrainingStatusBadge } from '@/components/ui';

/** Everything the platform has learned from watching *you* play: stored in SQLite, so it survives restarts. */
export default function LearningPage() {
  const [gameId] = useGameId();
  const { data: d, error } = usePoll<any>(`/api/games/${gameId}/learning`, 3000);

  if (error) return <main className="container"><div className="panel">Could not load learning data: {error}</div></main>;
  if (!d) return <main className="container"><div className="panel">Loading…</div></main>;

  const totalEvents = (d.eventCounts as { type: string; count: number }[]).reduce((s, e) => s + e.count, 0);
  const totalActions = (d.actions as { actionId: string; count: number }[]).reduce((s, a) => s + a.count, 0);
  const maxAction = Math.max(1, ...d.actions.map((a: any) => a.count));

  return (
    <main className="container">
      <h1>Human gameplay learning</h1>
      <p className="subtle" style={{ marginTop: 0 }}>What the platform has recorded and learned from your own play of <code>{gameId}</code>.</p>
      <div className="grid" style={{ gap: 16 }}>
      <div className="grid cols-4">
        <Stat label="Human transitions (saved)" value={d.experiences.human} note="state → action → next state, used by RL" />
        <Stat label="Recorded key actions" value={totalActions} />
        <Stat label="Gameplay events" value={totalEvents} note="deaths, restarts, coins…" />
        <Stat label="Recorded sessions" value={d.sessions.length} note={d.activeSession ? <Badge tone="good">recording now</Badge> : 'not recording'} />
      </div>

      <div className="panel small subtle" >
        Stored in <code>{d.database}</code>, so it survives server restarts. Only your own play is recorded here (source = human); AI actions are never counted as yours.
        {' '}Automatic AI evaluation after your sessions is <b>{d.autoEvaluation ? 'on' : 'off'}</b>
        {d.autoEvaluation ? '' : ' (no AI episodes are run while you play)'}. AI control of your game stays off unless you grant it on the Play page.
      </div>

      <div className="grid cols-2">
        <Panel title="What each level has learned from you">
          {d.levels.length === 0 ? <Empty>No human transitions yet. Open the companion, choose your level, press “Record my play”, then play.</Empty> : (
            <table>
              <thead><tr><th>Level</th><th className="num">Human transitions</th><th className="num">States</th><th>Status</th></tr></thead>
              <tbody>{d.levels.map((l: any) => (
                <tr key={l.levelId}><td>{l.index}. {l.name}</td><td className="num">{l.humanTransitions}</td><td className="num">{l.states}</td><td><TrainingStatusBadge status={l.status} /></td></tr>
              ))}</tbody>
            </table>
          )}
        </Panel>

        <Panel title="Your actions">
          {d.actions.length === 0 ? <Empty>No actions recorded yet.</Empty> : d.actions.map((a: any) => (
            <div key={a.actionId} className="row small" style={{ marginBottom: 4 }}>
              <span style={{ width: 90 }}>{a.actionId}</span>
              <div className="progress" style={{ flex: 1, marginTop: 0 }}><div style={{ width: `${(a.count / maxAction) * 100}%` }} /></div>
              <span className="num" style={{ width: 40, textAlign: 'right' }}>{a.count}</span>
            </div>
          ))}
        </Panel>

        <Panel title="Events from your play">
          {d.eventCounts.length === 0 ? <Empty>No events yet (deaths, restarts, coins and level completions appear here).</Empty> : (
            <table className="small"><tbody>{d.eventCounts.map((e: any) => <tr key={e.type}><td>{e.type}</td><td className="num">{e.count}</td></tr>)}</tbody></table>
          )}
          {d.deathCauses.length > 0 && <>
            <h3>Death causes</h3>
            <table className="small"><tbody>{d.deathCauses.map((c: any) => <tr key={c.levelId + c.cause}><td>{c.cause}</td><td className="subtle">{c.levelId}</td><td className="num">{c.count}</td></tr>)}</tbody></table>
          </>}
        </Panel>

        <Panel title="Sessions">
          {d.sessions.length === 0 ? <Empty>No recorded sessions.</Empty> : (
            <table className="small">
              <thead><tr><th>Started</th><th>Level</th><th className="num">Steps</th><th className="num">Deaths</th><th className="num">Best progress</th></tr></thead>
              <tbody>{d.sessions.map((s: any) => (
                <tr key={s.id}><td>{ago(s.startedAt)}</td><td>{s.levelId ?? '-'}</td><td className="num">{s.steps}</td><td className="num">{s.deaths}</td><td className="num">{Math.round((s.maxProgress ?? 0) * 100)}%</td></tr>
              ))}</tbody>
            </table>
          )}
        </Panel>
      </div>

      <div className="grid cols-2">
        <Panel title="Recent movement trace" tag="latest 60">
          {d.recentActions.length === 0 ? <Empty>Nothing recorded yet.</Empty> : (
            <div style={{ maxHeight: 360, overflow: 'auto' }}>
              <table className="small">
                <thead><tr><th>When</th><th>Level</th><th className="num">Tick</th><th>Action</th><th>Keys</th><th className="num">x</th><th className="num">y</th><th className="num">Reward</th></tr></thead>
                <tbody>{d.recentActions.map((a: any, i: number) => (
                  <tr key={i}><td>{ago(a.createdAt)}</td><td className="subtle">{a.levelId}</td><td className="num">{a.tick}</td><td>{a.actionId}</td><td className="subtle">{a.keys ?? '-'}</td>
                    <td className="num">{a.x == null ? '-' : a.x.toFixed(1)}</td><td className="num">{a.y == null ? '-' : a.y.toFixed(1)}</td><td className="num">{a.reward?.toFixed(2)}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </Panel>
        <Panel title="Recent events" tag="latest 40">
          {d.recentEvents.length === 0 ? <Empty>No events yet.</Empty> : (
            <div style={{ maxHeight: 360, overflow: 'auto' }}>
              <table className="small">
                <thead><tr><th>When</th><th>Event</th><th>Level</th><th>Detail</th></tr></thead>
                <tbody>{d.recentEvents.map((e: any) => (
                  <tr key={e.id}><td>{ago(e.createdAt)}</td><td>{e.type}</td><td className="subtle">{e.levelId}</td><td className="subtle">{[e.entityType, e.cause, e.x != null ? `x ${e.x.toFixed(1)}` : null].filter(Boolean).join(' · ') || '-'}</td></tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
      </div>
    </main>
  );
}
