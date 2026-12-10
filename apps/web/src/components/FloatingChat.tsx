'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatResponse, FullGameHints, Hint, HintResponse, KnowledgeSource } from '@gaa/shared';
import { api } from '@/lib/api';
import { TrainingStatusBadge } from './ui';

const SOURCE_LABEL: Record<KnowledgeSource, string> = {
  rl_policy: 'learned RL policy',
  memory: 'game memory',
  llm: 'language model',
  uncertain: 'uncertain',
};
/** Automatic-hint intervals the player can choose. */
const HINT_INTERVALS = [1000, 5000] as const;

interface Msg {
  role: 'user' | 'ai';
  text: string;
  meta?: string;
}

/**
 * Floating assistant shown over the game (top-right by default). Movable (drag the header),
 * resizable (drag the corner), closable. It never posts unsolicited messages: it only answers
 * questions, and hints appear only when requested.
 */
export function FloatingChat({ gameId, boundsRef, docked = false, height = 600 }: { gameId: string; boundsRef: React.RefObject<HTMLElement | null>; docked?: boolean; height?: number | string }) {
  const [open, setOpen] = useState(true);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [width, setWidth] = useState(340);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [hint, setHint] = useState<Hint | null>(null);
  const [hintError, setHintError] = useState<string | null>(null);
  const [continuous, setContinuous] = useState(false);
  const [intervalMs, setIntervalMs] = useState<number>(5000);
  const hintInFlight = useRef(false);
  const [full, setFull] = useState<FullGameHints | null>(null);
  const [fullLoading, setFullLoading] = useState(false);
  const chatRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const hintGen = useRef(0);
  const sessionId = useRef(`web-${Math.random().toString(36).slice(2, 10)}`);

  // Default placement: top-right corner of the game, leaving room above for hints.
  useLayoutEffect(() => {
    if (docked) { if (!pos) setPos({ x: 0, y: 0 }); return; }
    if (pos || !boundsRef.current) return;
    const b = boundsRef.current.getBoundingClientRect();
    setPos({ x: Math.max(8, b.width - width - 12), y: 150 });
  }, [boundsRef, pos, width, docked]);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight });
  }, [msgs]);

  // Track the user's resize of the chat box so overlays match its width.
  useEffect(() => {
    const el = chatRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.offsetWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button') || !pos) return;
    drag.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag.current || !boundsRef.current || !chatRef.current) return;
    const b = boundsRef.current.getBoundingClientRect();
    const x = Math.min(Math.max(0, e.clientX - drag.current.dx), b.width - chatRef.current.offsetWidth);
    const y = Math.min(Math.max(0, e.clientY - drag.current.dy), b.height - 40);
    setPos({ x, y });
  };
  const onPointerUp = () => {
    drag.current = null;
  };

  const send = async () => {
    const q = input.trim();
    if (!q || sending) return;
    setInput('');
    setMsgs((m) => [...m, { role: 'user', text: q }]);
    setSending(true);
    try {
      const r = await api<ChatResponse>(`/api/games/${gameId}/chat`, { body: { message: q, sessionId: sessionId.current } });
      const meta = `${SOURCE_LABEL[r.source]} · confidence ${(r.confidence * 100).toFixed(0)}%${r.uncertain ? ' · uncertain' : ''}`;
      setMsgs((m) => [...m, { role: 'ai', text: r.answer, meta }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: 'ai', text: `Error: ${(e as Error).message}`, meta: 'request failed' }]);
    } finally {
      setSending(false);
    }
  };

  const requestHint = async (mode: 'manual' | 'continuous', previous?: string) => {
    // One automatic request at a time: at a 1 s interval a slow answer must not pile up requests.
    if (mode === 'continuous' && hintInFlight.current) return;
    if (mode === 'continuous') hintInFlight.current = true;
    const gen = hintGen.current;
    try {
      const r = await api<HintResponse>(`/api/games/${gameId}/hints`, { body: { mode, previousFingerprint: previous, sessionId: sessionId.current } });
      if (gen !== hintGen.current) return; // stopped or superseded meanwhile
      setHintError(null);
      if (!r.unchanged) {
        setHint(r.hint);
        // Hints are shown inside the chat, never as pop-ups.
        const meta = `${mode === 'continuous' ? 'continuous hint' : 'hint'} · ${SOURCE_LABEL[r.hint.source]} · confidence ${(r.hint.confidence * 100).toFixed(0)}%`;
        setMsgs((m) => [...m, { role: 'ai', text: `💡 ${r.hint.text}`, meta }]);
      }
    } catch (e) {
      if (gen === hintGen.current) setHintError((e as Error).message);
    } finally {
      if (mode === 'continuous') hintInFlight.current = false;
    }
  };

  // Automatic hints at the chosen interval (1 s or 5 s); stop immediately when disabled.
  const hintRef = useRef<Hint | null>(null);
  hintRef.current = hint;
  useEffect(() => {
    if (!continuous) return;
    hintGen.current++;
    void requestHint('continuous', hintRef.current?.fingerprint);
    const t = setInterval(() => void requestHint('continuous', hintRef.current?.fingerprint), intervalMs);
    return () => {
      clearInterval(t);
      hintGen.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continuous, gameId, intervalMs]);

  const openFull = async () => {
    setFullLoading(true);
    try {
      setFull(await api<FullGameHints>(`/api/games/${gameId}/hints/full`));
    } catch (e) {
      setHintError((e as Error).message);
    } finally {
      setFullLoading(false);
    }
  };

  if (!open) {
    return (
      <button className={docked ? 'primary' : 'fchat-launcher primary'} onClick={() => setOpen(true)} aria-label="Open game assistant">
        💬 Assistant
      </button>
    );
  }
  if (!pos) return null;

  const spaceAbove = pos.y - 12;
  const fullStyle: React.CSSProperties =
    spaceAbove >= 240
      ? { left: Math.max(8, pos.x - 160), top: 8, width: width + 160, height: spaceAbove - 4 }
      : { left: Math.max(8, pos.x - 160), top: pos.y, width: width + 160, maxHeight: 460 };

  return (
    <>
      {full && (
        <div className="full-hints" style={fullStyle}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <b>Full game guide — {full.gameName}</b>
            <button onClick={() => setFull(null)} aria-label="Close full game hints">✕ Close</button>
          </div>
          {full.isMock && <div className="small" style={{ color: 'var(--warning)' }}>Development mock game.</div>}
          <h4>How to start</h4>
          <div className="small">{full.howToStart}</div>
          <h4>Controls</h4>
          <ul className="small">{full.controls.map((c) => <li key={c.label}><b>{c.keys.join(' / ')}</b> — {c.meaning}</li>)}</ul>
          {full.levels.map((l) => (
            <details key={l.levelId} open={l.index === 1}>
              <summary>Level {l.index}: {l.name} <TrainingStatusBadge status={l.trainingStatus} /></summary>
              {l.sections.map((s) => (
                <div key={s.title}>
                  <h4>{s.title}</h4>
                  <ul className="small">{s.items.map((it, i) => <li key={i}>{it}</li>)}</ul>
                </div>
              ))}
            </details>
          ))}
          {full.general.length > 0 && (<><h4>General</h4><ul className="small">{full.general.map((g, i) => <li key={i}>{g}</li>)}</ul></>)}
        </div>
      )}
      <div ref={chatRef} className="fchat" style={docked ? { position: 'relative', left: 0, top: 0, width: '100%', height, maxWidth: '100%', resize: 'vertical' } : { left: pos.x, top: pos.y, width: 340, height: 380 }} onKeyDown={(e) => e.stopPropagation()} onKeyUp={(e) => e.stopPropagation()}>
        <div className="fchat-header" style={docked ? { cursor: 'default' } : undefined} onPointerDown={docked ? undefined : onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
          <span className="title">Game Assistant</span>
          <button style={{ padding: '0 8px' }} onClick={() => setOpen(false)} aria-label="Close assistant">✕</button>
        </div>
        <div className="fchat-body" ref={bodyRef}>
          {msgs.length === 0 && <div className="subtle small">Ask me anything about the game — e.g. “How do I start?”, “I'm stuck here”, “Which key should I press?”. I stay quiet unless you ask. Hints appear here in the chat.</div>}
          {msgs.map((m, i) => (
            <div key={i} className={`fchat-msg ${m.role}`}>
              {m.text}
              {m.meta && <div className="meta">{m.meta}</div>}
            </div>
          ))}
          {sending && <div className="fchat-msg ai subtle">Thinking…</div>}
          {hintError && <div className="small" style={{ color: '#ffb3b3' }}>Hint error: {hintError}</div>}
        </div>
        <div className="fchat-actions">
          <button className="primary" onClick={() => { hintGen.current++; setMsgs((m) => [...m, { role: 'user', text: 'Get hint' }]); void requestHint('manual'); }}>💡 Get Hint</button>
          <button className={continuous ? 'toggle-on' : ''} onClick={() => setContinuous((c) => !c)} aria-pressed={continuous}>
            {continuous ? `⏹ Hints every ${intervalMs / 1000} s: on` : `▶ Hints every ${intervalMs / 1000} s`}
          </button>
          <select value={intervalMs} onChange={(e) => setIntervalMs(Number(e.target.value))} aria-label="Automatic hint interval" style={{ width: 'auto' }}>
            {HINT_INTERVALS.map((ms) => <option key={ms} value={ms}>{ms / 1000} s</option>)}
          </select>
          <button onClick={() => (full ? setFull(null) : void openFull())} disabled={fullLoading}>{full ? 'Hide full game hints' : fullLoading ? 'Loading…' : '📖 Full game hints'}</button>
        </div>
        <form className="fchat-input" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask a question…" aria-label="Question" />
          <button className="primary" type="submit" disabled={sending || !input.trim()}>Send</button>
        </form>
      </div>
    </>
  );
}
