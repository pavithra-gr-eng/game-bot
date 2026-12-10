'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { GameManifest, GameObservation } from '@gaa/shared';
import { api, usePoll } from '@/lib/api';
import { useGameId } from '@/lib/game';
import { FloatingChat } from '@/components/FloatingChat';
import { Badge, ErrorBox } from '@/components/ui';

/**
 * Companion window: keep it open beside the game while you play. It shows what the platform sees (live context),
 * records your play when observation is on, and keeps the AI assistant at hand. It never sends input to the game.
 */
export default function CompanionPage() {
  const [gameId] = useGameId();
  const { data: manifest } = usePoll<GameManifest>(`/api/games/${gameId}/manifest`, 0);
  const { data: live, refresh: refreshLive } = usePoll<any>(`/api/games/${gameId}/live`, 2000);
  const { data: ctx } = usePoll<{ observation: GameObservation | null }>(manifest && !manifest.isMock ? `/api/games/${gameId}/context` : null, 2000);
  const { data: learning } = usePoll<any>(`/api/games/${gameId}/learning`, 3000);
  const [frame, setFrame] = useState<string | null>(null);
  const [showView, setShowView] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Player mode (?view=chat): only the assistant chat, for the small always-on-top window over the game.
  const [chatOnly, setChatOnly] = useState(false);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('view') === 'chat') { setChatOnly(true); setShowView(false); }
  }, []);
  const boundsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showView || !live?.window?.found) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<{ frame: { data: string; format: string } | null }>(`/api/games/${gameId}/frame`);
        if (!stop && r.frame?.format === 'png') setFrame(`data:image/png;base64,${r.frame.data}`);
      } catch { /* window closed */ }
    };
    void tick();
    const t = setInterval(tick, 1500);
    return () => { stop = true; clearInterval(t); };
  }, [gameId, showView, live?.window?.found]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); await refreshLive(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const obs = ctx?.observation ?? null;
  const observing = !!live?.session;
  const nearby = useMemo(() => {
    if (!obs?.player) return [];
    const p = obs.player.position;
    return obs.entities
      .map((e) => ({ e, dx: e.position.x - p.x, dy: e.position.y - p.y }))
      .filter((n) => n.dx > -2 && n.dx < 14)
      .sort((a, b) => Math.abs(a.dx) - Math.abs(b.dx))
      .slice(0, 6);
  }, [obs]);
  const levelName = (id?: string | null) => manifest?.levels.find((l) => l.id === id)?.name ?? id ?? '-';
  const levelStats = learning?.levels?.find((l: any) => l.levelId === (live?.levelContext ?? obs?.levelId));
  const sessionEvents = useMemo(() => {
    const c: Record<string, number> = {};
    for (const e of learning?.recentEvents ?? []) if (e.sessionId === live?.session?.sessionId) c[e.type] = (c[e.type] ?? 0) + 1;
    return c;
  }, [learning, live?.session?.sessionId]);

  if (manifest?.isMock) {
    return <main className="companion"><div className="panel">The companion is for real games played in their own window. Select SuperTux in the dashboard's Game selector.</div></main>;
  }

  if (chatOnly) {
    return (
      <main className="companion" ref={boundsRef} style={{ padding: 6 }}>
        <div className="row" style={{ gap: 6, marginBottom: 6 }}>
          <select value={live?.levelContext ?? ''} disabled={busy} aria-label="Level you are playing" style={{ flex: 1, minWidth: 0 }} onChange={(e) => act(() => api(`/api/games/${gameId}/level-context`, { body: { levelId: e.target.value || null } }))}>
            <option value="">Which level are you playing?</option>
            {manifest?.levels.map((l) => <option key={l.id} value={l.id}>{l.index}. {l.name}</option>)}
          </select>
          {live?.window?.found ? <Badge tone="good">game detected</Badge> : <Badge tone="warning">game not running</Badge>}
        </div>
        <ErrorBox error={error} />
        <FloatingChat gameId={gameId} boundsRef={boundsRef} docked height="calc(100vh - 56px)" />
      </main>
    );
  }

  return (
    <main className="companion" ref={boundsRef}>
      <div className="companion-head">
        <b>{manifest?.name ?? '…'} companion</b>
        {live?.window?.found ? <Badge tone="good">game window detected</Badge> : <Badge tone="warning">game not running</Badge>}
        {live?.grant ? <Badge tone="critical">AI control allowed</Badge> : <Badge tone="good">AI control off</Badge>}
      </div>
      <ErrorBox error={error} />

      <div className="companion-grid">
        <section className="panel companion-col">
          <div className="row">
            <select value={live?.levelContext ?? ''} disabled={busy} aria-label="Level you are playing" onChange={(e) => act(() => api(`/api/games/${gameId}/level-context`, { body: { levelId: e.target.value || null } }))}>
              <option value="">Level you are playing…</option>
              {manifest?.levels.map((l) => <option key={l.id} value={l.id}>{l.index}. {l.name}</option>)}
            </select>
            {!observing ? (
              <button className="primary" disabled={busy || !live?.window?.found} title={live?.window?.found ? '' : 'Open SuperTux first'} onClick={() => act(() => api(`/api/games/${gameId}/play/start`, { body: {} }))}>● Record my play</button>
            ) : (
              <button className="danger" disabled={busy} onClick={() => act(() => api(`/api/games/${gameId}/play/stop`, { body: {} }))}>■ Stop recording</button>
            )}
          </div>

          <div className="companion-stats">
            <div><span className="subtle">Screen</span><b>{obs?.screen ?? '-'}</b></div>
            <div><span className="subtle">Level</span><b>{levelName(obs?.levelId ?? live?.levelContext)}</b></div>
            <div><span className="subtle">Progress</span><b>{typeof obs?.progress === 'number' ? `${Math.round(obs.progress * 100)}%` : '-'}</b></div>
            <div><span className="subtle">Tux</span><b>{obs?.player ? `x ${obs.player.position.x.toFixed(1)} · y ${obs.player.position.y.toFixed(1)}` : 'not seen'}</b></div>
          </div>
          {typeof obs?.progress === 'number' && <div className="progress"><div style={{ width: `${Math.round(obs.progress * 100)}%` }} /></div>}

          <h3>Around you</h3>
          {nearby.length === 0 ? <div className="empty small">{obs?.screen === 'playing' ? 'Nothing recognised nearby.' : 'Waiting for gameplay on screen…'}</div> : (
            <table className="small">
              <tbody>{nearby.map(({ e, dx, dy }) => <tr key={e.id}><td>{e.type}</td><td className="subtle">{e.kind}</td><td className="num">{dx >= 0 ? '+' : ''}{dx.toFixed(1)}</td><td className="num">{dy >= 0 ? '+' : ''}{dy.toFixed(1)}</td></tr>)}</tbody>
            </table>
          )}

          <h3>Learning from your play</h3>
          <div className="companion-stats">
            <div><span className="subtle">This session</span><b>{live?.session ? `${live.session.passiveSteps} steps` : 'not recording'}</b></div>
            <div><span className="subtle">Deaths / restarts</span><b>{live?.session ? `${sessionEvents.player_died ?? 0} / ${sessionEvents.level_started ?? 0}` : '-'}</b></div>
            <div><span className="subtle">Coins</span><b>{live?.session ? sessionEvents.coin_collected ?? 0 : '-'}</b></div>
            <div><span className="subtle">Level transitions (saved)</span><b>{levelStats ? `${levelStats.humanTransitions} · ${levelStats.states} states` : '0'}</b></div>
          </div>

          <label className="row small" style={{ marginTop: 8 }}><input type="checkbox" checked={showView} onChange={(e) => setShowView(e.target.checked)} /> show what the platform sees</label>
          {showView && frame && <img src={frame} alt="Latest screenshot of the game window" style={{ width: '100%', borderRadius: 6, marginTop: 4 }} />}
        </section>

        <section className="companion-col">
          <FloatingChat gameId={gameId} boundsRef={boundsRef} docked height="var(--companion-chat-h)" />
        </section>
      </div>
    </main>
  );
}
