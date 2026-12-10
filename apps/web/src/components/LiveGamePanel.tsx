'use client';

import { useEffect, useMemo, useState } from 'react';
import type { GameManifest, GameObservation } from '@gaa/shared';
import { api, usePoll } from '@/lib/api';
import { Badge, ErrorBox, Panel, Stat } from './ui';

interface LiveStatus {
  gameId: string;
  window: { found: boolean; title?: string; bounds?: { x: number; y: number; width: number; height: number } };
  running: boolean;
  levelContext: string | null;
  session: null | { sessionId: string; levelId?: string; steps: number; deaths: number; totalReward: number; maxProgress: number; passive: boolean; passiveSteps: number };
  mode: string;
  liveControlSupported: boolean;
  grant: null | { grantedAt: string; expiresAt: string; reason: string };
  isolation: string;
  trainingExecution: string[];
  humanInput: string;
}

const TTL_OPTIONS: Array<[number, string]> = [[5 * 60_000, '5 minutes'], [15 * 60_000, '15 minutes'], [60 * 60_000, '1 hour']];

/**
 * Dashboard for a real game running in its own window (generic: driven by the adapter's capabilities).
 * The player plays in the game's own window; this page shows what the platform sees and learns.
 */
export function LiveGamePanel({ gameId, manifest, assistant }: { gameId: string; manifest: GameManifest; assistant?: React.ReactNode }) {
  const { data: live, error: liveError, refresh } = usePoll<LiveStatus>(`/api/games/${gameId}/live`, 2000);
  const observing = !!live?.session;
  const { data: obsData } = usePoll<{ observation: GameObservation | null }>(observing ? `/api/games/${gameId}/observation` : null, 1000);
  const [frame, setFrame] = useState<string | null>(null);
  const [frameInfo, setFrameInfo] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ttl, setTtl] = useState(TTL_OPTIONS[0][0]);
  const [liveView, setLiveView] = useState(true);

  // Live view: background screenshots of the game window (never brings it to the front).
  useEffect(() => {
    if (!liveView || !live?.window.found) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<{ frame: { data: string; width: number; height: number; format: string } | null }>(`/api/games/${gameId}/frame`);
        if (!stop && r.frame?.format === 'png') {
          setFrame(`data:image/png;base64,${r.frame.data}`);
          setFrameInfo(`${r.frame.width}×${r.frame.height} · ${new Date().toLocaleTimeString()}`);
        }
      } catch {
        /* window closed: status poll reports it */
      }
    };
    void tick();
    const t = setInterval(tick, 1000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [gameId, liveView, live?.window.found]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const setLevel = (levelId: string) => act(() => api(`/api/games/${gameId}/level-context`, { body: { levelId: levelId || null } }));
  const startObserving = () => {
    if (!live?.window.found && !window.confirm(`${manifest.name} is not running. Start it now with your normal settings and profile?`)) return;
    return act(() => api(`/api/games/${gameId}/play/start`, { body: {} }));
  };
  const stopObserving = () => act(() => api(`/api/games/${gameId}/play/stop`, { body: {} }));
  const grant = () => {
    const minutes = Math.round(ttl / 60_000);
    const ok = window.confirm(
      `Allow the AI to send keyboard input to YOUR ${manifest.name} window for ${minutes} minutes?\n\n` +
        'Only grant this if you want the AI to play in your own game window. Training never needs it: it runs in a separate, isolated game process. ' +
        'You can revoke the permission at any time.',
    );
    if (!ok) return;
    return act(() => api(`/api/games/${gameId}/control-permission`, { body: { confirm: true, ttlMs: ttl, reason: 'granted from the dashboard' } }));
  };
  const revoke = () => act(() => api(`/api/games/${gameId}/control-permission`, { method: 'DELETE' }));

  const obs = obsData?.observation ?? null;
  const kinds = useMemo(() => {
    const c: Record<string, number> = {};
    for (const e of obs?.entities ?? []) c[e.kind] = (c[e.kind] ?? 0) + 1;
    return c;
  }, [obs]);
  const nearest = useMemo(() => {
    if (!obs?.player) return [];
    const p = obs.player.position;
    return [...obs.entities]
      .filter((e) => e.position.x >= p.x - 1)
      .map((e) => ({ e, d: Math.hypot(e.position.x - p.x, e.position.y - p.y) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 6);
  }, [obs]);
  const levelName = (id: string | null | undefined) => manifest.levels.find((l) => l.id === id)?.name ?? id ?? '—';
  const expiresIn = live?.grant ? Math.max(0, Math.round((Date.parse(live.grant.expiresAt) - Date.now()) / 60_000)) : 0;

  return (
    <div className="grid" style={{ gap: 16 }}>
      <ErrorBox error={liveError ?? error} />
      <div className="grid cols-4">
        <Stat label="Game window" value={live?.window.found ? <Badge tone="good">detected</Badge> : <Badge tone="warning">not running</Badge>} note={live?.window.bounds ? `${live.window.bounds.width}×${live.window.bounds.height}` : 'start the game yourself, or from here'} />
        <Stat label="Level you are playing" value={levelName(live?.levelContext)} note="tells perception which map to read" />
        <Stat label="Observation" value={observing ? <Badge tone="info">recording your play</Badge> : <Badge>off</Badge>} note={live?.session ? `${live.session.passiveSteps} human steps · ${live.session.deaths} deaths` : 'nothing is recorded'} />
        <Stat
          label="AI control of your window"
          value={live?.grant ? <Badge tone="critical">ALLOWED · {expiresIn} min left</Badge> : <Badge tone="good">not allowed</Badge>}
          note={live?.isolation === 'separate-process' ? 'training uses a separate game process' : `isolation: ${live?.isolation ?? '—'}`}
        />
      </div>

      <div className="grid" style={{ alignItems: 'start', gridTemplateColumns: 'minmax(0, 2fr) minmax(320px, 1fr)' }}>
        <Panel title={`${manifest.name}: live view`} tag="Play in the game window itself; this view follows it" actions={
          <label className="row small"><input type="checkbox" checked={liveView} onChange={(e) => setLiveView(e.target.checked)} /> update every second</label>
        }>
          {live?.window.found && frame ? (
            <>
              <img src={frame} alt={`Screenshot of the ${manifest.name} window`} style={{ width: '100%', borderRadius: 6, imageRendering: 'auto' }} />
              <div className="chart-caption">{frameInfo}. Captured without bringing the window to the front.</div>
            </>
          ) : (
            <div className="empty">{live?.window.found ? 'Waiting for the first screenshot…' : `${manifest.name} is not running.`}</div>
          )}
        </Panel>
        <div>{assistant}</div>
      </div>

      <div className="grid">
        <Panel title="Your gameplay" tag="Observation & learning">
          <div className="row" style={{ marginBottom: 10 }}>
            <label className="field" style={{ minWidth: 260 }}>
              Level you are playing
              <select value={live?.levelContext ?? ''} disabled={busy} onChange={(e) => setLevel(e.target.value)}>
                <option value="">— choose the level —</option>
                {manifest.levels.map((l) => <option key={l.id} value={l.id}>{l.index}. {l.name}</option>)}
              </select>
            </label>
            {!observing ? (
              <button className="primary" disabled={busy || live?.mode === 'training' || live?.mode === 'evaluating'} onClick={startObserving}>Start observing my play</button>
            ) : (
              <button className="danger" disabled={busy} onClick={stopObserving}>Stop observing</button>
            )}
          </div>
          <p className="small subtle" style={{ marginTop: 0 }}>
            Play in the {manifest.name} window as usual. While it has focus, your keys are read (never sent) and each step is stored as <b>human</b> gameplay
            for the level you chose; nothing is recorded when the window is in the background. Choose the level first so screenshots can be matched to its map.
          </p>
          {observing && (
            <div className="grid cols-2" style={{ gap: 8 }}>
              <Stat label="Screen" value={obs?.screen ?? '—'} note={obs?.levelId ? levelName(obs.levelId) : undefined} />
              <Stat label="Progress" value={typeof obs?.progress === 'number' ? `${Math.round(obs.progress * 100)}%` : '—'} note={live?.session ? `best ${Math.round(live.session.maxProgress * 100)}%` : undefined} />
              <Stat label="Recognised" value={Object.keys(kinds).length ? Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(' · ') : '—'} note={obs?.player ? `you: x ${obs.player.position.x.toFixed(1)}, y ${obs.player.position.y.toFixed(1)} tiles` : 'player not found on screen'} />
              <Stat label="Recorded" value={live?.session?.passiveSteps ?? 0} note={`human steps · reward ${live?.session?.totalReward.toFixed(1) ?? '0'}`} />
            </div>
          )}
          {observing && nearest.length > 0 && (
            <table className="small" style={{ marginTop: 8 }}>
              <thead><tr><th>Nearest ahead</th><th>Kind</th><th className="num">Δx</th><th className="num">Δy</th></tr></thead>
              <tbody>
                {nearest.map(({ e }) => (
                  <tr key={e.id}><td>{e.type}</td><td>{e.kind}</td><td className="num">{(e.position.x - obs!.player!.position.x).toFixed(1)}</td><td className="num">{(e.position.y - obs!.player!.position.y).toFixed(1)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>

      {live?.liveControlSupported && (
        <Panel title="AI control of your game window" tag="Explicit permission" accent="var(--critical)">
          <p className="small" style={{ marginTop: 0 }}>
            By default the platform never sends input to your game. Granting permission lets the AI press keys in <b>your</b> {manifest.name} window until it
            expires or you revoke it. AI training and evaluation do not need this: they run in a separate, isolated game process.
          </p>
          <div className="row">
            {live.grant ? (
              <>
                <Badge tone="critical">Allowed until {new Date(live.grant.expiresAt).toLocaleTimeString()}</Badge>
                <button className="danger" disabled={busy} onClick={revoke}>Revoke now</button>
              </>
            ) : (
              <>
                <select value={ttl} onChange={(e) => setTtl(Number(e.target.value))} aria-label="Permission duration">
                  {TTL_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
                <button disabled={busy} onClick={grant}>Allow AI control…</button>
              </>
            )}
          </div>
        </Panel>
      )}
    </div>
  );
}
