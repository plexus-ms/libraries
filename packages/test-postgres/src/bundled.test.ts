import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { askedMajor, startThatFails } from './fixtures/support.ts';
import { startPostgres } from './index.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const processesNaming = (text: string) =>
  execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(text))
    .map((line) => Number.parseInt(line, 10));

// A bundler puts the package's code and the caller's into one file, as here
// by hand: the package's source with a caller after it, in a directory whose
// package.json names `owner`. Every process that runs the file logs itself,
// and a process three levels down exits at once, so that a regression stays
// small. With `caught`, the caller catches the refusal and lives on for two
// seconds, during which nothing may be created.
async function assertBundleRefused(owner: string, caught = false) {
  const app = await mkdtemp(path.join(tmpdir(), 'test-postgres-bundle-'));
  const clusters = path.join(app, 'tmp');
  const log = path.join(app, 'processes.log');
  const file = path.join(app, 'app.ts');
  try {
    await mkdir(clusters);
    await writeFile(path.join(app, 'package.json'), `{ "name": "${owner}", "type": "module" }\n`);
    const caller = [
      "import { appendFileSync } from 'node:fs';",
      'const depth = Number(process.env.TEST_BUNDLE_DEPTH ?? 0);',
      `appendFileSync(${JSON.stringify(log)}, \`\${depth}\\n\`);`,
      'process.env.TEST_BUNDLE_DEPTH = String(depth + 1);',
      'if (depth >= 2) process.exit(0);',
      caught ? 'try {' : '',
      `const server = await startPostgres({ major: ${askedMajor()} });`,
      'await server.stop();',
      caught
        ? '} catch (error) { console.error(String(error)); await new Promise((r) => setTimeout(r, 2_000)); process.exit(1); }'
        : '',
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
    let created = false;
    let ended = false;
    const exited = once(run, 'exit').finally(() => {
      ended = true;
    });
    const watched = (async () => {
      while (!ended) {
        created ||= (await readdir(clusters)).length > 0;
        await sleep(50);
      }
    })();
    const [code] = (await Promise.race([exited, sleep(20_000).then(() => ['timeout'])])) as [number | string];
    ended = true;
    await watched;
    await sleep(1_000);

    const depths = (await readFile(log, 'utf8')).trim().split('\n').map(Number);
    assert.ok(depths.filter((depth) => depth > 0).length <= 1, `at most one supervisor ever existed: ${depths}`);
    assert.notEqual(code, 0);
    assert.match(stderr, /bundled/);
    assert.match(stderr, /external/);
    assert.deepEqual(processesNaming(clusters), [], 'no server runs');
    assert.deepEqual(await readdir(clusters), [], 'no cluster directory is left');
    assert.equal(created, false, 'no cluster directory was ever made');
  } finally {
    // What a regression left: its processes, then its servers, then the files.
    for (const pid of processesNaming(file)) process.kill(pid, 'SIGKILL');
    for (const pid of processesNaming(clusters)) process.kill(pid, 'SIGQUIT');
    for (let i = 0; i < 50 && processesNaming(clusters).length > 0; i++) await sleep(100);
    await rm(app, { recursive: true, force: true });
  }
}

test('bundled into the file of its caller it refuses to start, and starts nothing', { timeout: 60_000 }, () =>
  assertBundleRefused('app'),
);

// The own-file check passes there, so the supervisor starts and has to find
// out for itself.
test('bundled into a file inside the package directory it refuses too, and leaves nothing', { timeout: 60_000 }, () =>
  assertBundleRefused('@plexus-ms/test-postgres'),
);

test('a caller in such a bundle that catches the refusal and lives on starts nothing either', { timeout: 60_000 }, () =>
  assertBundleRefused('@plexus-ms/test-postgres', true),
);

test('a process the package marked as a supervisor refuses to start another server', async () => {
  process.env.PLEXUS_TEST_POSTGRES_SUPERVISOR = '{}';
  try {
    const { error, left } = await startThatFails(() => startPostgres({ major: askedMajor() }));
    assert.match(error?.message ?? 'it started', /bundled/);
    assert.deepEqual(left, [], 'nothing was started');
  } finally {
    delete process.env.PLEXUS_TEST_POSTGRES_SUPERVISOR;
  }
});
