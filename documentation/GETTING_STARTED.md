# Getting Started: SuperTux AI Buddy

This guide explains the project in plain words. You do not need to know anything about AI to follow it.

---

## 1. What is this?

You play the game **SuperTux** (a free penguin platform game) on your Windows computer.
While you play, an **AI buddy** sits next to the game and:

- **watches** your game screen (it takes pictures of the game window a few times per second),
- **gives hints** in a small purple pop-up on top of the game ("Whoa dude! 👾 Enemy ahead, jump on it!"),
- **answers questions** in a chat window ("How do I cross this gap?"),
- **learns from how you play** (this is the "RL", reinforcement learning, part) and remembers it next time.

Important: the AI **never presses any key** and **never plays for you**. You are always in control.

---

## 2. What you need

| Thing | Why | How to get it |
|---|---|---|
| Windows 10 or 11 | The game watcher uses Windows features | - |
| Node.js 22.13 or newer | Runs the project | Download from https://nodejs.org (pick "LTS"), install with the default options |
| Git | Downloads the project | https://git-scm.com/download/win |
| SuperTux 0.7 | The game | Open "Command Prompt" and type: `winget install SuperTux.SuperTux` |
| An AI key (optional) | Smarter chat answers and hints | A Moonshot (Kimi) or Anthropic key. Without a key it still works, with simpler answers |

To check Node.js is installed, open Command Prompt and type `node -v`. You should see something like `v22.x` or higher.

---

## 3. Install the project (one time only)

Open **Command Prompt** and type these lines one by one (press Enter after each):

```
git clone https://github.com/pavithra-gr-eng/game-bot.git
cd game-bot
npm install
```

`npm install` downloads everything the project needs. It can take a few minutes.

### Add your AI key (optional, but recommended)

1. In the `game-bot` folder, copy the file `.env.example` and name the copy `.env`.
2. Open `.env` in Notepad and add these lines (use your own key):

```
MOONSHOT_API_KEY=your-key-here
LLM_MODEL=moonshotai/kimi-k2.6
LLM_HINT_MODEL=moonshotai/kimi-k2.6
LLM_HINT_TIMEOUT_MS=12000
```

(Or, for Claude: `ANTHROPIC_API_KEY=your-key-here` and nothing else.)

Never share your `.env` file or put it on GitHub. It is already excluded from Git.

---

## 4. Start everything (every time you want to play)

In Command Prompt, inside the `game-bot` folder, type:

```
npm run play
```

Wait about 20 to 40 seconds. Then these open by themselves:

1. **SuperTux**: the game.
2. **Buddy Chat**: a small chat window on the right side of the game, always on top.
3. **The web page** (http://localhost:3000): game view, agents, chat and the RL learning box.
4. In the background: the API server (http://localhost:4000) and **Mastra Studio** (http://localhost:4111), a page where you can look at the AI agents.

Now play! In SuperTux choose **Start Game**, walk to a level dot and press **Enter**.

To stop everything: close SuperTux and the windows. (The background parts stop when you restart the computer, or you can end the `node` processes in Task Manager.)

---

## 5. How to use it while playing

| Button / box | What it does |
|---|---|
| **💡 Get Hint** | A friendly hint pops up at the top of the game and also appears in the chat |
| **▶ Auto hints** | Hints come by themselves about every 5 seconds. Click again to stop |
| **Ask a question…** + **Send** | Ask anything: "What is that blue enemy?", "Why did I die?", "What have you learned about this level?" |
| **Agents** box (web page) | Shows which AI agent is working right now: Running, Completed, Idle |
| **RL Learning Status** box | Episode, hazards seen, progress, moves recorded, completions, and whether the level is "Still learning" or "Trained" |

The chat beside the game and the chat on the web page show the **same conversation**.

---

## 6. The big picture (how it works)

Think of a football team:

- **The Harness** is the **coach**. It is in charge of everything: it watches the game, decides when to learn, starts hints, and keeps all the data.
- **The Super Agent** is the **captain**. For every question or hint it decides which helpers (agents) should work on it.
- **The agents** are the **players**. Each one has one job (see section 8).
- **Mastra** is the **stadium**: the AI framework the agents, tools and workflows run in.
- **The LLM** (Kimi or Claude) is the **language brain** the agents use to write nice sentences.

### What happens when you click "Get Hint"

```
You click Get Hint
   → web page asks the API server
   → Harness passes it to the Super Agent
   → Super Agent runs the "situational hint" workflow:
        1. Perception Agent looks at the latest game picture (where is Tux, enemies, gaps)
        2. Strategy + Verification Agents check what was learned from your play
        3. Knowledge Agent looks up game facts (what this enemy does)
        4. Hint Agent writes one short friendly line (with the LLM if a key is set)
        5. Hint Agent shows it on top of the game window
   → the hint also appears in the chat
```

### What happens when you ask a question

```
You type a question
   → Super Agent decides what kind of question it is (enemy? gap? why did I die? ...)
   → it runs the "answer question" workflow with the right agents
   → the answer appears in both chats
```

### How learning works (RL)

```
Every moment while you play (and SuperTux is the active window):
   1. the game window is photographed (in the background, the game keeps running)
   2. the picture is analysed: where is Tux, which level, enemies, coins
   3. the keys YOU are holding are read (read only, nothing is pressed)
   4. "situation + your key + what happened next" is saved as one "transition"
   5. the learning table (Q-learning) is updated and saved to disk
Next time you start, it continues from where it stopped.
```

When you finish a level, SuperTux writes it in its own save file. The buddy reads that file (it never changes it) and records the completion as **evidence**. It is **not** counted as something the AI learned.

A level is shown as **Trained** only when all of these are true:
1,500 recorded moves, 150 learned situations, and 3 completions seen while you played.

---

## 7. Folder structure (what is where)

```
game-bot/
├── apps/                      ← the programs you start
│   ├── server/                ← API server (port 4000). The web page and chat talk to it
│   ├── web/                   ← the web page + the floating chat (port 3000)
│   │   └── src/
│   │       ├── app/page.tsx         ← main page (game view, agents, chat, RL box)
│   │       ├── app/chat/page.tsx    ← the floating buddy chat
│   │       └── components/          ← the boxes: Chat, ActiveAgents, GameView, RlStatus
│   └── studio/                ← Mastra Studio (port 4111), to look inside the agents
│
├── packages/                  ← the building blocks
│   ├── harness/               ← THE COACH: controls everything
│   │   └── src/
│   │       ├── harness.ts           ← main controller
│   │       ├── live-game-watcher.ts ← finds the SuperTux window and starts watching
│   │       ├── gameplay-observer.ts ← records your moves, deaths, completions
│   │       ├── policy-registry.ts   ← keeps and saves the learned RL tables
│   │       └── auto-hints.ts        ← the "hint every 5 seconds" timer
│   │
│   ├── ai-brain/              ← the AI part (Mastra)
│   │   └── src/
│   │       ├── mastra/agents/       ← the Super Agent and the 7 agents (one file each)
│   │       ├── mastra/workflows/    ← step-by-step recipes (answer, hint, learn)
│   │       ├── mastra/tools/        ← small actions agents can use (look at the screen, search facts...)
│   │       ├── mastra/index.ts      ← registers everything with Mastra
│   │       ├── llm/                 ← which AI model to use (from .env)
│   │       └── memory/              ← the database (knowledge, your play, hints)
│   │
│   ├── game-integration/      ← connects to the real game
│   │   └── src/
│   │       ├── adapters/supertux/   ← SuperTux: screen reading, levels, save file, Tux finder
│   │       └── native/              ← Windows helper: screenshots, key reading, the purple pop-up
│   │
│   ├── reinforcement-learning/ ← the learning maths (Q-learning)
│   └── shared/                ← common types used by everything
│
├── scripts/
│   ├── play.mts               ← "npm run play": starts everything
│   └── supertux/live-check.mts ← a quick test against the real game
├── tests/                     ← automatic tests ("npm test")
├── documentation/             ← this guide, ARCHITECTURE.md, STATUS.md
├── data/                      ← YOUR saved data (created automatically, not on GitHub)
└── .env                       ← YOUR AI key (not on GitHub)
```

---

## 8. The agents (who does what)

| Agent | Job, in one sentence |
|---|---|
| **Super Agent** | The captain: decides which agents and which AI model handle each question or hint |
| **Game Perception Agent** | Looks at the latest game picture: Tux, enemies, gaps, coins, progress |
| **Game Knowledge Agent** | Knows the game facts: controls, enemies, hazards, levels |
| **RL Learning Agent** | Reports what was learned from your play |
| **Game Strategy Agent** | Suggests the best next move from what was learned |
| **Player Behaviour Agent** | Looks at your deaths, their causes and your habits |
| **Hint Agent** | Writes the short friendly hint and shows it on the game |
| **Verification Agent** | Double-checks a suggestion before it is used |

The three **workflows** (recipes):

| Workflow | Used for |
|---|---|
| `answer-question` | Chat questions |
| `situational-hint` | Get Hint and auto hints |
| `learn-from-gameplay` | Saving what was learned from your play |

You can see all of them in **Mastra Studio**: http://localhost:4111 → "Agents" and "Workflows".

---

## 9. Where your data is saved

Everything is in the `data/` folder (on your computer only):

| File | Contains |
|---|---|
| `data/game-ai.db` | Game knowledge, your recorded play, learned RL tables, hints |
| `data/mastra-memory.db` | Chat memory and workflow history |
| `data/supertux-player-userdir/` | A copy of SuperTux settings so clicking the chat does not pause the game |
| `data/logs/` | Logs of the background server and web page |

Delete `data/` to start completely fresh.

---

## 10. Useful commands

| Command | What it does |
|---|---|
| `npm run play` | Start everything (game, chat, web page, Studio) |
| `npm run start:server` | Start only the API server |
| `npm run dev:web` | Start only the web page |
| `npm run studio` | Start only Mastra Studio |
| `npm test` | Run the automatic tests |
| `npm run typecheck` | Check the code for mistakes |
| `npm run build:web` | Build the web page for production |

---

## 11. Problems and fixes

| Problem | Fix |
|---|---|
| `node` is not recognised | Install Node.js (section 2) and open a new Command Prompt |
| The chat says it cannot connect | The API server is not running: run `npm run play` again |
| "SuperTux is not running" | Start SuperTux, or run `npm run play` |
| The game pauses when I click the chat | Close SuperTux and start it with `npm run play` (it uses a copy of your settings where pausing is off) |
| Answers are simple / "not sure" | No AI key: add one to `.env` (section 3) and restart |
| A Windows "Press Win + G" message appears | That is Windows Game Bar, not this project. Turn it off in Windows Settings → Gaming → Game Bar |
| RL box says "waiting for a level on screen" | Go into a level. Learning only happens while you play a level and SuperTux is the active window |

---

## 12. Honest limits (today)

- Finding Tux in the screenshot now works on real SuperTux frames, but it takes about 1 to 2 seconds per picture, so not every single move is recorded.
- Working out exactly where the screen is inside the level can still be wrong on some levels; then positions of hazards and progress may be off.
- The AI never plays the game and never presses keys. That is on purpose.
