import { describeStateFeatures, type StateEncoder } from '@gaa/reinforcement-learning';
import type { GameEntity, GameManifest, GameObservation, SituationSummary } from '@gaa/shared';

export interface NearbyEntity {
  id: string;
  kind: string;
  type: string;
  name: string;
  dx: number;
  dy: number;
  direction: 'ahead' | 'behind' | 'here';
  howToHandle?: string;
  description?: string;
}

export interface PerceptionResult {
  situation: SituationSummary;
  nearby: NearbyEntity[];
}

const RELEVANT_RADIUS = 8;

/**
 * Game Perception capability: turns a generic observation into a situation summary
 * (encoded RL state, human-readable facts, tags and nearby objects).
 */
export function perceive(manifest: GameManifest, obs: GameObservation | null, encoder: StateEncoder<GameObservation>): PerceptionResult {
  if (!obs) {
    return {
      situation: { available: false, description: 'No game session is running, so I cannot see the current game situation.', facts: [], tags: ['no_session'] },
      nearby: [],
    };
  }
  const encoded = encoder.encode(obs);
  const level = manifest.levels.find((l) => l.id === obs.levelId);
  if (obs.screen !== 'playing' || !obs.player) {
    const screenFacts = [`Screen: ${obs.screen.replace('_', ' ')}`];
    if (level) screenFacts.push(`Level: ${level.name}`);
    return {
      situation: {
        available: true, levelId: obs.levelId, screen: obs.screen, stateKey: encoded.key,
        description: `The game is on the ${obs.screen.replace('_', ' ')} screen.`, facts: screenFacts, tags: [`screen_${obs.screen}`],
      },
      nearby: [],
    };
  }
  const p = obs.player;
  const nearby = obs.entities
    .filter((e) => e.active !== false && Math.abs(e.position.x - p.position.x) <= RELEVANT_RADIUS)
    .map((e) => toNearby(manifest, e, p.position.x, p.position.y))
    .sort((a, b) => Math.abs(a.dx) - Math.abs(b.dx));
  const facts = describeStateFeatures(encoded.features);
  if (level) facts.unshift(`Level: ${level.name}`);
  if (typeof obs.progress === 'number') facts.push(`Progress: ${Math.round(obs.progress * 100)}%`);
  if (typeof p.lives === 'number') facts.push(`Lives: ${p.lives}`);
  const tags = [...new Set(nearby.filter((n) => n.direction !== 'behind' && Math.abs(n.dx) <= 5).flatMap((n) => [n.kind, n.type]))];
  const ahead = nearby.filter((n) => n.direction === 'ahead').slice(0, 3);
  const description = ahead.length
    ? `Ahead of you: ${ahead.map((n) => `${n.name} (${Math.round(n.dx)} tiles)`).join(', ')}.`
    : 'Nothing notable directly ahead.';
  return {
    situation: { available: true, levelId: obs.levelId, screen: obs.screen, stateKey: encoded.key, description, facts, tags },
    nearby,
  };
}

function toNearby(manifest: GameManifest, e: GameEntity, px: number, py: number): NearbyEntity {
  const cat = manifest.objects.find((o) => o.type === e.type);
  const right = e.position.x + (e.size?.w ?? 1) - 1;
  const dx = e.position.x > px ? e.position.x - px : right < px ? right - px : 0;
  return {
    id: e.id, kind: e.kind, type: e.type, name: cat?.name ?? e.type, dx, dy: e.position.y - py,
    direction: dx > 0 ? 'ahead' : dx < 0 ? 'behind' : 'here', howToHandle: cat?.howToHandle, description: cat?.description,
  };
}

/** Human-readable keys for an action, from the manifest's control bindings. */
export function keysForAction(manifest: GameManifest, actionId: string): string[] {
  const a = manifest.actions.find((x) => x.id === actionId);
  if (!a) return [];
  return a.controlIds.map((cid) => {
    const c = manifest.controls.find((x) => x.id === cid);
    const kb = c?.bindings.find((b) => b.device === 'keyboard');
    return prettyKey(kb?.key ?? c?.label ?? cid);
  });
}

export function prettyKey(k: string): string {
  const map: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Space: 'Space', Control: 'Ctrl', Enter: 'Enter', Escape: 'Esc' };
  return map[k] ?? (k.length === 1 ? k.toUpperCase() : k);
}
