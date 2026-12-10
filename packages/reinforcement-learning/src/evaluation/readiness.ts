import type { EvaluationMetrics } from './evaluator';

/**
 * Configurable stopping / readiness criteria.
 * A policy is "trained" only when evaluation performance meets the target success rate AND
 * consistency for a number of consecutive evaluations — never merely by episode count.
 */
export interface StoppingCriteria {
  maxEpisodes: number;
  targetSuccessRate: number;
  minConsistency: number;
  /** Consecutive passing evaluations required to declare the policy trained. */
  requiredPassingEvaluations: number;
  /** Stop after this many evaluations without improvement of the best score (0 = disabled). */
  patience: number;
}

export const DEFAULT_STOPPING_CRITERIA: StoppingCriteria = {
  maxEpisodes: 1500,
  targetSuccessRate: 0.9,
  minConsistency: 0.75,
  requiredPassingEvaluations: 3,
  patience: 0,
};

export interface ReadinessAssessment {
  ready: boolean;
  passedThisEvaluation: boolean;
  consecutivePasses: number;
  shouldStop: boolean;
  stopReason?: 'criteria_met' | 'max_episodes' | 'no_improvement';
  reason: string;
}

export function evaluationPasses(m: EvaluationMetrics, c: StoppingCriteria): boolean {
  return m.episodes > 0 && m.successRate >= c.targetSuccessRate && m.consistency >= c.minConsistency;
}

/** Score used to compare evaluations (for "best checkpoint" and patience). */
export function evaluationScore(m: EvaluationMetrics): number {
  return m.successRate * 1000 + m.meanProgress * 100 + m.consistency * 10 + m.meanReward * 0.001;
}

export class ReadinessTracker {
  private consecutive = 0;
  private bestScore = -Infinity;
  private sinceImprovement = 0;
  readonly history: EvaluationMetrics[] = [];

  constructor(readonly criteria: StoppingCriteria) {}

  assess(m: EvaluationMetrics, episodesCompleted: number): ReadinessAssessment & { improved: boolean } {
    this.history.push(m);
    const passed = evaluationPasses(m, this.criteria);
    this.consecutive = passed ? this.consecutive + 1 : 0;
    const score = evaluationScore(m);
    const improved = score > this.bestScore + 1e-9;
    if (improved) {
      this.bestScore = score;
      this.sinceImprovement = 0;
    } else this.sinceImprovement++;

    const ready = this.consecutive >= this.criteria.requiredPassingEvaluations;
    let stopReason: ReadinessAssessment['stopReason'];
    if (ready) stopReason = 'criteria_met';
    else if (episodesCompleted >= this.criteria.maxEpisodes) stopReason = 'max_episodes';
    else if (this.criteria.patience > 0 && this.sinceImprovement >= this.criteria.patience) stopReason = 'no_improvement';

    const reason = ready
      ? `Passed ${this.consecutive} consecutive evaluations (success ${(m.successRate * 100).toFixed(0)}%, consistency ${m.consistency.toFixed(2)}).`
      : passed
        ? `Evaluation passed (${this.consecutive}/${this.criteria.requiredPassingEvaluations} consecutive required).`
        : `Evaluation below target: success ${(m.successRate * 100).toFixed(0)}% (target ${(this.criteria.targetSuccessRate * 100).toFixed(0)}%), consistency ${m.consistency.toFixed(2)} (min ${this.criteria.minConsistency}).`;

    return { ready, passedThisEvaluation: passed, consecutivePasses: this.consecutive, shouldStop: !!stopReason, stopReason, reason, improved };
  }
}
