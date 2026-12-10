import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** A detected SuperTux installation. Nothing in it is ever modified by the platform. */
export interface SuperTuxInstall {
  exe: string;
  dataDir: string;
  version?: string;
  /** The player's own SuperTux user directory (read only: config / key map). */
  userDataDir?: string;
  source: 'env' | 'registry' | 'default-path' | 'path';
}

function dataDirFor(exe: string, explicit?: string): string | undefined {
  const candidates = [explicit, join(dirname(exe), '..', 'data'), join(dirname(exe), 'data'), '/usr/share/games/supertux2', '/usr/share/supertux2'].filter(Boolean) as string[];
  return candidates.find((d) => existsSync(join(d, 'images', 'tiles.strf')));
}

function userDataDir(env: NodeJS.ProcessEnv): string | undefined {
  const dirs = [
    env.SUPERTUX_USER_CONFIG_DIR,
    env.APPDATA ? join(env.APPDATA, 'SuperTux', 'supertux2') : undefined,
    env.HOME ? join(env.HOME, '.local', 'share', 'supertux2') : undefined,
  ].filter(Boolean) as string[];
  return dirs.find((d) => existsSync(join(d, 'config')));
}

/** Windows: look up SuperTux in the uninstall registry (machine and user, 64- and 32-bit views). */
function fromRegistry(): { location: string; version?: string } | undefined {
  if (process.platform !== 'win32') return undefined;
  const roots = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const root of roots) {
    let out = '';
    try {
      out = execFileSync('reg', ['query', root, '/s', '/f', 'SuperTux', '/d'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true });
    } catch {
      continue;
    }
    for (const block of out.split(/\r?\n(?=HKEY_)/)) {
      if (!/DisplayName\s+REG_SZ\s+SuperTux/i.test(block)) continue;
      const loc = block.match(/InstallLocation\s+REG_SZ\s+(.+)/)?.[1]?.trim();
      const ver = block.match(/DisplayVersion\s+REG_SZ\s+(.+)/)?.[1]?.trim();
      if (loc) return { location: loc, version: ver };
    }
  }
  return undefined;
}

function versionFromData(dataDir: string): string | undefined {
  try {
    const v = readFileSync(join(dataDir, 'version.txt'), 'utf8').trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detect SuperTux: SUPERTUX_EXE (+ optional SUPERTUX_DATA) first, then the Windows uninstall registry,
 * then common install paths. Returns null when it is not installed.
 */
export function detectSuperTux(env: NodeJS.ProcessEnv = process.env): SuperTuxInstall | null {
  const make = (exe: string, source: SuperTuxInstall['source'], version?: string): SuperTuxInstall | null => {
    if (!existsSync(exe)) return null;
    const dataDir = dataDirFor(exe, env.SUPERTUX_DATA);
    if (!dataDir) return null;
    return { exe, dataDir, version: version ?? versionFromData(dataDir), userDataDir: userDataDir(env), source };
  };
  if (env.SUPERTUX_EXE) return make(env.SUPERTUX_EXE, 'env');
  const reg = fromRegistry();
  if (reg) {
    const found = make(join(reg.location, 'bin', 'supertux2.exe'), 'registry', reg.version) ?? make(join(reg.location, 'supertux2.exe'), 'registry', reg.version);
    if (found) return found;
  }
  const defaults = process.platform === 'win32'
    ? [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files'].filter(Boolean).map((p) => join(p as string, 'SuperTux', 'bin', 'supertux2.exe'))
    : ['/usr/games/supertux2', '/usr/bin/supertux2', '/usr/local/bin/supertux2'];
  for (const exe of defaults) {
    const f = make(exe, process.platform === 'win32' ? 'default-path' : 'path');
    if (f) return f;
  }
  return null;
}
