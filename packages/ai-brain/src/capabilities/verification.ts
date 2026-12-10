import type { GameManifest } from '@gaa/shared';
import type { GameMemoryStore } from '../memory/game-memory-store';

export interface VerificationResult {
  verified: boolean;
  notes: string[];
  samples: number;
  deathRate: number;
}

/**
 * Verification capability: checks a suggested action against the game's control definitions
 * and against recorded experience outcomes before it is shown to the player.
 */
export function verifyAction(
  memory: GameMemoryStore,
  manifest: GameManifest,
  input: { gameId: string; levelId?: string; stateKey?: string; actionId: string },
): VerificationResult {
  const notes: string[] = [];
  const action = manifest.actions.find((a) => a.id === input.actionId);
  if (!action) return { verified: false, notes: [`Action "${input.actionId}" does not exist in ${manifest.name}.`], samples: 0, deathRate: 0 };
  const missing = action.controlIds.filter((c) => !manifest.controls.some((x) => x.id === c));
  if (missing.length) return { verified: false, notes: [`Action uses unknown controls: ${missing.join(', ')}`], samples: 0, deathRate: 0 };
  if (!action.trainable) notes.push('Action is not part of the gameplay action space.');
  notes.push(`Action maps to valid controls (${action.controlIds.join(' + ') || 'no keys'}).`);

  if (!input.levelId || !input.stateKey) {
    return { verified: action.trainable, notes: [...notes, 'No state given: outcome history not checked.'], samples: 0, deathRate: 0 };
  }
  const stats = memory.experienceOutcomeStats(input.gameId, input.levelId, input.stateKey, input.actionId);
  const deathRate = stats.samples ? stats.deaths / stats.samples : 0;
  if (stats.samples >= 5 && deathRate > 0.4) {
    notes.push(`Rejected: this action led to death in ${(deathRate * 100).toFixed(0)}% of ${stats.samples} recorded attempts in this situation.`);
    return { verified: false, notes, samples: stats.samples, deathRate };
  }
  notes.push(
    stats.samples
      ? `Recorded outcomes: ${stats.samples} attempts, ${(deathRate * 100).toFixed(0)}% deaths.`
      : 'No recorded outcomes for this exact situation yet.',
  );
  return { verified: action.trainable, notes, samples: stats.samples, deathRate };
}
