# Architecture

```
 Next.js dashboard ──HTTP──▶ Hono API ──▶ GameAIHarness (central controller)
                                           │
              ┌────────────────────────────┼─────────────────────────────┐
              ▼                            ▼                             ▼
       Game integration              AI Brain (Mastra)            Reinforcement learning
  GameAdapter + registry      Super Agent + 7 subagents,       Q-learning, encoder, rewards,
  (mock platformer only)      tools, 5 workflows, memory       evaluation, readiness, checkpoints
```

Dependencies point one way:
- `shared` ← `reinforcement-learning`, `game-integration` ← `ai-brain` ← `harness` ← `server`.
- The RL package knows nothing about games or Mastra.
- The Brain reaches the harness only through the ports in `packages/ai-brain/src/ports.ts`.

## Harness (`packages/harness`)

The harness is the only component that changes system state.

- **Mode control** (`ModeController`). Each game is in exactly one mode: `idle`, `observing` (a human is playing), `training` or `evaluating`. Starting training while a human is playing, or the reverse, returns **409**.
- **Game sessions** (`GameSessionManager`). Holds one runtime per registered game: its adapter, manifest, state encoder and reward function.
- **Policies** (`PolicyRegistry`). Holds the live Q-learning agent per game and level, loaded lazily from the best checkpoint. It also derives the training status of each level (see below).
- **Training** (`TrainingManager`):
  - Runs in the background on an **isolated training instance** created with `adapter.createTrainingInstance()`, so the live game is never touched.
  - Evaluates periodically, saves a checkpoint after each evaluation, and resumes from the best or latest checkpoint.
  - Every training transition is tagged `source: 'ai'`.
- **Gameplay observation** (`GameplayObserver`):
  - Records human actions with `source: 'human'` and computes rewards and transitions.
  - Sends batches to the Brain's `learn-from-gameplay` workflow, whose first step rejects any non-human batch.
- **Routing.** Chat, hints and training requests go to the Brain's Super Agent.

## Training status and readiness

The status of each level is derived from stored data. Nothing is set by hand.

| Status | When |
|---|---|
| `not_trained` | No checkpoint and no learning data. |
| `training` / `learning` / `evaluation` | A run is active; the status shows its current phase. |
| `continuing_learning` | A run is active that resumed from an existing checkpoint, or a trained level is learning from human play. |
| `trained_checkpoint_available` | A checkpoint exists whose evaluation met the readiness criteria. |

Readiness is decided by evaluation, not by the number of episodes:

1. Run greedy evaluations (ε = 0) on held-out seeds.
2. Require a success rate ≥ target (default 0.9) **and** consistency ≥ minimum (default 0.75).
3. Require that for N consecutive evaluations (default 3).

A run that reaches `maxEpisodes` without meeting this is stored as **not ready**.

## Reinforcement learning (`packages/reinforcement-learning`)

**Algorithm.** Tabular off-policy Q-learning:
- Update rule `Q ← Q + α(r + γ·maxₐ′ Q(s′,a′) − Q)`.
- ε-greedy exploration with multiplicative decay.
- A seeded RNG, so runs are reproducible.

**Q-values.** Stored behind `ActionValueFunction`, the interface a DQN would implement. A DQN is not implemented.

**State.** `ObservationStateEncoder` turns any `GameObservation` into a compact state:
- Uses entity *kinds* (enemy, gap, obstacle, item) relative to the player, bucketed by distance.
- Works for any adapter that reports entities.
- Returns both a table key and a numeric vector; the vector is there for a future DQN.

**Rewards.** `RewardFunction` scores progress, collectibles, enemies defeated, checkpoints and level completion, minus penalties for death and for each step taken. Values can be overridden per game.

**Checkpoints.** A checkpoint stores the Q-table, the hyperparameters and the encoder id and version. Restoring rejects a checkpoint whose encoder or action space does not match.

## AI Brain (`packages/ai-brain`)

The Brain is built on Mastra (`@mastra/core`) and contains:

- **Super Agent.**
  - `SuperAgentOrchestrator` classifies intent with deterministic rules, picks a workflow and records a trace of the decision.
  - There is also a Mastra `Agent` named `superAgent`, with the subagents, workflows and memory attached, for later LLM-driven orchestration.
- **Subagents.** These are Mastra `Agent`s, each with its own instructions and tools: Perception, Knowledge, RL Training, Strategy, Player Behaviour, Hint and Verification.
- **Tools.** Each capability is wrapped in `createTool`, for example `perceive-situation`, `recommend-action`, `verify-action`, `search-game-knowledge` and `start-training`.
- **Workflows**, built with `createWorkflow` and `createStep`:

  | Workflow | Steps |
  |---|---|
  | `answer-question` | perceive → consult RL policy → consult memory → consult LLM → compose |
  | `situational-hint` | perceive → consult RL and memory → draft → finalise (fingerprint-based, no repeats) |
  | `full-game-hints` | gather learning data → assemble a guide by level, objective, obstacle and event |
  | `learn-from-gameplay` | guard human source → update RL policy → store memory → evaluate progress |
  | `training-control` | assess request (resume or fresh) → execute start or stop |

- **Answer priority.** RL policy (only when the level is trained and confidence is high enough) → memory → LLM → an explicit "I'm not sure".
  - Every response lists which sources were consulted and why each was used or skipped.
  - The Verification step can veto an RL suggestion that recorded experience shows to be deadly.
- **Memory.** `GameMemoryStore`, a SQLite database through `node:sqlite`. Every row is scoped by `game_id`. It stores:
  - knowledge;
  - objects and enemies met;
  - sessions, player actions and experiences, each tagged human or AI;
  - strategies, questions and hints;
  - training runs, episodes, evaluations, checkpoints and level status;
  - workflow runs.

  Mastra conversation memory and workflow snapshots are kept in a separate LibSQL file.
- **LLM.** Optional, through the Mastra model router (`anthropic/claude-opus-5-5` by default). Without a key, every path still works and the LLM step reports that it was skipped.

## Game integration (`packages/game-integration`)

`GameAdapter` is the contract a game implements:
- `manifest` (controls, actions, levels, object catalog), `launch` / `shutdown`, `detectWindow`, `observe`, `captureFrame`;
- `performAction(actionId, source)`, `sendInput`, `navigateMenu` and event subscription;
- optionally `createTrainingInstance` and `getLearningHints`.

Adapters are registered in an `AdapterRegistry` and can be replaced.

**Adding a real game** means writing a new adapter and registering it in `defaultRegistry()` in `packages/harness/src/harness.ts`. The RL code, the Brain and the UI need no changes. The test suite demonstrates this with a second, structurally different game, `tests/fixtures/corridor-adapter.ts`.

## Web app (`apps/web`)

| Page | Shows |
|---|---|
| Overview | Harness, Brain, agents, workflows, memory, game integration and RL status. |
| Play | Mock game view and the floating chat. |
| Training | Per-level status, runs, reward and success-rate charts, evaluations and checkpoints (activate, or continue from one). |
| Knowledge | Knowledge, objects and enemies, and player history. |
| Observability | Logs and workflow runs. |

All figures shown come from the API. Nothing is fabricated, and mock data is labelled as such.
