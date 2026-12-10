// Starts the API server and the web dashboard together (cross-platform; `&` does not work in Windows cmd).
import { spawn } from 'node:child_process';

const procs = ['dev:server', 'dev:web'].map((script) => {
  const p = spawn('npm', ['run', script], { stdio: 'inherit', shell: true });
  p.on('exit', (code) => {
    console.log(`[dev] ${script} exited with code ${code}`);
    shutdown();
  });
  return p;
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const p of procs) if (p.exitCode === null) p.kill();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
