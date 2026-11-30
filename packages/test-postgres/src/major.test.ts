import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { askedMajor } from './fixtures/psql.ts';
import { startPostgres } from './index.ts';

test('it fails when the server on the PATH is of another major than the one asked for', async () => {
  const installed = askedMajor();
  const asked = installed + 1;
  // A temporary directory of this test's own, to see that nothing was initialised in it.
  const scratch = await mkdtemp(path.join(tmpdir(), 'test-postgres-major-'));
  const original = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  try {
    // A server that starts anyway is stopped, and the test fails on the missing rejection.
    const started = startPostgres({ major: asked }).then(async (server) => {
      await server.stop();
      return server;
    });
    await assert.rejects(started, (error: Error) => {
      assert.match(error.message, new RegExp(`PostgreSQL ${installed}\\.\\d+`), 'names the version found');
      assert.match(error.message, new RegExp(`\\b${asked}\\b`), 'names the major asked for');
      assert.match(error.message, /mise\.toml/);
      return true;
    });
    assert.deepEqual(await readdir(scratch), [], 'nothing was initialised');
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    await rm(scratch, { recursive: true, force: true });
  }
});
