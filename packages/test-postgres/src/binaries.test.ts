import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { askedMajor, startThatFails } from './fixtures/support.ts';
import { startPostgres } from './index.ts';

const originalPath = process.env.PATH;
const made: string[] = [];
afterEach(async () => {
  process.env.PATH = originalPath;
  delete process.env.DATABASE_URL;
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

// A directory on its own as the PATH, holding stand-ins for the tools named:
// postgres answers --version with `version`, initdb leaves a file initdb-ran
// beside them, and the others do nothing.
async function pathWith(tools: string[], version = `${askedMajor()}.6`) {
  const dir = await mkdtemp(path.join(tmpdir(), 'test-postgres-path-'));
  made.push(dir);
  const scripts: Record<string, string> = {
    postgres: `echo "postgres (PostgreSQL) ${version}"`,
    initdb: `touch "${dir}/initdb-ran"`,
  };
  for (const tool of tools) {
    await writeFile(path.join(dir, tool), `#!/bin/sh\n${scripts[tool] ?? 'exit 0'}\n`, { mode: 0o755 });
  }
  process.env.PATH = dir;
  return dir;
}

const SERVER = ['initdb', 'pg_ctl', 'postgres', 'psql'];

const namesThePin = (major: number) => (error: Error) => {
  assert.match(error.message, new RegExp(`"conda:postgresql" = "${major}\\.`));
  assert.match(error.message, /mise\.toml/);
  return true;
};

test('without PostgreSQL on the PATH it fails naming the mise pin to add', async () => {
  const major = askedMajor();
  await pathWith([]);
  await assert.rejects(startPostgres({ major }), (error: Error) => {
    assert.match(error.message, /initdb/);
    return namesThePin(major)(error);
  });
});

test('with a client-only install on the PATH it says so and names the mise pin', async () => {
  const major = askedMajor();
  const dir = await pathWith(['psql', 'pg_dump']);
  await assert.rejects(startPostgres({ major }), (error: Error) => {
    assert.match(error.message, /client/);
    assert.ok(error.message.includes(dir), 'names where the client is');
    return namesThePin(major)(error);
  });
});

test('with initdb but no server beside it it names what is missing and the mise pin', async () => {
  const major = askedMajor();
  await pathWith(['initdb', 'psql']);
  await assert.rejects(startPostgres({ major }), (error: Error) => {
    assert.match(error.message, /pg_ctl/);
    assert.match(error.message, /\bpostgres\b/);
    return namesThePin(major)(error);
  });
});

test('it never falls back to a database from the environment', async () => {
  const major = askedMajor();
  const running = await startPostgres({ major });
  try {
    process.env.DATABASE_URL = running.url;
    await pathWith([]);
    await assert.rejects(startPostgres({ major }), namesThePin(major));
  } finally {
    process.env.PATH = originalPath;
    await running.stop();
  }
});

test('a server older than 17 fails before initdb, naming the version found', async () => {
  const dir = await pathWith(SERVER, '16.9');
  const { error } = await startThatFails(() => startPostgres({ major: 16 }));
  assert.match(error?.message ?? 'it started', /PostgreSQL 17 or later/);
  assert.match(error?.message ?? '', /16\.9/);
  assert.equal(existsSync(path.join(dir, 'initdb-ran')), false, 'initdb did not run');
});

test('an install without psql beside initdb fails naming psql and the mise pin', async () => {
  const major = askedMajor();
  await pathWith(['initdb', 'pg_ctl', 'postgres']);
  await assert.rejects(startPostgres({ major }), (error: Error) => {
    assert.match(error.message, /psql/);
    return namesThePin(major)(error);
  });
});

test('a server of a lower and one of a higher major than asked for both fail', async () => {
  for (const version of ['17.4', '19.1']) {
    await pathWith(SERVER, version);
    const { error } = await startThatFails(() => startPostgres({ major: 18 }));
    assert.match(
      error?.message ?? `it started with ${version}`,
      new RegExp(`PostgreSQL ${version.replace('.', '\\.')}`),
    );
    assert.match(error?.message ?? '', /"conda:postgresql" = "18\./);
  }
});
