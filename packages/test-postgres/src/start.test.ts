import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { askedMajor, query, startThatFails, supervisors } from './fixtures/support.ts';
import { startPostgres } from './index.ts';

test('starts a server on a loopback port that answers, and stop() takes it down with its directory', async () => {
  const major = askedMajor();
  const server = await startPostgres({ major });
  let dataDirectory = '';
  try {
    assert.equal(new URL(server.url).hostname, '127.0.0.1');
    assert.equal(await query(server.url, 'select 1 + 1'), '2');
    assert.equal(await query(server.url, "select current_setting('server_version_num')::int / 10000"), String(major));
    dataDirectory = await query(server.url, 'show data_directory');
    assert.ok(existsSync(dataDirectory));
  } finally {
    await server.stop();
  }
  assert.equal(existsSync(path.dirname(dataDirectory)), false, 'the temporary directory is removed');
  await assert.rejects(query(server.url, 'select 1'), 'the server is down');
});

test('the cluster is UTF-8 with the builtin C.UTF-8 locale, the same on every machine', async () => {
  const server = await startPostgres({ major: askedMajor() });
  try {
    assert.equal(await query(server.url, 'show server_encoding'), 'UTF8');
    assert.equal(
      await query(server.url, 'select datlocale from pg_database where datname = current_database()'),
      'C.UTF-8',
    );
    assert.equal(await query(server.url, "select upper('äb')"), 'ÄB');
  } finally {
    await server.stop();
  }
});

test('settings are passed to the server', async () => {
  const server = await startPostgres({ major: askedMajor(), settings: { max_connections: 250, cluster_name: "it's" } });
  try {
    assert.equal(await query(server.url, 'show max_connections'), '250');
    assert.equal(await query(server.url, 'show cluster_name'), "it's");
  } finally {
    await server.stop();
  }
});

test('a start that fails says what PostgreSQL said, and leaves no directory', async () => {
  const { error, left } = await startThatFails(() =>
    startPostgres({ major: askedMajor(), settings: { max_connections: 'many' } }),
  );
  assert.match(error?.message ?? 'it started', /invalid value for parameter "max_connections"/);
  assert.deepEqual(left, []);
  // Its supervisor exits too, rather than wait for this process to end. One
  // that stays is ended here, so that this process can end.
  const deadline = Date.now() + 5_000;
  while (supervisors().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  const lingering = supervisors();
  for (const { pid } of lingering) process.kill(pid, 'SIGKILL');
  assert.deepEqual(lingering, [], 'the supervisor exited');
});

test('settings the package sets itself, odd names, and values that are not a string or a number are refused', async () => {
  const refused: Record<string, unknown>[] = [
    { port: 5432 },
    { listen_addresses: '*' },
    { unix_socket_directories: '/tmp' },
    { cluster_name: undefined },
    { cluster_name: true },
    { cluster_name: ['a'] },
    { 'cluster name': 'a' },
    { cluster_name: 'a\nport = 1' },
  ];
  for (const settings of refused) {
    const { error, left } = await startThatFails(() =>
      startPostgres({ major: askedMajor(), settings: settings as Record<string, string> }),
    );
    assert.match(error?.message ?? `it started with ${JSON.stringify(settings)}`, /setting/);
    assert.deepEqual(left, []);
  }
});

test('the server listens on 127.0.0.1 only, its socket in its own directory', async () => {
  const server = await startPostgres({ major: askedMajor() });
  try {
    assert.equal(await query(server.url, 'show listen_addresses'), '127.0.0.1');
    const dataDirectory = await query(server.url, 'show data_directory');
    assert.equal(await query(server.url, 'show unix_socket_directories'), path.dirname(dataDirectory));
  } finally {
    await server.stop();
  }
});
