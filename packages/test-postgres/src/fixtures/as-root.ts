// The root case, which no test covers: a script run by hand as root. It
// starts a server, uses it and stops it, then tries an install that the
// unprivileged user cannot reach, and prints what it saw as one JSON line:
// the server's user is nobody, the directory is removed, and the second start
// fails naming nobody.
// In a container, from this package's directory: docker run --rm --cpus 2 --memory 2g --pids-limit 300 -v "$PWD":/pkg:ro -e PLX_POSTGRES_MAJOR=18 --entrypoint node <an image with Node and PostgreSQL 18 on its PATH> /pkg/src/fixtures/as-root.ts
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDatabase, startPostgres } from '../index.ts';
import { askedMajor, query } from './support.ts';

const major = askedMajor();
const seen: Record<string, unknown> = { uid: process.getuid?.() };

const server = await startPostgres({ major });
let dataDirectory = '';
try {
  dataDirectory = await query(server.url, 'show data_directory');
  const postmaster = readFileSync(path.join(dataDirectory, 'postmaster.pid'), 'utf8').split('\n')[0] ?? '';
  seen.serverUser = execFileSync('ps', ['-o', 'user=', '-p', postmaster], { encoding: 'utf8' }).trim();
  seen.directoryOwner = statSync(dataDirectory).uid;
  seen.query = await query(await createDatabase(server.url), 'select 1');
} finally {
  await server.stop();
}
seen.removed = !existsSync(path.dirname(dataDirectory));

// The same install behind a directory that only root may enter, as an
// install under /root is.
const hidden = await mkdtemp(path.join(tmpdir(), 'test-postgres-hidden-'));
for (const tool of ['initdb', 'pg_ctl', 'postgres', 'psql']) {
  const target = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
  await symlink(target, path.join(hidden, tool));
}
process.env.PATH = `${hidden}${path.delimiter}${process.env.PATH}`;
try {
  const unexpected = await startPostgres({ major });
  await unexpected.stop();
  seen.unreachable = 'started';
} catch (error) {
  seen.unreachable = error instanceof Error ? error.message : String(error);
} finally {
  await rm(hidden, { recursive: true, force: true });
}

console.log(JSON.stringify(seen));
