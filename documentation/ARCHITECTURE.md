# Architecture

```
apps/server     Hono HTTP API (:4000); starts the Harness and its background services
apps/web        Next.js app (:3000): Game View, Active Agents, Chat, RL Learning Status
apps/studio     Mastra Studio (:4111) over the same agents, tools and workflows
packages/harness            central controller
packages/ai-brain           Mastra agents, tools, workflows; LLM selection; memory
packages/game-integration   game adapters (SuperTux, mock), Windows native bridge, perception
packages/reinforcement-learning   tabular Q-learning, encoders, rewards
packages/shared             types, errors, logging
```

## Harness (`packages/harness`)

`GameAIHarness` owns everything that runs:

- **LiveGameWatcher** polls for the SuperTux window every 2 s, attaches (observation only), and detaches when the window closes.
- **GameplayObserver** samples the keys the player holds (only while SuperTux has focus) and the perceived game state each tick, records human transitions, and feeds them to the policy. AI-sourced input is never recorded as human.
- **PolicyRegistry** keeps one Q-learning agent per level, saves a rolling working checkpoint, and replays human experience after a crash, so learning continues across sessions.
- **AutoHints** runs the hint workflow about every 5 s when enabled; it shows nothing when nothing new is ahead.
- `rlStatus`, `liveStatus`, `agents` back the web app. Nothing in the Harness stops or pauses on chat activity.

## AI Brain (`packages/ai-brain/src`)

```
mastra/agents/      super-agent.ts + one file per agent, index.ts (registry)
mastra/tools/       perception, knowledge, RL, player, game (show-hint-in-game) tools
mastra/workflows/   answer-question, situational-hint, learn-from-gameplay (+ consult.ts, shared.ts)
mastra/index.ts     createMastra(): agents, workflows, storage, memory registration
orchestration/      intent classification, agent activity monitor, tool tracing
llm/                per-task model selection (chat / hint), timeouts
```

The **Super Agent** plans every request: it classifies the intent, picks the workflow and the agents involved, records the plan, and coordinates delegation to the subagents. Agents: Perception, Knowledge, RL Learning, Strategy, Player Behaviour, Hint, Verification. The `AgentActivityMonitor` records real start/finish of each agent and tool for the Active Agents panel.

LLM per task: `LLM_MODEL` (chat, default Sonnet) and `LLM_HINT_MODEL` (hints, default Haiku, short timeout). Without a key every path falls back to knowledge and learned data.

## Game integration (`packages/game-integration`)

The SuperTux adapter is **observation only**: `performAction` and `sendInput` always throw. The Windows bridge (a PowerShell process with inline C#) does background capture (`PrintWindow`), key-state polling (`GetAsyncKeyState`) and the hint overlay: a click-through, no-activate, top-most window placed at the top of the game window.

Perception registers screenshots against the level's tiles and matches sprites. It runs on a worker thread (`perception-host.ts`), so the API and hints are never blocked. The current level comes from SuperTux's savegame (Tux's world-map position when a level is entered, read only); screenshot identification is a fallback that accepts only strong matches.
