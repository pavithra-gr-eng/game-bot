import { createLogger } from '@gaa/shared';
import type { GameAdapterFactory } from '../interfaces/game-adapter';
import { supertuxFactory } from '../adapters/supertux/adapter';
import { detectSuperTux } from '../adapters/supertux/install';
import { mockPlatformerFactory } from '../mock/mock-platformer/adapter';
import { AdapterRegistry } from './adapter-registry';

const log = createLogger('game-integration.discovery');

/**
 * A real-game plugin: detects an installation and produces an adapter factory.
 * Adding another game = adding one entry here (plus its adapter folder); the Harness and AI Brain are untouched.
 */
export interface GamePlugin {
  gameId: string;
  detect(env: NodeJS.ProcessEnv): GameAdapterFactory | null;
}

export const GAME_PLUGINS: GamePlugin[] = [
  {
    gameId: 'supertux',
    detect: (env) => {
      if (process.platform !== 'win32' && !env.SUPERTUX_ALLOW_NON_WINDOWS) return null; // native bridge is Windows-only
      const install = detectSuperTux(env);
      return install ? supertuxFactory(install, { workDir: env.SUPERTUX_INSTANCES_DIR }) : null;
    },
  },
];

/**
 * Builds a registry from the GAME_ADAPTERS setting (comma list):
 *   "auto" (default) = the mock development game + every installed real game that is detected;
 *   "mock" = mock only; "supertux" / "mock,supertux" = explicit choice (a requested game that is not installed is logged and skipped).
 */
export function registryFromEnvironment(env: NodeJS.ProcessEnv = process.env): AdapterRegistry {
  const wanted = (env.GAME_ADAPTERS ?? 'auto').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const auto = wanted.includes('auto');
  const r = new AdapterRegistry();
  if (auto || wanted.includes('mock') || wanted.includes('mock-platformer')) r.register(mockPlatformerFactory);
  for (const p of GAME_PLUGINS) {
    if (!auto && !wanted.includes(p.gameId)) continue;
    try {
      const f = p.detect(env);
      if (f) { r.register(f); log.info(`Registered installed game ${f.displayName}`); }
      else if (!auto) log.warn(`Game "${p.gameId}" was requested but no installation was found`);
    } catch (err) {
      log.warn(`Detecting ${p.gameId} failed`, { error: String(err) });
    }
  }
  return r;
}
