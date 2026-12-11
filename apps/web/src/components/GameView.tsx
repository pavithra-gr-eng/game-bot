'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Badge, Panel } from './ui';

export interface LiveStatus {
  gameId: string;
  name: string;
  window: { found: boolean; focused?: boolean; minimized?: boolean; bounds?: { width: number; height: number } };
  level: { id: string; name: string; detected: boolean } | null;
  observing: boolean;
  observation: { framesPerSecond: number };
  autoHints: { enabled: boolean; intervalMs?: number; shown?: number; last?: { text: string; at: string } | null };
  levels: Array<{ id: string; name: string; index: number }>;
}

/** The real SuperTux window, captured in the background (the game keeps focus). */
export function GameView({ gameId, live }: { gameId: string; live: LiveStatus | null }) {
  const [frame, setFrame] = useState<string | null>(null);
  const found = !!live?.window.found;

  useEffect(() => {
    if (!found) { setFrame(null); return; }
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api<{ frame: { data: string; format: string } | null }>(`/api/games/${gameId}/frame`);
        if (!stop && r.frame?.format === 'png') setFrame(`data:image/png;base64,${r.frame.data}`);
      } catch { /* window closed or minimized */ }
      if (!stop) timer = setTimeout(tick, 500);
    };
    void tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [gameId, found]);

  const right = live && (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
      {found ? <Badge tone={live.window.minimized ? 'warning' : 'good'}>{live.window.minimized ? 'minimized' : 'live'}</Badge> : <Badge tone="warning">not running</Badge>}
      {live.level && <Badge tone="info">{live.level.name}{live.level.detected ? '' : ' (chosen)'}</Badge>}
    </div>
  );

  return (
    <Panel title="Game View" className="game" right={right}>
      <div className="game-frame">
        {found && frame ? (
          <img src={frame} alt="Live view of the SuperTux window" />
        ) : null}
      </div>
    </Panel>
  );
}
