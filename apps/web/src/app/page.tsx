'use client';

import { usePoll } from '@/lib/api';
import { ActiveAgents } from '@/components/ActiveAgents';
import { Chat } from '@/components/Chat';
import { GameView, type LiveStatus } from '@/components/GameView';
import { RlStatus } from '@/components/RlStatus';

/** The player's page: Game View, a small RL Learning Status and the chat. */
export default function Home() {
  const { data: games, error } = usePoll<Array<{ gameId: string; name: string; isMock: boolean }>>('/api/games', 0);
  const gameId = games?.find((g) => !g.isMock)?.gameId ?? games?.[0]?.gameId;
  const { data: live, refresh } = usePoll<LiveStatus>(gameId ? `/api/games/${gameId}/live` : null, 1500);

  if (error) return <main className="app"><div className="error">{error}</div></main>;
  if (!games) return <main className="app"><div className="subtle">Connecting…</div></main>;
  if (!gameId) return <main className="app"><div className="subtle">SuperTux is not installed: no game to assist with.</div></main>;

  return (
    <main className="app">
      <header className="app-head">
        <span className="title">{live?.name ?? 'SuperTux'} AI Assistant</span>
      </header>
      <div className="col">
        <GameView gameId={gameId} live={live} />
        <RlStatus gameId={gameId} />
      </div>
      <div className="col">
        <ActiveAgents />
        <Chat gameId={gameId} autoHints={!!live?.autoHints.enabled} onAutoHintsChange={() => void refresh()} />
      </div>
    </main>
  );
}
