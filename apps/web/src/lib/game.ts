'use client';

import { useCallback, useEffect, useState } from 'react';
import { GAME_ID_DEFAULT } from './api';

const KEY = 'gaa.gameId';
const EVENT = 'gaa-game-change';

/** The game the dashboard is working on (shared by all pages, remembered in this browser). */
export function useGameId(): [string, (id: string) => void] {
  const [gameId, setGameId] = useState(GAME_ID_DEFAULT);
  useEffect(() => {
    const read = () => setGameId(localStorage.getItem(KEY) ?? GAME_ID_DEFAULT);
    read();
    window.addEventListener(EVENT, read);
    window.addEventListener('storage', read);
    return () => {
      window.removeEventListener(EVENT, read);
      window.removeEventListener('storage', read);
    };
  }, []);
  const select = useCallback((id: string) => {
    localStorage.setItem(KEY, id);
    window.dispatchEvent(new Event(EVENT));
  }, []);
  return [gameId, select];
}
