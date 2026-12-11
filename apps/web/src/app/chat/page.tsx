'use client';

import { usePoll } from '@/lib/api';
import { Chat } from '@/components/Chat';
import type { LiveStatus } from '@/components/GameView';

/** Floating chat: a small window kept beside the SuperTux window while you play. */
export default function FloatingChat() {
  const { data: games } = usePoll<Array<{ gameId: string; isMock: boolean }>>('/api/games', 0);
  const gameId = games?.find((g) => !g.isMock)?.gameId ?? games?.[0]?.gameId;
  const { data: live, refresh } = usePoll<LiveStatus>(gameId ? `/api/games/${gameId}/live` : null, 1500);
  if (!gameId) return <main className="float-chat" />;
  return (
    <main className="float-chat">
      <Chat gameId={gameId} title="Buddy" autoHints={!!live?.autoHints.enabled} onAutoHintsChange={() => void refresh()} />
    </main>
  );
}
