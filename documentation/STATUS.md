# Implementation status

Status as of 2026-12-10.

## Phases

| # | Phase | Status |
|---|---|---|
| 1 | Architecture and shared types | Done |
| 2 | Game integration layer and mock adapter | Done |
| 3 | Reinforcement learning core | Done (tabular Q-learning; DQN is an interface only) |
| 4 | Persistent memory | Done |
| 5 | AI Brain on Mastra (agents, tools, workflows, memory) | Done (Mastra Studio intentionally not connected) |
| 6 | Harness and HTTP API | Done |
| 7 | Dashboard, game view, floating chat and hints | Done |
| 8 | Tests and documentation | Done |

Files were written in dependency order rather than strictly by phase number.

## Tested

`npm test` runs 66 tests, all passing. `npm run typecheck` is clean.

| Suite | Covers |
|---|---|
| `tests/rl/q-learning.test.ts` | Action space, Q-table, Q-learning update maths, terminal handling, ε decay and exploration, hyperparameter validation, checkpoint round-trip and mismatch rejection, evaluation summary, readiness requiring consecutive passes (a high episode count alone is not enough), max episodes, patience, experience buffer. |
| `tests/rl/encoder-rewards-training.test.ts` | State encoding (distance buckets, independence from absolute position, screens), reward parts and overrides. A **real training run on mock level 1** goes from an untrained policy to a greedy policy that passes readiness. Also: running out of episodes is not reported as ready, and training can be aborted. |
| `tests/game-integration/mock-adapter.test.ts` | Mock labelling, controls, menu flow, pit death, jumping a pit, coins and events, source validation, key-to-action resolution, isolated training instances, seeded reproducibility, adapter registry (register, replace, not found). |
| `tests/brain/memory-and-intent.test.ts` | Per-game knowledge isolation, knowledge upsert, separation of human and AI experience, outcome stats, a single best checkpoint per level, recovery of interrupted runs, intent classification for 9 question types, source priority. |
| `tests/harness/harness.test.ts` | End to end through the harness. Before training: every level reads not trained; chat answers from memory or says it is uncertain; no RL answer is given for an untrained level; human play is recorded only as human; 409 conflicts between modes; input validation; full-game guide. Then: training level 1 to readiness, with AI data recorded only as AI and other levels and games untouched; RL-sourced chat answers; continuous-hint deduplication; resuming from the best checkpoint as `continuing_learning` and stopping. Finally, training a **second, structurally different game** through the same harness. |
| `tests/server/api.test.ts` | Health and status (`studioConnected: false`), games and manifest, 404/400/409 mapping, a play session with chat, hint and frame, training, knowledge, history and observability endpoints. |

Also checked manually:
- `npm run dev` starts both servers.
- All five dashboard pages return 200.
- The API answers chat with on-disk storage.
- `npm run build:web` succeeds.

## Not tested or incomplete

- **LLM path.** Never exercised against a real model; tests run with the LLM disabled. The code handles timeouts and failures by falling back to an "uncertain" answer, but the quality of LLM answers is unverified.
- **DQN.** Only the seam exists (`ActionValueFunction`, plus a vector in `EncodedState`). There is no neural network.
- **UI interaction.** Pages were checked to render (HTTP 200) and the production build passes. Dragging and resizing the chat, the keyboard game controls and the charts have not been tested in a browser or by automated UI tests.
- **Real games.** None are integrated, by design. SuperTux and other games await your approval.
- **Mastra Studio.** Not connected, by design; this waits for your explicit request.
- **Learning from human play.** It updates the Q-table off-policy, but the tests check how human data is recorded and tagged, not whether policy quality improves from human play alone.
- **Level 3 of the mock** ("Twin Pits"). It needs about 2,750 episodes to become ready. Training it was verified in an earlier manual run, not in the automated suite, to keep the tests fast.
- **Intermittent test-startup error.** Twice, the first `vitest run` after editing files failed every suite at load time with `Cannot read properties of undefined (reading 'config')`. Rerunning passed. It did not happen again in more than 10 later runs, including runs right after edits. The likely cause is vitest's dependency cache being written while workers start. If it appears, rerun, or use `npx vitest run --no-file-parallelism`.
