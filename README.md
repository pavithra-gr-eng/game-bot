# Game AI Assist

A modular platform that **learns to play a game with reinforcement learning** and uses what it learned to answer players' questions and give hints.

The **only game connected today is a development mock** (`mock-platformer`, a small 2-D platformer simulated in Node). It is labelled as a mock everywhere it appears. No real game is integrated, and Mastra Studio is **not** connected.

## Run it

Requires Node.js 22.13+ (it uses the built-in `node:sqlite` without flags). Developed on Node 26.

```bash
npm install
npm run dev          # API on http://localhost:4000 and dashboard on http://localhost:3000
```

Or run each half in its own terminal with `npm run dev:server` and `npm run dev:web`.

The app runs without any API key. To let the Brain use an LLM as the **last** source for chat answers and hints, copy `.env.example` to `.env` and set `ANTHROPIC_API_KEY`. RL answers and memory answers never depend on it.

| Command | What it does |
|---|---|
| `npm test` | Runs the vitest suite: 66 tests, including real Q-learning runs on the mock. |
| `npm run typecheck` | Typechecks all packages, the server and the tests. |
| `npm run build:web` | Builds the Next.js production bundle. |

Data is stored in `data/game-ai.db` (platform memory, RL runs and checkpoints) and `data/mastra-memory.db` (Mastra conversation memory and workflow snapshots). Delete them to start from scratch.

## Using it

1. Open **Play**, press **Start session**, then press Enter in the game view and play with the arrow keys, Space and Ctrl. Your inputs are recorded as human gameplay.
2. Use the floating chat (top right) to ask questions such as "how do I cross this gap?". It also has a manual hint, a continuous hint (every 5 s, never repeated) and a full-game hint panel.
3. Open **Training** and press **Train** on a level. The AI trains on an isolated copy of the game. A level counts as trained only when repeated greedy evaluations pass the success-rate and consistency targets.
4. Once a level is trained, situational chat answers and hints come from the RL policy, and the response shows that source.

## Layout

```
packages/shared               types shared by every layer (observations, DTOs, logger, errors)
packages/reinforcement-learning  Q-learning, state encoder, rewards, evaluation, readiness, checkpoints
packages/game-integration     GameAdapter interface, adapter registry, the mock platformer
packages/ai-brain             Mastra agents, tools, workflows, Super Agent, SQLite memory
packages/harness              central controller: modes, sessions, training, observation, routing
apps/server                   Hono HTTP API over the harness
apps/web                      Next.js dashboard, game view and floating chat
tests/                        vitest suites and fixtures (including a second test game)
documentation/                architecture and implementation status
```

See [documentation/ARCHITECTURE.md](documentation/ARCHITECTURE.md) for how the pieces fit together and [documentation/STATUS.md](documentation/STATUS.md) for what is implemented, what is tested and what is incomplete.

## SuperTux integration (Windows)

SuperTux is plugged in through the generic adapter layer (`packages/game-integration/src/adapters/supertux`); the Harness and AI Brain have no SuperTux-specific code.

- **Detection:** `SUPERTUX_EXE` (+ optional `SUPERTUX_DATA`), else the Windows uninstall registry, else `C:\Program Files\SuperTux`.
- **Which games load:** `GAME_ADAPTERS=auto` (default: mock + every detected game), `mock`, `supertux` or `mock,supertux`.
- **Training:** always in a separate, isolated SuperTux process with its own user dir (your saves, config and window are untouched). Modes: `frame-step` (default), `accelerated` (`speed` 1-4), `realtime`.
- **Live game:** observation only: background screenshots, screenshot perception and your keys while SuperTux has focus. Pick the level you are playing (`POST /api/games/supertux/level-context {"levelId": "..."}`) so perception knows the map. AI input to your window needs an explicit grant (`POST /api/games/supertux/control-permission {"confirm": true}`), revocable with `DELETE`.
- **Real-game tests:** `npm test` runs them automatically when SuperTux is installed; set `SKIP_REAL_GAME_TESTS=1` to skip.

### Dashboard for a real game
Pick the game in the top-right **Game** selector (remembered per browser).
- **Play + Assistant** (real games): window status, live view (background screenshots, 1/s), "Level you are playing" selector, *Start observing my play* (records your play as human gameplay only while the game window has focus), recognised objects near you, and **AI control of your game window** (off by default; *Allow AI control…* asks for confirmation and expires after 5/15/60 min; *Revoke now*).
- **RL Training**: execution mode (frame-step / accelerated with speed / real time) as supported by the game, isolation note, Train / Continue / Fresh run per level, progress charts, evaluations and checkpoints.

### Scripts (real SuperTux, Windows)
- `npx tsx scripts/supertux/train-run.mts <dataDir> <levelId> <episodes> <status.json>`: an isolated training run through the Harness (accelerated ×4), status written every 10 s.
- `npx tsx scripts/supertux/live-pipeline-check.mts <workDir> <levelId>`: checks the live-game path on a separate SuperTux window driven by an AI stand-in (detection, screenshots, perception, events, and that nothing is recorded as human play without focus).
