import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { askedMajor, query } from './fixtures/support.ts';

// The processes whose command line names the data directory: the server's
// postmaster, as pg_ctl starts it.
function serverProcesses(dataDirectory: string): number[] {
  return execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(`-D ${dataDirectory}`))
    .map((line) => Number.parseInt(line, 10));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('it leaves no server running when the process that started it is killed with SIGKILL', async () => {
  const entry = new URL('./index.ts', import.meta.url).href;
  const script = [
    `import { startPostgres } from ${JSON.stringify(entry)};`,
    `const server = await startPostgres({ major: ${askedMajor()} });`,
    'console.log(server.url);',
    'setInterval(() => {}, 60_000);',
  ].join('\n');
  const parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [url] = (await once(createInterface({ input: parent.stdout }), 'line')) as [string];
  const dataDirectory = await query(url, 'show data_directory');
  assert.notDeepEqual(serverProcesses(dataDirectory), [], 'the server runs');

  parent.kill('SIGKILL');
  const [, signal] = await once(parent, 'exit');
  assert.equal(signal, 'SIGKILL');

  const deadline = Date.now() + 15_000;
  while ((serverProcesses(dataDirectory).length > 0 || existsSync(dataDirectory)) && Date.now() < deadline) {
    await sleep(100);
  }
  const left = serverProcesses(dataDirectory);
  try {
    assert.deepEqual(left, [], 'no server process is left');
    assert.equal(existsSync(path.dirname(dataDirectory)), false, 'its directory is removed');
  } finally {
    // A failing run takes down what it found, so that it leaves nothing behind.
    for (const pid of left) process.kill(pid, 'SIGQUIT');
    while (serverProcesses(dataDirectory).length > 0 && Date.now() < deadline + 15_000) await sleep(100);
    await rm(path.dirname(dataDirectory), { recursive: true, force: true });
  }
});
