/**
 * Mastra Studio entry (http://localhost:4111).
 *
 * This is NOT a separate demo: it builds the same GameAIHarness the API server builds, over the same data
 * directory, and exports its Mastra instance. Studio therefore shows the real Super Agent, its 7 subagents,
 * the 5 game workflows and the shared LibSQL storage (data/mastra-memory.db), and its tools read the real
 * game state: the knowledge database (data/game-ai.db), the level you chose in the companion
 * (data/live-context.json) and a fresh screenshot of the running SuperTux window.
 *
 * Studio never controls the game: AI keyboard control needs a permission grant made in the web app.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GameAIHarness } from '@gaa/harness';
import { registryFromEnvironment } from '@gaa/game-integration';

// `mastra dev` runs a bundle from apps/studio/.mastra/output, so find the repository (the folder that holds
// packages/harness) by walking up from the working directory, unless GAA_ROOT says where it is.
function findRoot(from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'packages', 'harness'))) return dir;
    if (dirname(dir) === dir) throw new Error(`Mastra Studio: cannot find the Game AI repository above ${from}; set GAA_ROOT.`);
  }
}
const root = process.env.GAA_ROOT ?? findRoot(process.cwd());
// Same settings as the API server (LLM model + key). The shared .env sets PORT=4000 for the API server, so Studio
// pins its own port afterwards.
if (existsSync(join(root, '.env'))) process.loadEnvFile(join(root, '.env'));
process.env.PORT = process.env.MASTRA_STUDIO_PORT ?? '4111';
process.env.GAA_WINDOWS_BRIDGE_SCRIPT ??= join(root, 'packages', 'game-integration', 'src', 'native', 'windows-bridge.ps1');

const dataDir = process.env.DATA_DIR ?? join(root, 'data');
console.info(`[studio] repository ${root}; data ${dataDir}; settings ${existsSync(join(root, '.env')) ? '.env loaded' : 'no .env'}; cwd ${process.cwd()}`);
const harness = new GameAIHarness({ dataDir, registry: registryFromEnvironment() }).init();

export const mastra = harness.brain.mastra;
