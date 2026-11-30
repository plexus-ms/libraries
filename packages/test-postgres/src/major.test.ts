import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askedMajor, startThatFails } from './fixtures/support.ts';
import { startPostgres } from './index.ts';

test('it fails when the server on the PATH is of another major than the one asked for', async () => {
  const installed = askedMajor();
  const asked = installed + 1;
  const { error, left } = await startThatFails(() => startPostgres({ major: asked }));
  assert.ok(error, 'the start fails');
  assert.match(error.message, new RegExp(`PostgreSQL ${installed}\\.\\d+`), 'names the version found');
  assert.match(error.message, new RegExp(`\\b${asked}\\b`), 'names the major asked for');
  assert.match(error.message, /mise\.toml/);
  assert.deepEqual(left, [], 'nothing was initialised');
});
