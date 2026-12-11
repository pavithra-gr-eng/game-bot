import type { BrainDependencies, GameMemoryStore, HumanTransition, PolicyPort, PolicyView } from '@gaa/ai-brain';
import { ActionSpace, createCheckpoint, QLearningAgent, restoreAgent, type PolicyCheckpoint, type StateEncoder } from '@gaa/reinforcement-learning';
import { createLogger, type CheckpointDTO, type GameObservation, type LevelLearningStatusDTO, type TrainingStatus } from '@gaa/shared';
import type { GameSessionManager } from './game-session-manager';

interface Entry {
  agent: QLearningAgent;
  checkpointId?: string;
  trained: boolean;
  /** Human experiences (by row id) already incorporated into this agent. */
  humanMark: number;
  /** Human transitions applied to this agent over its lifetime. */
  humanUpdates: number;
}

/**
 * Holds the live Q-learning policies per (game, level), loads them from checkpoints, applies and persists
 * learning from HUMAN gameplay, and derives the learning status of each level. The AI never plays: there is no
 * training run or evaluation episode here.
 */
export class PolicyRegistry implements PolicyPort {
  private entries = new Map<string, Entry>();
  private actionSpaces = new Map<string, ActionSpace>();
  private log = createLogger('harness.policy');
  /** Levels currently being played by a human (gameId → levelId). */
  observing = new Map<string, string>();

  constructor(
    private readonly memory: GameMemoryStore,
    private readonly sessions: GameSessionManager,
  ) {}

  private key(gameId: string, levelId: string) {
    return `${gameId}::${levelId}`;
  }

  actionSpace(gameId: string): ActionSpace {
    let s = this.actionSpaces.get(gameId);
    if (!s) {
      s = new ActionSpace(this.sessions.get(gameId).manifest.actions);
      this.actionSpaces.set(gameId, s);
    }
    return s;
  }

  getEncoder(gameId: string): StateEncoder<GameObservation> {
    return this.sessions.get(gameId).encoder;
  }

  /**
   * Load the agent for a level. Source order: the rolling human-learning working checkpoint when it is
   * newer than the best evaluated snapshot, otherwise the best (or latest) snapshot. Human experiences
   * recorded after the checkpoint's high-water mark are replayed, so human learning survives restarts.
   */
  getAgent(gameId: string, levelId: string, create = false): QLearningAgent | null {
    const k = this.key(gameId, levelId);
    const existing = this.entries.get(k);
    if (existing) return existing.agent;
    const snapshot = this.memory.bestCheckpoint(gameId, levelId) ?? this.memory.latestCheckpoint(gameId, levelId);
    const working = this.memory.workingCheckpoint(gameId, levelId);
    // An AI-trained snapshot made after the working checkpoint was started supersedes it: it already contains the
    // human learning up to its high-water mark, and newer human experience is replayed on top below.
    const aiSupersedes = !!snapshot && !!working && snapshot.source !== 'human_gameplay' && snapshot.createdAt > working.createdAt;
    const useWorking = working && !aiSupersedes && (!snapshot || (working.updatedAt ?? working.createdAt) > snapshot.createdAt);
    const ckpt = useWorking ? working : snapshot;
    let entry: Entry | undefined;
    if (ckpt) {
      try {
        const payload = this.memory.getCheckpointPayload<PolicyCheckpoint>(ckpt.id)!;
        const agent = this.restorePayload(gameId, payload);
        entry = {
          agent, checkpointId: ckpt.id, trained: this.hasTrainedCheckpoint(gameId, levelId),
          humanMark: payload.meta?.humanExperienceMark ?? 0, humanUpdates: payload.meta?.humanUpdates ?? 0
        };
      } catch (e) {
        this.log.error('Failed to restore checkpoint; ignoring it', { checkpointId: ckpt.id, error: String(e) });
      }
    }
    if (!entry) {
      // No usable checkpoint: only build a policy if asked to, or if there is human experience to replay.
      const pendingHuman = this.memory.maxExperienceId(gameId, levelId, 'human');
      if (!create && !pendingHuman) return null;
      entry = { agent: new QLearningAgent(this.actionSpace(gameId)), trained: false, humanMark: 0, humanUpdates: 0 };
    }
    this.entries.set(k, entry);
    const replayed = this.replayHumanExperience(gameId, levelId, entry);
    if (replayed) this.log.info('Replayed human experience not yet in the checkpoint', { gameId, levelId, replayed, from: ckpt?.id ?? 'empty policy' });
    return entry.agent;
  }

  /** Apply stored human experiences newer than the entry's high-water mark (idempotent per mark). */
  private replayHumanExperience(gameId: string, levelId: string, entry: Entry): number {
    const space = this.actionSpace(gameId);
    const rows = this.memory.experiencesAfter(gameId, levelId, entry.humanMark, 'human');
    let n = 0;
    for (const r of rows) {
      if (space.has(r.actionId)) {
        entry.agent.learn({ stateKey: r.stateKey, actionId: r.actionId, reward: r.reward, nextStateKey: r.nextStateKey, done: r.done });
        n++;
      }
      entry.humanMark = r.id;
    }
    entry.humanUpdates += n;
    return n;
  }

  private restorePayload(gameId: string, payload: PolicyCheckpoint, hyper?: Partial<QLearningAgent['hp']>): QLearningAgent {
    const enc = this.getEncoder(gameId);
    return restoreAgent(payload, { actions: this.actionSpace(gameId), encoder: { id: enc.id, version: enc.version }, hyperparameters: hyper });
  }

  restore(gameId: string, checkpointId: string, hyper?: Partial<QLearningAgent['hp']>): QLearningAgent {
    const payload = this.memory.getCheckpointPayload<PolicyCheckpoint>(checkpointId);
    if (!payload) throw new Error(`Checkpoint ${checkpointId} not found`);
    return this.restorePayload(gameId, payload, hyper);
  }

  /** Install an agent as the active policy for a level (after training or resume). */
  setAgent(gameId: string, levelId: string, agent: QLearningAgent, checkpointId?: string): void {
    const payload = checkpointId ? this.memory.getCheckpointPayload<PolicyCheckpoint>(checkpointId) : undefined;
    const prev = this.entries.get(this.key(gameId, levelId));
    this.entries.set(this.key(gameId, levelId), {
      agent, checkpointId, trained: this.hasTrainedCheckpoint(gameId, levelId),
      humanMark: payload?.meta?.humanExperienceMark ?? prev?.humanMark ?? 0,
      humanUpdates: payload?.meta?.humanUpdates ?? prev?.humanUpdates ?? 0,
    });
  }

  /** Human-experience high-water mark of the live policy (carried into AI-training checkpoints). */
  humanMeta(gameId: string, levelId: string): { humanExperienceMark: number; humanUpdates: number } {
    const e = this.entries.get(this.key(gameId, levelId));
    return { humanExperienceMark: e?.humanMark ?? 0, humanUpdates: e?.humanUpdates ?? 0 };
  }

  hasTrainedCheckpoint(gameId: string, levelId: string): boolean {
    return this.memory.listCheckpoints(gameId, levelId, 500).some((c) => c.trained);
  }

  getPolicy(gameId: string, levelId: string): PolicyView {
    const agent = this.getAgent(gameId, levelId);
    const status = this.getLevelStatus(gameId, levelId);
    return { gameId, levelId, agent, encoder: this.getEncoder(gameId), status, trained: this.hasTrainedCheckpoint(gameId, levelId) };
  }

  getLevelStatus(gameId: string, levelId: string): LevelLearningStatusDTO {
    const trained = this.hasTrainedCheckpoint(gameId, levelId);
    const counts = this.memory.experienceCounts(gameId, levelId);
    const aiTransitions = this.memory.listTrainingRuns(gameId, levelId, 500).reduce((a, r) => a + r.aiTransitions, 0);
    const agent = this.entries.get(this.key(gameId, levelId))?.agent ?? null;
    const best = this.memory.bestCheckpoint(gameId, levelId);
    const working = this.memory.workingCheckpoint(gameId, levelId);
    const base = {
      gameId, levelId, humanTransitions: counts.human, aiTransitions: aiTransitions || counts.ai,
      states: agent?.q.size() ?? working?.states ?? best?.states ?? 0, bestCheckpointId: best?.id,
    };
    let status: TrainingStatus;
    let reason: string;
    if (this.observing.get(gameId) === levelId) {
      status = trained ? 'continuing_learning' : 'learning';
      reason = `Learning from the player's gameplay (${counts.human} human transitions so far).`;
      return { ...base, status, reason };
    }
    const stored = this.memory.getLevelStatus(gameId, levelId);
    if (trained) {
      const tb = this.memory.listCheckpoints(gameId, levelId, 500).find((c) => c.trained);
      return { ...base, status: 'trained_checkpoint_available', reason: stored?.status === 'trained_checkpoint_available' ? stored.reason : `Trained checkpoint ${tb?.id} met the evaluation criteria.` };
    }
    if (base.states) reason = `Partial policy (${base.states} states${counts.human ? `, ${counts.human} human transitions` : ''}) has not met the readiness criteria yet.`;
    else reason = stored?.reason ?? 'No learning data yet.';
    return { ...base, status: 'not_trained', reason };
  }

  learnFromHuman(gameId: string, levelId: string, transitions: HumanTransition[]): { applied: number; skipped: number } {
    const agent = this.getAgent(gameId, levelId, true)!;
    const e = this.entries.get(this.key(gameId, levelId))!;
    const space = this.actionSpace(gameId);
    let applied = 0;
    let skipped = 0;
    for (const t of transitions) {
      if (t.source !== 'human' || !space.has(t.actionId)) {
        skipped++;
        continue;
      }
      agent.learn(t);
      applied++;
    }
    e.humanUpdates += applied;
    if (applied) {
      const trained = this.hasTrainedCheckpoint(gameId, levelId);
      this.memory.setLevelStatus(gameId, levelId, trained ? 'continuing_learning' : 'learning', `Applied ${applied} Q-updates from human gameplay.`);
    }
    return { applied, skipped };
  }

  /**
   * Persist human learning: advance the high-water mark to the recorded human experiences and update the
   * level's single rolling working checkpoint in place (no checkpoint-per-flush growth).
   */
  commitHumanLearning(gameId: string, levelId: string, episodeEnded: boolean): { workingCheckpointId?: string; humanMark: number } {
    const e = this.entries.get(this.key(gameId, levelId));
    if (!e) return { humanMark: 0 };
    e.humanMark = Math.max(e.humanMark, this.memory.maxExperienceId(gameId, levelId, 'human'));
    void episodeEnded;
    const enc = this.getEncoder(gameId);
    const payload = createCheckpoint(e.agent, { id: enc.id, version: enc.version }, this.memory.latestCheckpoint(gameId, levelId)?.episode ?? 0, undefined, {
      humanExperienceMark: e.humanMark, humanUpdates: e.humanUpdates,
    });
    const w = this.memory.upsertWorkingCheckpoint({ gameId, levelId, states: e.agent.q.size(), episode: payload.episode, payload });
    return { workingCheckpointId: w.id, humanMark: e.humanMark };
  }

  /** Save an explicit snapshot of a level's policy (the working checkpoint is kept up to date automatically). */
  saveCheckpoint(gameId: string, levelId: string, source: CheckpointDTO['source'], opts: { episode?: number } = {}): CheckpointDTO | null {
    const e = this.entries.get(this.key(gameId, levelId));
    if (!e) return null;
    const enc = this.getEncoder(gameId);
    const episode = opts.episode ?? (this.memory.latestCheckpoint(gameId, levelId)?.episode ?? 0);
    const payload = createCheckpoint(e.agent, { id: enc.id, version: enc.version }, episode, undefined, { humanExperienceMark: e.humanMark, humanUpdates: e.humanUpdates });
    const ckpt = this.memory.saveCheckpoint({
      gameId, levelId, episode, states: e.agent.q.size(), successRate: 0, meanReward: 0, consistency: 0, trained: false, source, payload,
    });
    e.checkpointId = ckpt.id;
    // An evaluated snapshot now holds everything the working checkpoint held.
    this.memory.deleteWorkingCheckpoint(gameId, levelId);
    return this.memory.getCheckpoint(ckpt.id)!;
  }

}

export type { BrainDependencies };
