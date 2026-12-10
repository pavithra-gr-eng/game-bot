'use client';

import { useEffect, useMemo, useState } from 'react';
import type { CheckpointDTO, EpisodeRecordDTO, EvaluationResultDTO, TrainingConfigDTO, TrainingRunDTO } from '@gaa/shared';
import { api, ago, pct, usePoll } from '@/lib/api';
import { useGameId } from '@/lib/game';
import { Badge, Empty, ErrorBox, Panel, Stat, TrainingStatusBadge } from '@/components/ui';
import { LineChart } from '@/components/LineChart';

const CONFIG_FIELDS: Array<[keyof TrainingConfigDTO, string, number]> = [
  ['learningRate', 'Learning rate α', 0.01],
  ['discountFactor', 'Discount γ', 0.01],
  ['epsilonStart', 'ε start', 0.01],
  ['epsilonMin', 'ε min', 0.01],
  ['epsilonDecay', 'ε decay / episode', 0.001],
  ['maxEpisodes', 'Max episodes', 1],
  ['maxStepsPerEpisode', 'Max steps / episode', 1],
  ['evaluationInterval', 'Evaluate every N episodes', 1],
  ['evaluationEpisodes', 'Evaluation episodes', 1],
  ['targetSuccessRate', 'Target success rate', 0.01],
  ['minConsistency', 'Min consistency', 0.01],
  ['requiredPassingEvaluations', 'Consecutive passing evals', 1],
  ['patience', 'Patience (0 = off)', 1],
];

const EXECUTION_LABELS: Record<string, string> = {
  headless: 'Headless simulation',
  'frame-step': 'Frame-step (game pauses between decisions)',
  accelerated: 'Accelerated (faster than real time)',
  realtime: 'Real time',
};

export default function TrainingPage() {
  const [gameId] = useGameId();
  const { data: ov, error, refresh } = usePoll<any>(`/api/games/${gameId}/training`, 1500);
  const { data: runs, refresh: refreshRuns } = usePoll<TrainingRunDTO[]>(`/api/games/${gameId}/training/runs`, 2500);
  const { data: checkpoints, refresh: refreshCkpts } = usePoll<CheckpointDTO[]>(`/api/games/${gameId}/checkpoints`, 3000);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [config, setConfig] = useState<TrainingConfigDTO | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const { data: caps } = usePoll<{ isolation: string; trainingExecution: string[] }>(`/api/games/${gameId}/control-permission`, 0);
  useEffect(() => {
    // Switching games: forget the previous game's config and selected run.
    setConfig(null);
    setSelectedRun(null);
    setMessage(null);
  }, [gameId]);

  useEffect(() => {
    if (ov && !config) setConfig(ov.defaultConfig);
  }, [ov, config]);
  useEffect(() => {
    if (!selectedRun && runs?.length) setSelectedRun(runs[0].id);
  }, [runs, selectedRun]);
  const active: TrainingRunDTO | null = ov?.activeRun ?? null;
  useEffect(() => {
    if (active) setSelectedRun(active.id);
  }, [active?.id]);

  const run = async (fn: () => Promise<any>) => {
    setBusy(true);
    setActionError(null);
    try {
      const r = await fn();
      if (r?.message) setMessage(r.message);
      await Promise.all([refresh(), refreshRuns(), refreshCkpts()]);
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const start = (levelId: string, opts: { resume?: boolean; resumeFromCheckpointId?: string } = {}) =>
    run(() => api(`/api/games/${gameId}/training/start`, { body: { levelId, config, ...opts } }));

  return (
    <main className="container">
      <h1>Reinforcement Learning Training</h1>
      <p className="subtle" style={{ marginTop: 0 }}>
        Q-learning runs on an isolated training instance of the game. A level is marked <b>trained</b> only after its greedy policy passes
        the success-rate and consistency criteria in consecutive evaluations — never by episode count alone.
      </p>
      <ErrorBox error={error ?? actionError} />
      {message && <div className="panel small" style={{ marginBottom: 12 }}>Brain decision: {message}</div>}

      <div className="grid" style={{ gap: 16 }}>
        <Panel title="Levels" tag="Training status" accent="var(--c-rl)" actions={active && <button className="danger" disabled={busy} onClick={() => run(() => api(`/api/games/${gameId}/training/stop`, { body: {} }))}>Stop training</button>}>
          {!ov ? <Empty>Loading…</Empty> : (
            <table>
              <thead><tr><th>Level</th><th>Status</th><th>Reason / evidence</th><th className="num">States</th><th className="num">Human tr.</th><th className="num">AI tr.</th><th /></tr></thead>
              <tbody>
                {ov.levels.map((l: any) => (
                  <tr key={l.levelId}>
                    <td><b>{l.index}. {l.name}</b><div className="subtle small mono">{l.levelId}</div></td>
                    <td><TrainingStatusBadge status={l.status} /></td>
                    <td className="small">{l.reason}</td>
                    <td className="num">{l.states}</td>
                    <td className="num">{l.humanTransitions}</td>
                    <td className="num">{l.aiTransitions}</td>
                    <td>
                      <div className="row">
                        <button className="primary" disabled={busy || !!active || ov.mode !== 'idle'} onClick={() => start(l.levelId, { resume: true })} title="Continues from the best checkpoint when one exists">
                          {l.bestCheckpointId ? 'Continue training' : 'Train'}
                        </button>
                        <button disabled={busy || !!active || ov.mode !== 'idle'} onClick={() => start(l.levelId, { resume: false })}>Fresh run</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {ov && ov.mode !== 'idle' && <div className="chart-caption">Game mode is <b>{ov.mode}</b>. Training and human gameplay observation are separate modes.</div>}
        </Panel>

        <Panel title="Training configuration" tag="Hyperparameters & stopping criteria">
          {config && (
            <div className="grid cols-4" style={{ gap: 8 }}>
              {CONFIG_FIELDS.map(([k, label, step]) => (
                <label key={k} className="field">
                  {label}
                  <input type="number" step={step} value={config[k]} onChange={(e) => setConfig({ ...config, [k]: Number(e.target.value) })} />
                </label>
              ))}
            </div>
          )}
          {config && caps && (
            <div className="row" style={{ marginTop: 8 }}>
              <label className="field">
                Execution
                <select value={config.executionMode ?? caps.trainingExecution[0]} onChange={(e) => setConfig({ ...config, executionMode: e.target.value as TrainingConfigDTO['executionMode'] })}>
                  {caps.trainingExecution.map((m) => <option key={m} value={m}>{EXECUTION_LABELS[m] ?? m}</option>)}
                </select>
              </label>
              {(config.executionMode ?? caps.trainingExecution[0]) === 'accelerated' && (
                <label className="field">
                  Game speed
                  <select value={config.speed ?? 2} onChange={(e) => setConfig({ ...config, speed: Number(e.target.value) })}>
                    {[1.5, 2, 3, 4].map((v) => <option key={v} value={v}>×{v}</option>)}
                  </select>
                </label>
              )}
              <span className="small subtle">
                {caps.isolation === 'separate-process' ? 'Training and evaluation run in a separate, isolated game process: your own game window and settings are never used.'
                  : caps.isolation === 'in-process' ? 'Training runs in an in-memory simulation of the game.'
                  : 'This game has no isolated instance: training would need explicit permission to control your game window.'}
              </span>
            </div>
          )}
          <div className="row" style={{ marginTop: 8 }}>
            <button onClick={() => ov && setConfig(ov.defaultConfig)}>Reset to defaults</button>
          </div>
        </Panel>

        <RunMonitor gameId={gameId} runs={runs ?? []} selectedRun={selectedRun} onSelect={setSelectedRun} live={active?.id === selectedRun} />

        <Panel title="Checkpoints" tag="Saved policies" accent="var(--c-memory)">
          {!checkpoints?.length ? <Empty>No checkpoints yet.</Empty> : (
            <table>
              <thead><tr><th>Checkpoint</th><th>Level</th><th>Source</th><th className="num">Episode</th><th className="num">States</th><th className="num">Success</th><th className="num">Consistency</th><th>Flags</th><th>Saved</th><th /></tr></thead>
              <tbody>
                {checkpoints.slice(0, 40).map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.id}</td>
                    <td>{c.levelId}</td>
                    <td>{c.source.replace('_', ' ')}</td>
                    <td className="num">{c.episode}</td>
                    <td className="num">{c.states}</td>
                    <td className="num">{pct(c.successRate)}</td>
                    <td className="num">{c.consistency.toFixed(2)}</td>
                    <td className="row">{c.trained && <Badge tone="good">trained</Badge>}{c.isBest && <Badge tone="info">best</Badge>}</td>
                    <td className="small">{ago(c.createdAt)}</td>
                    <td className="row">
                      <button disabled={busy || !!active} onClick={() => run(() => api(`/api/games/${gameId}/checkpoints/${c.id}/activate`, { body: {} }).then(() => ({ message: `Activated ${c.id} as the live policy for ${c.levelId}.` })))}>Activate</button>
                      <button disabled={busy || !!active || ov?.mode !== 'idle'} onClick={() => start(c.levelId, { resumeFromCheckpointId: c.id })}>Continue from here</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>
    </main>
  );
}

function RunMonitor(props: { gameId: string; runs: TrainingRunDTO[]; selectedRun: string | null; onSelect: (id: string) => void; live: boolean }) {
  const { data, error } = usePoll<{ run: TrainingRunDTO; episodes: EpisodeRecordDTO[]; evaluations: EvaluationResultDTO[] }>(
    props.selectedRun ? `/api/games/${props.gameId}/training/runs/${props.selectedRun}?maxPoints=20000` : null,
    props.live ? 1000 : 0,
  );
  const rewardPoints = useMemo(() => thin(movingAverage(data?.episodes ?? [], 25), 400), [data]);
  const evalPoints = useMemo(() => (data?.evaluations ?? []).map((e) => ({ x: e.afterEpisode, y: e.successRate })), [data]);
  const run = data?.run;
  const lastEval = data?.evaluations[data.evaluations.length - 1];

  return (
    <Panel title="Training progress" tag="Run monitor" accent="var(--c-rl)" actions={
      <select value={props.selectedRun ?? ''} onChange={(e) => props.onSelect(e.target.value)}>
        {props.runs.map((r) => <option key={r.id} value={r.id}>{r.levelId} · {r.status} · {r.episodesCompleted} ep · {ago(r.startedAt)}</option>)}
      </select>
    }>
      <ErrorBox error={error} />
      {!run ? <Empty>No training runs yet. Start one from the Levels panel.</Empty> : (
        <>
          <div className="grid cols-4" style={{ marginBottom: 12 }}>
            <Stat label="Status" value={<Badge tone={run.status === 'running' ? 'info' : run.status === 'failed' ? 'critical' : 'neutral'}>{run.status}</Badge>} note={run.stopReason ? `stop: ${run.stopReason}` : undefined} />
            <Stat label="Episodes" value={run.episodesCompleted} note={`max ${run.config.maxEpisodes}`} />
            <Stat label="Latest evaluation" value={pct(lastEval?.successRate)} note={lastEval ? `consistency ${lastEval.consistency.toFixed(2)} · after ep ${lastEval.afterEpisode}` : 'no evaluation yet'} />
            <Stat label="Ready for use" value={run.readyForUse ? <Badge tone="good">yes</Badge> : <Badge>no</Badge>} note={run.resumedFromCheckpointId ? `resumed from ${run.resumedFromCheckpointId}` : 'fresh run'} />
          </div>
          <div className="grid cols-2">
            <div>
              <h3>Episode reward during training (moving average of 25 episodes)</h3>
              <LineChart points={rewardPoints} xLabel="Episode" yLabel="Reward" ariaLabel="Episode reward moving average" />
              <div className="chart-caption">Training episodes use ε-greedy exploration, so rewards are noisier than evaluation results.</div>
            </div>
            <div>
              <h3>Greedy-policy evaluation success rate</h3>
              <LineChart
                points={evalPoints}
                xLabel="Episode"
                yLabel="Success rate"
                formatY={(y) => `${Math.round(y * 100)}%`}
                yDomain={[0, 1]}
                reference={{ y: run.config.targetSuccessRate, label: `target ${Math.round(run.config.targetSuccessRate * 100)}%` }}
                ariaLabel="Evaluation success rate"
                showMarkers
              />
              <div className="chart-caption">Each point: {run.config.evaluationEpisodes} evaluation episodes on unseen seeds.</div>
            </div>
          </div>
          <h3 style={{ marginTop: 16 }}>Evaluation results</h3>
          {!data.evaluations.length ? <Empty>No evaluations yet.</Empty> : (
            <table>
              <thead><tr><th className="num">After episode</th><th className="num">Success</th><th className="num">Mean reward</th><th className="num">Std dev</th><th className="num">Mean steps</th><th className="num">Consistency</th><th>Passed</th></tr></thead>
              <tbody>
                {[...data.evaluations].reverse().slice(0, 15).map((e) => (
                  <tr key={e.id}>
                    <td className="num">{e.afterEpisode}</td>
                    <td className="num">{pct(e.successRate)}</td>
                    <td className="num">{e.meanReward.toFixed(1)}</td>
                    <td className="num">{e.rewardStdDev.toFixed(1)}</td>
                    <td className="num">{e.meanSteps.toFixed(0)}</td>
                    <td className="num">{e.consistency.toFixed(2)}</td>
                    <td>{e.passed ? <Badge tone="good">pass</Badge> : <Badge>below target</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </Panel>
  );
}

function movingAverage(eps: EpisodeRecordDTO[], window: number) {
  const out: { x: number; y: number }[] = [];
  let sum = 0;
  const q: number[] = [];
  for (const e of eps) {
    q.push(e.totalReward);
    sum += e.totalReward;
    if (q.length > window) sum -= q.shift()!;
    out.push({ x: e.episode, y: Number((sum / q.length).toFixed(2)) });
  }
  return out;
}

function thin<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  const stride = Math.ceil(xs.length / max);
  return xs.filter((_, i) => i % stride === 0 || i === xs.length - 1);
}
