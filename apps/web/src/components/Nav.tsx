'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { usePoll } from '@/lib/api';
import { useGameId } from '@/lib/game';

const LINKS = [
  { href: '/', label: 'Overview' },
  { href: '/play', label: 'Play + Assistant' },
  { href: '/learning', label: 'Human learning' },
  { href: '/training', label: 'RL Training' },
  { href: '/knowledge', label: 'Knowledge & History' },
  { href: '/observability', label: 'Observability' },
];

export function Nav() {
  const path = usePathname();
  const [gameId, setGameId] = useGameId();
  const { data: games } = usePoll<Array<{ gameId: string; name: string; isMock: boolean }>>('/api/games', 0);
  useEffect(() => {
    // Fall back to a registered game if the remembered one is not registered on this server.
    if (!games?.length) return;
    // First visit: prefer an installed real game over the development mock.
    const stored = localStorage.getItem('gaa.gameId');
    if (!stored || !games.some((g) => g.gameId === gameId)) setGameId((games.find((g) => !g.isMock) ?? games[0]).gameId);
  }, [games, gameId, setGameId]);
  // The companion window is meant to sit beside the game: no navigation bar there.
  if (path?.startsWith('/companion')) return null;
  return (
    <header className="topbar">
      <span className="brand">Game AI Harness</span>
      <nav>
        {LINKS.map((l) => (
          <Link key={l.href} href={l.href} className={path === l.href ? 'active' : ''}>
            {l.label}
          </Link>
        ))}
      </nav>
      <button className="primary" style={{ marginLeft: 'auto' }} onClick={() => window.open('/companion', 'gaa-companion', 'width=560,height=940')} title="Open a small window to keep beside the game">Open companion ↗</button>
      <label className="row small">
        Game
        <select value={gameId} onChange={(e) => setGameId(e.target.value)} aria-label="Game">
          {(games ?? [{ gameId, name: gameId, isMock: false }]).map((g) => (
            <option key={g.gameId} value={g.gameId}>{g.name}{g.isMock ? ' (dev mock)' : ''}</option>
          ))}
        </select>
      </label>
    </header>
  );
}
