import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { askedMajor } from './fixtures/psql.ts';

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/as-root.ts', import.meta.url));
const packageDirectory = fileURLToPath(new URL('..', import.meta.url));

// Where the tests run as root, the fixture runs here. Elsewhere it runs as
// root in a container, from an image of the official postgres image of the
// major asked for with this Node beside it, and this package mounted: the
// root case is exercised on every machine, and never passes by not running.
async function asRoot(major: number): Promise<string> {
  if (process.getuid?.() === 0) {
    return (await run(process.execPath, [fixture], { env: { ...process.env, POSTGRES_MAJOR: String(major) } })).stdout;
  }
  const image = `test-postgres-root:${major}-node${process.versions.node}`;
  const dockerfile = [
    `FROM node:${process.versions.node}-trixie-slim AS node`,
    `FROM postgres:${major}-trixie`,
    'COPY --from=node /usr/local/bin/node /usr/local/bin/node',
  ].join('\n');
  const build = execFile('docker', ['build', '--quiet', '--tag', image, '-']);
  build.stdin?.end(dockerfile);
  await new Promise<void>((resolve, reject) => {
    build.once('error', reject);
    build.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`docker build exited with ${code}`))));
  });
  const { stdout } = await run('docker', [
    'run',
    '--rm',
    '--name',
    `test-postgres-root-${randomBytes(4).toString('hex')}`,
    '--volume',
    `${packageDirectory}:/pkg:ro`,
    '--env',
    `POSTGRES_MAJOR=${major}`,
    '--entrypoint',
    'node',
    image,
    '/pkg/src/fixtures/as-root.ts',
  ]);
  return stdout;
}

test('as root it runs the server as nobody, and fails clearly when nobody cannot run the install', async () => {
  const seen = JSON.parse((await asRoot(askedMajor())).trim().split('\n').at(-1) ?? '{}');
  assert.equal(seen.uid, 0, 'the fixture ran as root');
  assert.equal(seen.serverUser, 'nobody');
  assert.notEqual(seen.directoryOwner, 0);
  assert.equal(seen.query, '1');
  assert.equal(seen.removed, true, 'stop() removed the directory');
  assert.match(seen.unreachable, /nobody/);
  assert.match(seen.unreachable, /cannot run/);
});
