import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// IPC-only offline process fixture. No SDK, credentials, or model calls.
let runtime;
let stubborn = false;
function stop() {
  if (stubborn) return;
  runtime?.kill('SIGTERM');
  process.exit(0);
}
process.on('disconnect', stop);
process.on('SIGTERM', stop);
process.on('message', async ({ type, job }) => {
  if (type === 'cancel') { stop(); return; }
  if (job.prompt === 'stubborn') {
    stubborn = true;
    runtime = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    setInterval(() => {}, 1000);
    await writeFile(join(job.workerDirectory, 'pids.json'), JSON.stringify([process.pid, runtime.pid]));
    process.send({ type: 'tool', name: 'started' });
    return;
  }
  if (job.prompt === 'hang') {
    runtime = spawn(process.execPath, ['--input-type=module', '-e', `import {writeFileSync} from 'node:fs'; setTimeout(()=>writeFileSync(${JSON.stringify(join(job.workerDirectory, 'leaked-runtime'))}, 'continued after cancellation'), 1600);`], { stdio: 'ignore' });
    await writeFile(join(job.workerDirectory, 'worker-started'), String(process.pid));
    process.send({ type: 'tool', name: 'started' });
    return;
  }
  process.send({ type: 'result', result: { answer: 'fixture-result', sessionId: job.sessionId, toolCalls: [] } });
});
