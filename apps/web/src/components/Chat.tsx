'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { Panel } from './ui';

interface Entry { id: number; role: 'user' | 'ai' | 'hint'; text: string; at: string }

/**
 * Chat with the buddy. The history lives on the server, so the floating chat beside the game and the web page
 * show the same conversation, including Get Hint and automatic hints. Nothing here sends anything to the game.
 */
export function Chat({ gameId, autoHints, onAutoHintsChange, title = 'Chat' }: {
  gameId: string; autoHints: boolean; onAutoHintsChange: () => void; title?: string;
}) {
  const [log, setLog] = useState<Entry[]>([]);
  const [notes, setNotes] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [hinting, setHinting] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const lastId = useRef(0);
  const countRef = useRef(-1);

  // The whole shared history (at most 300 entries) replaces the local copy: no duplicates, even across
  // overlapping polls or a server restart.
  const pull = async () => {
    try {
      const all = await api<Entry[]>(`/api/games/${gameId}/chat-log`);
      const last = all[all.length - 1]?.id ?? 0;
      if (last !== lastId.current || all.length !== countRef.current) {
        lastId.current = last;
        countRef.current = all.length;
        setLog(all);
      }
    } catch { /* server restarting */ }
  };

  useEffect(() => {
    lastId.current = 0;
    countRef.current = -1;
    setLog([]);
    void pull();
    const t = setInterval(() => void pull(), 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameId]);

  useEffect(() => { logRef.current?.scrollTo({ top: logRef.current.scrollHeight }); }, [log, sending, hinting]);

  const send = async () => {
    const q = input.trim();
    if (!q || sending) return;
    setInput('');
    setSending(true);
    setTimeout(() => void pull(), 150);
    try {
      await api(`/api/games/${gameId}/chat`, { body: { message: q, sessionId: 'player' } });
    } catch { /* the error is in the shared log */ } finally {
      setSending(false);
      void pull();
    }
  };

  const getHint = async () => {
    if (hinting) return;
    setHinting(true);
    try {
      await api(`/api/games/${gameId}/hints`, { body: { sessionId: 'player' } });
    } catch { setNotes('No hint right now, try again in a moment.'); } finally {
      setHinting(false);
      void pull();
    }
  };

  const toggleAuto = async () => {
    setAutoBusy(true);
    try {
      await api(`/api/games/${gameId}/auto-hints`, { body: { enabled: !autoHints } });
      setNotes(!autoHints ? "Auto hints on! 💡" : 'Auto hints off.');
      onAutoHintsChange();
    } catch (e) {
      setNotes((e as Error).message);
    } finally {
      setAutoBusy(false);
    }
  };

  return (
    <Panel title={title} className="chat">
      <div className="chat-log" ref={logRef}>
        {log.length === 0 && <div className="msg note">Hey buddy! Ask me anything while you play: “What is that blue enemy?”, “How do I cross this gap?”, “Why did I die?”</div>}
        {log.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.role === 'hint' ? <><span className="hint-icon" aria-hidden>💡</span>{m.text}</> : m.text}
          </div>
        ))}
        {(sending || hinting) && <div className="msg note">{hinting ? 'Finding a hint…' : 'Thinking…'}</div>}
        {notes && <div className="msg note">{notes}</div>}
      </div>
      <div className="chat-actions">
        <button className="primary" onClick={() => void getHint()} disabled={hinting}>{hinting ? 'Getting hint…' : '💡 Get Hint'}</button>
        <button className={autoHints ? 'on' : ''} onClick={() => void toggleAuto()} disabled={autoBusy} aria-pressed={autoHints}>
          {autoHints ? '⏸ Auto hints: ON' : '▶ Auto hints'}
        </button>
      </div>
      <form className="chat-input" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask a question…" aria-label="Question" />
        <button className="primary" type="submit" disabled={sending || !input.trim()}>Send</button>
      </form>
    </Panel>
  );
}
