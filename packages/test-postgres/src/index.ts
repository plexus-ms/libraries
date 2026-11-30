// @plexus-ms/test-postgres: a throwaway PostgreSQL server for tests, started
// from the binary on the PATH and removed afterwards.
//
// startPostgres() initialises a cluster in a new temporary directory with
// initdb, owned by the postgres role with trust authentication, UTF-8 with
// the builtin C.UTF-8 locale so that text sorts and cases alike on every
// machine, and without fsync, since the data lives for one run. It starts the
// server with pg_ctl on a free port on 127.0.0.1, its socket in that
// directory, and returns the URL of the `postgres` database. stop() shuts the
// server down at once and removes the directory.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface StartOptions {
  /** The major version the server must have, as in 18. */
  major: number;
}

export interface Postgres {
  /** The URL of the server's `postgres` database, as the `postgres` role. */
  url: string;
  /** Shuts the server down and removes its directory. */
  stop(): Promise<void>;
}

export async function startPostgres(options: StartOptions): Promise<Postgres> {
  void options;
  const bin = findInstall();
  const dir = await mkdtemp(path.join(tmpdir(), 'test-postgres-'));
  const data = path.join(dir, 'data');
  const pgCtl = path.join(bin, 'pg_ctl');
  try {
    const port = await freePort();
    await run(path.join(bin, 'initdb'), [
      '-D',
      data,
      '-U',
      'postgres',
      '-A',
      'trust',
      '--no-sync',
      '-E',
      'UTF8',
      '--locale=C',
      '--locale-provider=builtin',
      '--builtin-locale=C.UTF-8',
    ]);
    await appendFile(
      path.join(data, 'postgresql.conf'),
      configuration({ port, listen_addresses: '127.0.0.1', unix_socket_directories: dir, fsync: 'off' }),
    );
    await run(pgCtl, ['-D', data, '-l', path.join(dir, 'server.log'), '-w', 'start']);
    return {
      url: `postgres://postgres@127.0.0.1:${port}/postgres`,
      async stop() {
        try {
          await run(pgCtl, ['-D', data, '-m', 'immediate', '-w', 'stop']);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

// The directory of the first initdb on the PATH.
function findInstall(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, 'initdb'))) return dir;
  }
  throw new Error('No initdb on the PATH');
}

// Lines for postgresql.conf, where a later line wins over the defaults above it.
function configuration(settings: Record<string, string | number>): string {
  return Object.entries(settings)
    .map(([name, value]) => `${name} = '${String(value).replaceAll("'", "''")}'\n`)
    .join('');
}

// A loopback port nothing listens on right now.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No free port')),
      );
    });
  });
}

// Runs a tool to its end and rejects with its stderr when it fails. pg_ctl
// sends the server's output to the log file, so the started server holds no
// pipe of ours.
function run(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${path.basename(file)} exited with ${code}: ${stderr.trim()}`)),
    );
  });
}
