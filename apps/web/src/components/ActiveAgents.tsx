'use client';

import { ago, usePoll } from '@/lib/api';
import { Dot, Panel, type Tone } from './ui';

interface Activity { status: 'idle' | 'waiting' | 'running' | 'completed' | 'failed'; since: string; task?: string; request?: string }
interface Agent { key: string; name: string; activity?: Activity }
interface AgentsResponse { agents: Agent[] }

const TONE: Record<Activity['status'], Tone> = { running: 'info', waiting: 'warning', completed: 'good', failed: 'critical', idle: 'neutral' };
const LABEL: Record<Activity['status'], string> = { running: 'Running', waiting: 'Waiting', completed: 'Completed', failed: 'Failed', idle: 'Idle' };

/** Which agent is running, waiting or completed right now (real activity reported by the Harness). */
export function ActiveAgents() {
  const { data } = usePoll<AgentsResponse>('/api/agents', 700);
  return (
    <Panel title="Agents">
      <div className="agents">
        {(data?.agents ?? []).map((a) => {
          const act = a.activity;
          const st = act?.status ?? 'idle';
          return (
            <div key={a.key} className="agent">
              <Dot tone={TONE[st]} pulse={st === 'running'} />
              <div>
                <div className="name">{a.name}</div>
                {act?.task && <div className="task">{st === 'idle' ? `Last: ${act.task} · ${ago(act.since)}` : act.task}</div>}
              </div>
              <span className={`state ${st}`}>{LABEL[st]}</span>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}
