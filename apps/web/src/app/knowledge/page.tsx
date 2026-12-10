'use client';

import { useState } from 'react';
import { ago, usePoll } from '@/lib/api';
import { useGameId } from '@/lib/game';
import { Badge, Empty, ErrorBox, Panel, Stat } from '@/components/ui';

const CATEGORIES = ['', 'overview', 'control', 'object', 'enemy', 'obstacle', 'level', 'strategy', 'general'];

export default function KnowledgePage() {
  const [gameId] = useGameId();
  const [category, setCategory] = useState('');
  const { data: knowledge, error } = usePoll<any[]>(`/api/games/${gameId}/knowledge${category ? `?category=${category}` : ''}`, 5000);
  const { data: objects } = usePoll<any[]>(`/api/games/${gameId}/objects`, 4000);
  const { data: history } = usePoll<any>(`/api/games/${gameId}/history`, 4000);

  return (
    <main className="container">
      <h1>Game-specific Knowledge &amp; Player History</h1>
      <p className="subtle" style={{ marginTop: 0 }}>Everything here is scoped to <code>{gameId}</code>. Each integrated game has its own isolated memory.</p>
      <ErrorBox error={error} />
      <div className="grid" style={{ gap: 16 }}>
        {history && (
          <div className="grid cols-4">
            {Object.entries(history.counts as Record<string, number>).slice(0, 8).map(([k, v]) => <Stat key={k} label={k.replace(/_/g, ' ')} value={v} />)}
          </div>
        )}

        <div className="grid cols-2">
          <Panel title="Object & enemy knowledge" tag="Learned from gameplay" accent="var(--c-memory)">
            {!objects?.length ? <Empty>No objects observed yet. Play the game to build this knowledge.</Empty> : (
              <table>
                <thead><tr><th>Level</th><th>Object</th><th>Kind</th><th className="num">Seen</th><th className="num">Encounters</th><th className="num">Defeated</th><th className="num">Deaths caused</th></tr></thead>
                <tbody>
                  {objects.map((o) => (
                    <tr key={`${o.levelId}-${o.entityType}`}>
                      <td>{o.levelId}</td><td><b>{o.entityType}</b></td><td>{o.kind}</td>
                      <td className="num">{o.seenCount}</td><td className="num">{o.encounterCount}</td><td className="num">{o.defeatedCount}</td><td className="num">{o.deathsCaused}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Panel>

          <Panel title="Player gameplay history" tag="Player behaviour" accent="var(--c-agents)">
            {!history?.sessions?.length ? <Empty>No human gameplay recorded yet.</Empty> : (
              <table>
                <thead><tr><th>Session</th><th>Level</th><th className="num">Steps</th><th className="num">Deaths</th><th className="num">Progress</th><th>Outcome</th><th>Started</th></tr></thead>
                <tbody>
                  {history.sessions.slice(0, 15).map((s: any) => (
                    <tr key={s.id}>
                      <td className="mono small">{s.id}</td><td>{s.levelId ?? '—'}</td><td className="num">{s.steps}</td><td className="num">{s.deaths}</td>
                      <td className="num">{Math.round(s.maxProgress * 100)}%</td>
                      <td>{s.outcome ? <Badge tone={s.outcome === 'success' ? 'good' : 'serious'}>{s.outcome}</Badge> : <span className="subtle">{s.endedAt ? 'ended' : 'in progress'}</span>}</td>
                      <td className="small">{ago(s.startedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {history?.actions?.length > 0 && (
              <div className="small subtle" style={{ marginTop: 8 }}>Most used actions: {history.actions.slice(0, 6).map((a: any) => `${a.actionId} (${a.count})`).join(', ')}</div>
            )}
          </Panel>
        </div>

        <div className="grid cols-2">
          <Panel title="Successful & unsuccessful strategies" tag="Strategy memory">
            {!history?.strategies?.length ? <Empty>No strategies recorded yet.</Empty> : (
              <ul className="clean">
                {history.strategies.map((s: any) => (
                  <li key={s.id}><Badge tone={s.outcome === 'success' ? 'good' : 'serious'}>{s.outcome}</Badge> {s.description} <span className="subtle small">· {s.source} · ×{s.count}</span></li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title="Previous questions & hints" tag="Conversation memory">
            {!history?.questions?.length && !history?.hints?.length ? <Empty>No questions or hints yet.</Empty> : (
              <ul className="clean">
                {history?.questions?.slice(0, 8).map((q: any) => (
                  <li key={q.id}><b>Q:</b> {q.question} <span className="subtle small">({q.intent} → {q.source}, {ago(q.createdAt)})</span></li>
                ))}
                {history?.hints?.slice(0, 8).map((h: any) => (
                  <li key={h.id}><b>Hint:</b> {h.text} <span className="subtle small">({h.kind} · {h.source}, {ago(h.createdAt)})</span></li>
                ))}
              </ul>
            )}
          </Panel>
        </div>

        <Panel title="Game knowledge" tag="Knowledge memory" accent="var(--c-memory)" actions={
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => <option key={c} value={c}>{c || 'all categories'}</option>)}
          </select>
        }>
          {!knowledge?.length ? <Empty>No knowledge in this category.</Empty> : (
            <table>
              <thead><tr><th>Category</th><th>Title</th><th>Content</th><th>Source</th><th className="num">Conf.</th><th className="num">Used</th></tr></thead>
              <tbody>
                {knowledge.map((k) => (
                  <tr key={k.id}>
                    <td>{k.category}</td><td><b>{k.title}</b></td><td className="small">{k.content}</td>
                    <td><Badge tone={k.source === 'adapter' ? 'neutral' : 'info'}>{k.source}</Badge></td>
                    <td className="num">{k.confidence.toFixed(2)}</td><td className="num">{k.uses}</td>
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
