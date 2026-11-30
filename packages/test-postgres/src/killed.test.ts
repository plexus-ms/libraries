import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { askedMajor, processes, query, supervisors } from './fixtures/support.ts';
import { startPostgres } from './index.ts';

// The processes whose command line names the data directory: the server's
// postmaster, as pg_ctl starts it.
function serverProcesses(dataDirectory: string): number[] {
  return processes()
    .filter(({ command }) => command.includes(`-D ${dataDirectory}`))
    .map(({ pid }) => pid);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits for the server of `dataDirectory` and its directory to go, and
// asserts that they went. A failing run takes down what it found, so that it
// leaves nothing behind.
async function assertGone(dataDirectory: string) {
  const deadline = Date.now() + 15_000;
  while ((serverProcesses(dataDirectory).length > 0 || existsSync(dataDirectory)) && Date.now() < deadline) {
    await sleep(100);
  }
  const left = serverProcesses(dataDirectory);
  try {
    assert.deepEqual(left, [], 'no server process is left');
    assert.equal(existsSync(path.dirname(dataDirectory)), false, 'its directory is removed');
  } finally {
    for (const pid of left) process.kill(pid, 'SIGQUIT');
    while (serverProcesses(dataDirectory).length > 0 && Date.now() < deadline + 15_000) await sleep(100);
    await rm(path.dirname(dataDirectory), { recursive: true, force: true });
  }
}

// A caller in a process of its own: it starts a server, prints its data
// directory and then, unless told to end, waits. With `group` it leads a process group of
// its own, as a shell's foreground job does.
async function caller(options: { end?: boolean; group?: boolean } = {}) {
  const entry = new URL('./index.ts', import.meta.url).href;
  const script = [
    "import { execFileSync } from 'node:child_process';",
    `import { startPostgres } from ${JSON.stringify(entry)};`,
    `const server = await startPostgres({ major: ${askedMajor()} });`,
    "const show = ['-X', '-At', '-d', server.url, '-c', 'show data_directory'];",
    "console.log(execFileSync('psql', show, { encoding: 'utf8' }).trim());",
    options.end ? '' : 'setInterval(() => {}, 60_000);',
  ].join('\n');
  const parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: options.group ?? false,
  });
  const exited = once(parent, 'exit');
  const [dataDirectory] = (await once(createInterface({ input: parent.stdout }), 'line')) as [string];
  return { parent, exited, dataDirectory };
}

test('it leaves no server running when the process that started it is killed with SIGKILL', async () => {
  const { parent, exited, dataDirectory } = await caller();
  assert.notDeepEqual(serverProcesses(dataDirectory), [], 'the server runs');

  parent.kill('SIGKILL');
  const [, signal] = await exited;
  assert.equal(signal, 'SIGKILL');
  await assertGone(dataDirectory);
});

test('a caller that ends without stop() is not held up, and leaves nothing', async () => {
  const started = Date.now();
  const { parent, exited, dataDirectory } = await caller({ end: true });
  const [code] = await Promise.race([exited, sleep(5_000).then(() => ['still running'])]);
  // A caller held up is ended here, so that this process can end.
  if (code === 'still running') parent.kill('SIGKILL');
  assert.equal(code, 0, 'the caller ended by itself');
  assert.ok(Date.now() - started < 5_000);
  await assertGone(dataDirectory);
});

// SIGINT is what a Ctrl-C sends to the foreground group; SIGKILL to a group is
// how a runner may end a job.
for (const signal of ['SIGINT', 'SIGKILL'] as const) {
  test(`a ${signal} to the caller's process group leaves nothing`, async () => {
    const { parent, exited, dataDirectory } = await caller({ group: true });
    process.kill(-(parent.pid ?? 0), signal);
    await exited;
    await assertGone(dataDirectory);
  });
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a ${signal} to the supervisor stops the server and removes its directory`, async () => {
    const server = await startPostgres({ major: askedMajor() });
    const dataDirectory = await query(server.url, 'show data_directory');
    const [supervisor] = supervisors();
    assert.ok(supervisor, 'the supervisor is a child of this process, named by --supervise');
    process.kill(supervisor.pid, signal);
    await assertGone(dataDirectory);
    await server.stop().catch(() => {});
  });
}

test('a signal to the supervisor during the start fails the start and leaves nothing', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'test-postgres-signal-'));
  const original = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  const running = () =>
    processes()
      .filter(({ command }) => command.includes(`-D ${scratch}`))
      .map(({ pid }) => pid);
  try {
    const started = startPostgres({ major: askedMajor() }).then(async (server) => {
      await server.stop();
      return server.url;
    });
    // The supervisor has begun the cluster: its directory exists, initdb runs.
    const deadline = Date.now() + 15_000;
    while ((await readdir(scratch)).length === 0 && Date.now() < deadline) await sleep(10);
    const [supervisor] = supervisors();
    assert.ok(supervisor, 'the supervisor runs');
    process.kill(supervisor.pid, 'SIGTERM');
    await assert.rejects(started, /signal/);
    while (
      (running().length > 0 || (await readdir(scratch)).length > 0 || supervisors().length > 0) &&
      Date.now() < deadline
    ) {
      await sleep(100);
    }
    // A supervisor that stays is ended here, so that this process can end.
    const lingering = supervisors();
    for (const { pid } of lingering) process.kill(pid, 'SIGKILL');
    assert.deepEqual(running(), [], 'no server process is left');
    assert.deepEqual(await readdir(scratch), [], 'no directory is left');
    assert.deepEqual(lingering, [], 'the supervisor exited');
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    for (const pid of running()) process.kill(pid, 'SIGQUIT');
    for (let i = 0; i < 100 && running().length > 0; i++) await sleep(100);
    await rm(scratch, { recursive: true, force: true });
  }
});
