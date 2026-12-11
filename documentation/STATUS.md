# Status

As of 2026-12-11. SuperTux 0.7.0 on Windows 11.

## Verified

| Check | How |
|---|---|
| Super Agent plans and coordinates every request; agents registered under `src/mastra` | tests/brain/orchestration (scripted model); Mastra Studio lists the Super Agent + 7 agents and 3 workflows |
| Web app has only Game View, Active Agents, Chat, RL Learning Status | production build; screenshot against the live API |
| Continuous capture of the real SuperTux window | live check: ~3 screenshots/s in background capture |
| Get Hint shown on top of the real game window | live check and a desktop screenshot: overlay shown in ~40 ms, API round trip ~200-600 ms |
| Automatic hints about every 5 s, no repeats | live check (1 shown, 3 suppressed as unchanged); tests for subject de-duplication |
| Clicking, typing, hints never take focus or send input | foreground window sampled every 250 ms during live checks: never changed; adapter refuses all input (test) |
| No AI input recorded; RL from human play only; persistence and replay after restart | tests (mock, corridor and passive fixtures) |
| Current level detected on the real game | SuperTux savegame (Tux's world-map dot when the level is entered) |

## Not yet working or not verified

- **Tux and enemy perception on real SuperTux 0.7 frames is unreliable.** On a captured Welcome to Antarctica frame, the camera match is ambiguous and the Tux sprite matches with score 45 against the acceptance limit of 38. Until this is fixed, no human transitions are recorded from the real game, so the RL status stays at "waiting for a level on screen". The threshold was not loosened, because false matches would feed fake learning.
- **Learning from real human play** (therefore also its persistence on the real game) is unverified for the reason above; it is verified on the test fixtures.
- **LLM chat and LLM-written hints** are untested against a real model: no API key was configured. Without one, answers come from game knowledge and learned data.
- Screenshot-only level identification cannot tell levels apart (many share the same tiles); it is only a fallback.
- `npm run play` end to end (player-mode SuperTux plus the app window) was not run in this session; its parts were run separately.
