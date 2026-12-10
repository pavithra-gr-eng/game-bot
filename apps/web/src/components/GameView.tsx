'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { GameManifest, GameObservation } from '@gaa/shared';
import { api } from '@/lib/api';
import { Badge, ErrorBox } from './ui';

/** Colours for the text-frame tiles produced by the development mock adapter. */
const TILE: Record<string, { bg: string; fg?: string; glyph?: string; label: string }> = {
  '#': { bg: '#5a3d22', label: 'ground' },
  B: { bg: '#8a4b2c', glyph: '▦', fg: '#c98a5f', label: 'brick' },
  '?': { bg: '#b8860b', glyph: '?', fg: '#fff', label: 'question block' },
  b: { bg: '#555', label: 'used block' },
  C: { bg: 'transparent', glyph: '●', fg: '#f2c200', label: 'coin' },
  P: { bg: 'transparent', glyph: '◆', fg: '#36d6e7', label: 'shield orb' },
  E: { bg: 'transparent', glyph: '☗', fg: '#eb6263', label: 'enemy' },
  '^': { bg: 'transparent', glyph: '▲', fg: '#bbbbbb', label: 'spikes' },
  K: { bg: 'transparent', glyph: '⚑', fg: '#9887ef', label: 'checkpoint' },
  G: { bg: 'transparent', glyph: '⚐', fg: '#0aac23', label: 'goal' },
  '@': { bg: '#338ced', glyph: '☺', fg: '#fff', label: 'you' },
  '&': { bg: '#36d6e7', glyph: '☺', fg: '#000', label: 'you (shielded)' },
};

const KEY_MAP: Record<string, string> = { ' ': 'Space', Spacebar: 'Space' };
const GAME_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space', 'Control']);
const TICK_MS = 200;

export function GameView(props: { gameId: string; manifest: GameManifest | null; children?: React.ReactNode }) {
  const { gameId, manifest } = props;
  const [session, setSession] = useState<any>(null);
  const [obs, setObs] = useState<GameObservation | null>(null);
  const [frame, setFrame] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<string>('idle');
  const held = useRef(new Set<string>());
  const inFlight = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);

  const loadFrame = useCallback(async () => {
    const f = await api<{ frame: { data: string } | null }>(`/api/games/${gameId}/frame`);
    setFrame(f.frame?.data ?? '');
  }, [gameId]);

  const refresh = useCallback(async () => {
    try {
      const r = await api<any>(`/api/games/${gameId}/observation`);
      setObs(r.observation);
      setSession(r.session);
      setMode(r.mode);
      await loadFrame();
    } catch (e) {
      setError((e as Error).message);
    }
  }, [gameId, loadFrame]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const call = async (path: string, body: unknown = {}) => {
    try {
      setError(null);
      const r = await api<any>(path, { body });
      if (r.observation) setObs(r.observation);
      if ('session' in r) setSession(r.session);
      await loadFrame();
      return r;
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const startSession = async () => {
    await call(`/api/games/${gameId}/play/start`);
    setMode('observing');
    stageRef.current?.focus();
  };
  const stopSession = async () => {
    await call(`/api/games/${gameId}/play/stop`);
    setSession(null);
    setMode('idle');
  };
  const menu = (cmd: any) => call(`/api/games/${gameId}/play/menu`, cmd).then(() => stageRef.current?.focus());

  // Game loop: send currently held keys every tick while playing.
  useEffect(() => {
    if (!session || obs?.screen !== 'playing') return;
    const t = setInterval(async () => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        const r = await api<any>(`/api/games/${gameId}/play/input`, { body: { keys: [...held.current] } });
        setObs(r.observation);
        setSession(r.session);
        await loadFrame();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        inFlight.current = false;
      }
    }, TICK_MS);
    return () => clearInterval(t);
  }, [session, obs?.screen, gameId, loadFrame]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const k = KEY_MAP[e.key] ?? e.key;
    if (GAME_KEYS.has(k)) {
      e.preventDefault();
      held.current.add(k);
    } else if (k === 'Enter' && session) {
      e.preventDefault();
      void menu({ type: 'start' });
    } else if ((k === 'r' || k === 'R') && session) {
      void menu({ type: 'restart' });
    } else if (k === 'Escape' && session) {
      void menu({ type: obs?.screen === 'paused' ? 'resume' : 'pause' });
    }
  };
  const onKeyUp = (e: React.KeyboardEvent) => {
    held.current.delete(KEY_MAP[e.key] ?? e.key);
  };

  const rows = frame ? frame.split('\n') : [];
  const isGrid = obs && obs.screen !== 'menu' && rows.length > 0;

  return (
    <div>
      <div className="row" style={{ marginBottom: 10 }}>
        {!session ? (
          <button className="primary" onClick={startSession} disabled={mode === 'training' || mode === 'evaluating'}>Start gameplay session</button>
        ) : (
          <button className="danger" onClick={stopSession}>Stop session</button>
        )}
        <button disabled={!session} onClick={() => menu({ type: 'start' })}>Start / Next (Enter)</button>
        <button disabled={!session} onClick={() => menu({ type: 'restart' })}>Restart (R)</button>
        <button disabled={!session} onClick={() => menu({ type: obs?.screen === 'paused' ? 'resume' : 'pause' })}>{obs?.screen === 'paused' ? 'Resume' : 'Pause'} (Esc)</button>
        <span className="subtle small">Level:</span>
        {manifest?.levels.map((l) => (
          <button key={l.id} disabled={!session} onClick={() => menu({ type: 'select_level', levelId: l.id })} className={obs?.levelId === l.id ? 'toggle-on' : ''}>
            {l.index}. {l.name}
          </button>
        ))}
      </div>
      <ErrorBox error={error} />
      {(mode === 'training' || mode === 'evaluating') && <div className="error-box">AI training is running for this game. Human gameplay observation is a separate mode — stop training to play.</div>}

      <div className="row small" style={{ marginBottom: 8 }}>
        <Badge tone={session ? 'info' : 'neutral'}>{session ? 'Observing your gameplay (human)' : 'No session'}</Badge>
        {obs && <Badge>screen: {obs.screen}</Badge>}
        {obs?.player && <Badge>lives: {obs.player.lives}</Badge>}
        {typeof obs?.progress === 'number' && <Badge>progress: {Math.round(obs.progress * 100)}%</Badge>}
        {typeof obs?.coins === 'number' && <Badge>coins: {obs.coins}</Badge>}
        {session && <Badge>steps: {session.steps} · deaths: {session.deaths}</Badge>}
      </div>

      <div className="play-layout">
        <div ref={stageRef} className="game-stage" tabIndex={0} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={() => held.current.clear()} aria-label="Game view. Focus here and use the arrow keys, Space and Ctrl.">
          {!session && <div className="subtle" style={{ padding: 20 }}>Start a gameplay session, then press Enter (or “Start”) to begin. Click here to focus, then use ← → to move, ↑/Space to jump, Ctrl to run.</div>}
          {session && obs?.screen === 'menu' && <pre className="mono" style={{ fontSize: 14 }}>{frame}</pre>}
          {session && isGrid && (
            <div className="game-grid" style={{ gridTemplateColumns: `repeat(${rows[0].length}, 18px)` }}>
              {rows.flatMap((r, y) =>
                [...r].map((ch, x) => {
                  const t = TILE[ch];
                  return (
                    <div key={`${x}-${y}`} className="tile" style={{ background: t?.bg ?? 'transparent', color: t?.fg }}>
                      {t?.glyph ?? ''}
                    </div>
                  );
                }),
              )}
            </div>
          )}
          {session && obs && ['level_complete', 'game_over', 'paused'].includes(obs.screen) && (
            <div style={{ marginTop: 16, fontSize: 18 }}>
              {obs.screen === 'level_complete' && '🏁 Level complete! Press Enter for the next level.'}
              {obs.screen === 'game_over' && '✖ Game over. Press Enter or R to try again.'}
              {obs.screen === 'paused' && '⏸ Paused. Press Esc to resume.'}
            </div>
          )}
          {session && isGrid && (
            <div className="row small subtle" style={{ marginTop: 12 }}>
              {Object.entries(TILE).filter(([k]) => k !== '&' && k !== 'b').map(([k, t]) => (
                <span key={k} className="row" style={{ gap: 4 }}>
                  <span className="tile" style={{ background: t.bg, color: t.fg, width: 14, height: 16 }}>{t.glyph ?? ''}</span>{t.label}
                </span>
              ))}
            </div>
          )}
          {manifest?.isMock && <div className="mock-banner">DEVELOPMENT MOCK GAME — not a real game integration</div>}
          {props.children}
        </div>
      </div>
    </div>
  );
}
