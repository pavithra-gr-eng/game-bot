/**
 * Squirrel bridge injected ONLY into level copies inside an isolated training instance's private user
 * directory (never into the player's game or files).
 *
 * Action channel: every frame the script re-imports `gaa/in.nut` (written atomically by the adapter) and,
 * when it carries a new sequence number, holds the requested SuperTux controls for `gaa_dt` seconds of
 * game time through Tux's scripting controller. Telemetry channel: after each decision the script stores
 * one line of state in the save-game state table and calls save_state(); the adapter reads that file.
 * Execution modes: game speed while a decision is executed (`gaa_speed`) and while waiting for the next
 * decision (`gaa_idle_speed`): frame-step = run, then nearly freeze (0.05) until the next action;
 * accelerated = speed > 1 throughout; realtime = 1.
 * The script never prints (SuperTux appends console output to the player's own log files).
 */
export const BRIDGE_CONTROLS = ['left', 'right', 'up', 'down', 'jump', 'action'] as const;

export function bridgeScript(badguyNames: string[]): string {
  const names = badguyNames.map((n) => `"${n}"`).join(',');
  return `
// --- Game AI Assist training bridge (isolated instance) ---
if (!("gaa_life" in state)) state.gaa_life <- 0;
state.gaa_life <- state.gaa_life + 1;
gaa_seq <- -1; gaa_keys <- []; gaa_dt <- 0.1; gaa_speed <- 1.0; gaa_idle_speed <- 1.0; gaa_cmd <- ""; gaa_cmdseq <- 0;
local gaa_life = state.gaa_life;
local gaa_names = [${names}];
local gaa_ctrls = [${BRIDGE_CONTROLS.map((c) => `"${c}"`).join(',')}];
local gaa_applied = -1;
local gaa_donecmd = -1;
local gaa_tick = 0;
local gaa_tel = function(ack) {
  local tx = Tux.get_x();
  local vy = 0.0;
  try { vy = Tux.get_velocity_y(); } catch (e) {}
  local s = gaa_life + ";" + ack + ";" + gaa_tick + ";" + tx + ";" + Tux.get_y() + ";" + Tux.get_velocity_x() + ";" + vy + ";" + Tux.get_coins() + ";" + Tux.get_bonus() + ";" + Tux.get_action() + ";";
  foreach (i, n in gaa_names) {
    if (n in sector) {
      try {
        local b = sector[n];
        local bx = b.get_x();
        if (bx - tx < 960 && tx - bx < 960) s += i + "," + bx + "," + b.get_y() + " ";
        else s += i + " ";
      } catch (e) {}
    }
  }
  state.gaa_tel <- s;
  save_state();
};
Tux.use_scripting_controller(true);
foreach (c in gaa_ctrls) Tux.do_scripting_controller(c, false);
try { import("gaa/in.nut"); } catch (e) {}
gaa_donecmd = gaa_cmdseq;
gaa_applied = gaa_seq;
set_game_speed(gaa_idle_speed);
gaa_tel(-1);
while (true) {
  try { import("gaa/in.nut"); } catch (e) {}
  if (gaa_cmdseq != gaa_donecmd) {
    gaa_donecmd = gaa_cmdseq;
    if (gaa_cmd == "kill") { set_game_speed(1.0); Tux.kill(true); }
  }
  if (gaa_seq != gaa_applied) {
    gaa_applied = gaa_seq;
    foreach (c in gaa_ctrls) Tux.do_scripting_controller(c, gaa_keys.find(c) != null);
    set_game_speed(gaa_speed);
    // wait() counts real time: divide by the game speed so every decision spans gaa_dt seconds of game time.
    wait(gaa_dt / gaa_speed);
    // Never throttle the death animation / respawn.
    set_game_speed(Tux.get_action() == "gameover" ? (gaa_speed > 1.0 ? gaa_speed : 1.0) : gaa_idle_speed);
    gaa_tick++;
    gaa_tel(gaa_applied);
  } else {
    if (Tux.get_action() == "gameover") set_game_speed(gaa_speed > 1.0 ? gaa_speed : 1.0);
    wait(0.001);
  }
}
`;
}

/**
 * Contents of gaa/in.nut for one decision / command. The sequence number is written LAST: a partially written
 * file that the game happens to read can never carry a new sequence number with stale keys.
 */
export function inputFile(p: { seq: number; keys: readonly string[]; dt: number; speed: number; idleSpeed: number; cmd?: string; cmdSeq: number }): string {
  const keys = p.keys.map((k) => `"${k}"`).join(',');
  return `gaa_keys <- [${keys}]; gaa_dt <- ${p.dt.toFixed(4)}; gaa_speed <- ${p.speed.toFixed(3)}; gaa_idle_speed <- ${p.idleSpeed.toFixed(3)}; gaa_cmd <- "${p.cmd ?? ''}"; gaa_cmdseq <- ${p.cmdSeq}; gaa_seq <- ${p.seq};\n`;
}
