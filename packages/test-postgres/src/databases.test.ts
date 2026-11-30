import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { askedMajor, query } from './fixtures/support.ts';
import { createDatabase, dropDatabase, type Postgres, startPostgres } from './index.ts';

let server: Postgres;
before(async () => {
  server = await startPostgres({ major: askedMajor() });
});
after(() => server.stop());

const nameOf = (url: string) => new URL(url).pathname.slice(1);

test('createDatabase() gives each caller an empty database of its own, in parallel', async () => {
  const [a, b] = await Promise.all([createDatabase(server.url), createDatabase(server.url)]);
  assert.notEqual(nameOf(a), nameOf(b));
  await Promise.all([
    query(a, "create table t (v text); insert into t values ('a')"),
    query(b, "create table t (v text); insert into t values ('b')"),
  ]);
  assert.equal(await query(a, 'select v from t'), 'a');
  assert.equal(await query(b, 'select v from t'), 'b');
});

test('a database made from a template starts with its contents, even while a session holds the template', async () => {
  const template = await createDatabase(server.url);
  await query(template, "create table t (v text); insert into t values ('seed')");
  // A session still connected to the template, as a migration's pool can be
  // for a moment after it ends: PostgreSQL refuses to copy the template meanwhile.
  const lingering = promisify(execFile)('psql', ['-X', '-d', template, '-c', 'select pg_sleep(1)']);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const copies = await Promise.all(
    Array.from({ length: 4 }, () => createDatabase(server.url, { template: nameOf(template) })),
  );
  await lingering;
  for (const copy of copies) assert.equal(await query(copy, 'select v from t'), 'seed');
  await query(copies[0] ?? '', "insert into t values ('only here')");
  assert.equal(await query(copies[1] ?? '', 'select count(*) from t'), '1');
});

test('dropDatabase() drops the database its URL names, even with a session connected', async () => {
  const url = await createDatabase(server.url);
  // Longer than the five seconds PostgreSQL waits for a session to leave.
  const lingering = promisify(execFile)('psql', ['-X', '-d', url, '-c', 'select pg_sleep(30)']).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 200));
  await dropDatabase(url);
  await lingering;
  assert.equal(await query(server.url, `select count(*) from pg_database where datname = '${nameOf(url)}'`), '0');
});

test('a name with a space and a double quote works as a template, and its URL drops it', async () => {
  const name = 'odd "name" here';
  await query(server.url, `create database "odd ""name"" here"`);
  const url = new URL(server.url);
  url.pathname = `/${encodeURIComponent(name)}`;
  await query(url.toString(), "create table t (v text); insert into t values ('from the odd one')");
  const copy = await createDatabase(server.url, { template: name });
  assert.equal(await query(copy, 'select v from t'), 'from the odd one');
  await dropDatabase(url.toString());
  assert.equal(await query(server.url, `select count(*) from pg_database where datname = 'odd "name" here'`), '0');
});

test('the PG variables of the environment do not change where the calls connect', async () => {
  const variables = {
    PGHOSTADDR: '127.0.0.2',
    PGPORT: '1',
    PGDATABASE: 'nowhere',
    PGUSER: 'nobody_here',
    PGSSLMODE: 'require',
    PGCONNECT_TIMEOUT: '2',
  };
  Object.assign(process.env, variables);
  let made: string;
  let other: Postgres;
  try {
    other = await startPostgres({ major: askedMajor() });
    made = await createDatabase(server.url);
    await dropDatabase(made);
  } finally {
    for (const name of Object.keys(variables)) delete process.env[name];
  }
  try {
    assert.equal(await query(other.url, 'select 1'), '1');
    assert.equal(await query(server.url, `select count(*) from pg_database where datname = '${nameOf(made)}'`), '0');
  } finally {
    await other.stop();
  }
});
