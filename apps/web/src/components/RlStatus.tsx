'use client';

import { usePoll } from '@/lib/api';
import { Dot, Panel } from './ui';

interface RlStatusResponse {
  state: 'learning' | 'waiting' | 'idle';
  status: string;
  level: { id: string; name: string } | null;
  episode: number | null;
  hazardsObserved: number;
  hazardTypes: string[];
  progress: number | null;
  learned: { states: number; humanTransitions: number } | null;
  completions: { total: number; observedOnScreen: number; fromSavegame: number } | null;
  deathsRecorded: number;
  trained: { met: boolean; criteria: Array<{ name: string; target: number; actual: number; met: boolean }> } | null;
}

/** Small RL box: current episode, hazards observed in it, progress, learning status. */
export function RlStatus({ gameId }: { gameId: string }) {
  const { data: s } = usePoll<RlStatusResponse>(`/api/games/${gameId}/rl-status`, 1000);
  const pct = typeof s?.progress === 'number' ? Math.round(s.progress * 100) : null;
  return (
    <Panel title="RL Learning Status" right={s?.level ? <span className="small subtle">{s.level.name}</span> : undefined}>
      <div className="rl">
        <div><div className="k">Episode</div><div className="v">{s?.episode ?? '–'}</div></div>
        <div title={s?.hazardTypes.join(', ')}><div className="k">Hazards observed</div><div className="v">{s ? s.hazardsObserved : '–'}</div></div>
        <div>
          <div className="k">Progress</div>
          <div className="v">{pct !== null ? `${pct}%` : '–'}</div>
          <div className="bar"><div style={{ width: `${pct ?? 0}%` }} /></div>
        </div>
        <div title={s?.learned ? `${s.learned.humanTransitions} moves learned from, ${s.learned.states} situations` : undefined}>
          <div className="k">Learning</div>
          <div className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Dot tone={s?.state === 'learning' ? 'good' : s?.state === 'waiting' ? 'warning' : 'neutral'} pulse={s?.state === 'learning'} />
            {s?.status ?? '…'}
          </div>
        </div>
      </div>
      <div className="rl rl2">
        <div><div className="k">Transitions recorded</div><div className="v">{s?.learned?.humanTransitions ?? 0}</div></div>
        <div><div className="k">Situations learned</div><div className="v">{s?.learned?.states ?? 0}</div></div>
        <div title={s?.completions ? `${s.completions.observedOnScreen} seen on screen, ${s.completions.fromSavegame} from the SuperTux save (evidence only)` : undefined}>
          <div className="k">Completions</div>
          <div className="v">{s?.completions?.total ?? 0}{s?.completions?.fromSavegame ? <span className="small subtle"> ({s.completions.fromSavegame} from save)</span> : null}</div>
        </div>
        <div title={s?.trained?.criteria.map((c) => `${c.met ? '✓' : '✗'} ${c.name}: ${c.actual}/${c.target}`).join('\n')}>
          <div className="k">Level</div>
          <div className="small">{!s?.trained ? '–' : s.trained.met ? '✅ Trained (criteria met)' : `Still learning (${s.trained.criteria.filter((c) => c.met).length}/${s.trained.criteria.length} criteria)`}</div>
        </div>
      </div>
    </Panel>
  );
}
