'use client';

import { useRef } from 'react';
import type { GameManifest } from '@gaa/shared';
import { usePoll } from '@/lib/api';
import { useGameId } from '@/lib/game';
import { GameView } from '@/components/GameView';
import { LiveGamePanel } from '@/components/LiveGamePanel';
import { FloatingChat } from '@/components/FloatingChat';
import { ErrorBox, MockBadge } from '@/components/ui';

export default function PlayPage() {
  const [gameId] = useGameId();
  const { data: manifest, error } = usePoll<GameManifest>(`/api/games/${gameId}/manifest`, 0);
  const boundsRef = useRef<HTMLDivElement>(null);

  return (
    <main className="container">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h1>Play + Assistant</h1>
        {manifest && <div className="row">{manifest.name} <MockBadge isMock={manifest.isMock} /></div>}
      </div>
      <p className="subtle" style={{ marginTop: 0 }}>
        Your actions are recorded as <b>human</b> gameplay and used for off-policy Q-learning. The floating assistant answers only when you ask.
      </p>
      {manifest && manifest.gameId === gameId && !manifest.isMock && (
        <div ref={boundsRef} style={{ position: 'relative' }}>
          <LiveGamePanel gameId={gameId} manifest={manifest} assistant={<FloatingChat gameId={gameId} boundsRef={boundsRef} docked />} />
        </div>
      )}
      <ErrorBox error={error} />
      {manifest?.isMock && manifest.gameId === gameId && <div ref={boundsRef} style={{ position: 'relative' }}>
        <GameView gameId={gameId} manifest={manifest} />
        <FloatingChat gameId={gameId} boundsRef={boundsRef} />
      </div>}
    </main>
  );
}
