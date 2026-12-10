'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
  }
}

export async function api<T = any>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: init?.method ?? (init?.body !== undefined ? 'POST' : 'GET'),
      headers: init?.body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(`Cannot reach the server at ${API_URL}. Is it running (npm run dev:server)?`, 0, 'NETWORK');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data?.error?.message ?? res.statusText, res.status, data?.error?.code);
  return data as T;
}

/** Poll an endpoint. Returns latest data, error and a manual refresh. */
export function usePoll<T>(path: string | null, intervalMs = 3000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pathRef = useRef(path);
  pathRef.current = path;
  const refresh = useCallback(async () => {
    if (!pathRef.current) return;
    try {
      setData(await api<T>(pathRef.current));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (!path) return;
    void refresh();
    if (intervalMs <= 0) return;
    const t = setInterval(refresh, intervalMs);
    return () => clearInterval(t);
  }, [path, intervalMs, refresh]);
  return { data, error, refresh };
}

export const GAME_ID_DEFAULT = 'mock-platformer';

export function pct(x: number | undefined | null, digits = 0): string {
  return typeof x === 'number' ? `${(x * 100).toFixed(digits)}%` : '—';
}

export function ago(iso?: string): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}
