# Game AI Assist

A gaming buddy for **SuperTux**. You play the real game in its own window. The assistant watches the screen, learns from your play with reinforcement learning, answers questions in a chat, and shows short hints on top of the game window. It never presses a key, never takes focus, and never plays for you.

## Run it (Windows, SuperTux installed)

Requires Node.js 22.13+.

```bash
npm install
npm run play     # API :4000, web app :3000, Mastra Studio :4111, SuperTux in player mode, assistant window
```

`npm run play` starts SuperTux with a **copy** of your SuperTux config (`data/supertux-player-userdir`) where only `pause_on_focusloss` is off, so clicking the assistant never pauses the game. Your own SuperTux config is never written. If SuperTux is already running, the assistant attaches to it.

To run the parts separately: `npm run start:server` (or `dev:server`), `npm run dev:web`, `npm run studio`.

The LLM is optional: put `ANTHROPIC_API_KEY` in `.env` (see `.env.example`). Without a key, chat and hints use game knowledge and what was learned from your play, and say so when they cannot answer.

| Command | What it does |
|---|---|
| `npm test` | vitest suite (mock game, fixtures and real SuperTux data when installed). |
| `npm run typecheck` | Typechecks all packages, the server and the tests. |
| `npm run build:web` | Next.js production build. |
| `npx tsx scripts/supertux/live-check.mts` | Live check against the real game: capture rate, level, Get Hint latency and delivery, automatic hints, focus never taken. |

Data lives in `data/game-ai.db` (knowledge, your gameplay, learned policies) and `data/mastra-memory.db` (conversation memory, workflow snapshots).

## The web app

The main page (http://localhost:3000) and a **floating chat** (http://localhost:3000/chat) that `npm run play` keeps on top beside the SuperTux window:

- **Game View**: the live SuperTux screen (background capture; nothing is sent to the game).
- **Chat**: ask anything ("What is that blue enemy?", "Why did I die?", "What have you learned about this level?"). **Get Hint** shows a friendly one-line hint on top of the game window and in the chat; **Auto hints** shows one about every 5 s when something new is ahead.
- **RL Learning Status**: episode on this level, hazards observed, progress, and what learning is doing.

**New here? Start with [documentation/GETTING_STARTED.md](documentation/GETTING_STARTED.md) (simple step-by-step guide).**

See [documentation/ARCHITECTURE.md](documentation/ARCHITECTURE.md) and [documentation/STATUS.md](documentation/STATUS.md).
