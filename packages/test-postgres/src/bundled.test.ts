import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { askedMajor } from './fixtures/psql.ts';
import { startPostgres } from './index.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const processesNaming = (text: string) =>
  execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(text))
    .map((line) => Number.parseInt(line, 10));

// A bundler puts the package's code and the caller's into one file, as here
// by hand: the package's source with a caller after it, in an app of its own.
// Every process that runs the file logs itself, and a process three levels
// down exits at once, so that a regression stays small.
test('bundled into the file of its caller it refuses to start, and starts nothing', { timeout: 60_000 }, async () => {
  const app = await mkdtemp(path.join(tmpdir(), 'test-postgres-bundle-'));
  const clusters = path.join(app, 'tmp');
  const log = path.join(app, 'processes.log');
  const file = path.join(app, 'app.ts');
  try {
    await mkdir(clusters);
    await writeFile(path.join(app, 'package.json'), '{ "name": "app", "type": "module" }\n');
    const caller = [
      "import { appendFileSync } from 'node:fs';",
      'const depth = Number(process.env.TEST_BUNDLE_DEPTH ?? 0);',
      `appendFileSync(${JSON.stringify(log)}, \`\${depth}\\n\`);`,
      'process.env.TEST_BUNDLE_DEPTH = String(depth + 1);',
      'if (depth >= 2) process.exit(0);',
      `const server = await startPostgres({ major: ${askedMajor()} });`,
      'await server.stop();',
    ].join('\n');
    await writeFile(file, `${await readFile(new URL('./index.ts', import.meta.url), 'utf8')}\n${caller}\n`);

    const run = spawn(process.execPath, [file], {
      env: { ...process.env, TMPDIR: clusters },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    run.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = once(run, 'exit');
    const [code] = (await Promise.race([exited, sleep(20_000).then(() => ['timeout'])])) as [number | string];
    await sleep(1_000);

    const depths = (await readFile(log, 'utf8')).trim().split('\n').map(Number);
    assert.ok(depths.filter((depth) => depth > 0).length <= 1, `at most one supervisor ever existed: ${depths}`);
    assert.notEqual(code, 0);
    assert.match(stderr, /bundled/);
    assert.match(stderr, /external/);
    assert.deepEqual(processesNaming(clusters), [], 'no server runs');
    assert.deepEqual(await readdir(clusters), [], 'no cluster directory is left');
  } finally {
    // What a regression left: its processes, then its servers, then the files.
    for (const pid of processesNaming(file)) process.kill(pid, 'SIGKILL');
    for (const pid of processesNaming(clusters)) process.kill(pid, 'SIGQUIT');
    for (let i = 0; i < 50 && processesNaming(clusters).length > 0; i++) await sleep(100);
    await rm(app, { recursive: true, force: true });
  }
});

test('a process the package marked as a supervisor refuses to start another server', async () => {
  const clusters = await mkdtemp(path.join(tmpdir(), 'test-postgres-marked-'));
  const original = process.env.TMPDIR;
  process.env.TMPDIR = clusters;
  process.env.PLEXUS_TEST_POSTGRES_SUPERVISOR = '{}';
  try {
    // A server that starts anyway is stopped, and the test fails on the missing rejection.
    const started = startPostgres({ major: askedMajor() }).then(async (server) => {
      await server.stop();
      return server;
    });
    await assert.rejects(started, /bundled/);
    assert.deepEqual(await readdir(clusters), [], 'nothing was started');
  } finally {
    delete process.env.PLEXUS_TEST_POSTGRES_SUPERVISOR;
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    await rm(clusters, { recursive: true, force: true });
  }
});
