// @plexus-ms/test-postgres: a throwaway PostgreSQL server for tests, started
// from the binary on the PATH and removed afterwards.
//
// startPostgres() initialises a cluster in a new temporary directory with
// initdb, owned by the postgres role with trust authentication, UTF-8 with
// the builtin C.UTF-8 locale so that text sorts and cases alike on every
// machine, and without fsync, since the data lives for one run. The caller's
// settings, such as max_connections for many test workers, go into its
// postgresql.conf; the port, the address and the socket directory are the
// package's, and a caller's setting of them is refused. It starts the server
// with pg_ctl on a free port on 127.0.0.1, its socket in that directory, and
// returns the URL of the `postgres` database. stop() shuts the server down at
// once and removes the directory. A start that fails removes the directory
// too, and its error carries the end of the server's log, where PostgreSQL
// says why.
//
// The cluster belongs to a supervisor, this file run as a detached Node
// process, and not to the caller: the supervisor starts the cluster, reports
// its URL on its stdout, and waits for the end of its stdin, whose other end
// the caller holds. stop() closes that end; so does the kernel when the
// caller exits or is killed, SIGKILL included, which no exit handler sees.
// Either way the supervisor shuts the server down and removes the directory,
// and so it does on a SIGTERM, SIGINT or SIGHUP of its own; one that comes
// during the start fails the start once the cluster is up and gone again. A
// SIGKILL of the supervisor itself cannot be handled and leaves the server
// running. It runs in a session of its own, so that a SIGKILL to the caller's
// process group, as a runner may send to end a job, does not reach it. The
// caller may exit without calling stop(): nothing of the server keeps its
// event loop alive.
//
// So the package must stay a file of its own, external to any bundle: a
// bundle that holds the caller's code too would run the caller again as the
// supervisor. It refuses to start when its file is not the package's own (the
// nearest package.json names another package). The supervisor is marked by
// the environment variable PLEXUS_TEST_POSTGRES_SUPERVISOR, which the package
// sets on it, and not by its command line, which a bundle may change; a
// process so marked refuses to start another server. A bundle placed inside
// the package's own directory gets past the own-file check; its supervisor
// lets the bundled caller run first, and when that caller is refused it
// reports the refusal and starts nothing.
//
// createDatabase() makes a database of its own for each caller, so that test
// files running in parallel share no state: an empty one, or a copy of a
// template, such as a database the run migrated once, which PostgreSQL makes
// in milliseconds. Copies made at once from one template do not wait
// on each other; a session connected to the template makes PostgreSQL wait
// for it to leave, about five seconds, and then refuse the copy with SQLSTATE
// 55006, which the call passes on.
// dropDatabase() drops one, closing the sessions still connected to it. Both
// speak to the server with the psql beside the first initdb on the PATH when
// they are called, without the environment's PG variables, and need no
// driver.
//
// The binaries are the first initdb on the PATH and the pg_ctl, postgres and
// psql beside it: in a Plexus repo, the conda:postgresql pin of its
// mise.toml. The package installs nothing. When the PATH holds no initdb, or
// only a client, or an initdb without the rest, it fails with a message that
// names the pin to add. It never falls back to a container, to a database
// named by the environment (DATABASE_URL, the PG variables), or to an
// emulation: a pass must be the same evidence on every machine.
//
// The caller names the major it expects, and a server of another major on
// the PATH fails the start before anything is initialised, so that a test
// never passes against a version nobody pinned. It needs PostgreSQL 17 or
// later, the first with the builtin locale, and refuses an older server
// before initdb runs.
//
// PostgreSQL refuses to run as root. Where this process is root, as in a
// container or a cloud session, the cluster's directory belongs to nobody and
// initdb, pg_ctl and the server run as nobody. That needs the install to be
// readable by nobody, which one under /root (mode 0700) is not; the start
// then fails with a message that says so, as it does when there is no user
// nobody. It never runs the server as root and never changes the
// permissions of the install. No test covers this path; it is tried by hand
// with src/fixtures/as-root.ts.

import { type SpawnOptions, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, readFileSync, writeSync } from 'node:fs';
import { appendFile, chown, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface StartOptions {
  /** The major version the server must have, as in 18. */
  major: number;
  /** Server parameters for postgresql.conf, as in `{ max_connections: 400 }`. */
  settings?: Record<string, string | number>;
}

export interface Postgres {
  /** The URL of the server's `postgres` database, as the `postgres` role. */
  url: string;
  /** Shuts the server down and removes its directory. */
  stop(): Promise<void>;
}

export async function startPostgres(options: StartOptions): Promise<Postgres> {
  if (process.env[SUPERVISOR] !== undefined) {
    // A supervisor whose file holds a caller too, a bundle the own-file check
    // let through: its own caller hears why before this process dies of it.
    if (supervising && !refused) writeSync(1, `${JSON.stringify({ error: BUNDLED })}\n`);
    refused = true;
    throw new Error(BUNDLED);
  }
  const file = ownFile();
  const settings = checkSettings(options.settings ?? {});
  const bin = findInstall(options.major);
  const owner = process.getuid?.() === 0 ? await unprivilegedUser() : undefined;
  const postgres = path.join(bin, 'postgres');
  const version = (
    await run(postgres, ['--version'], owner).catch((error: Error) => {
      if (!owner) throw error;
      throw new Error(
        `The process runs as root, so the server runs as nobody (uid ${owner.uid}), and nobody cannot run ${postgres}: ${error.message}. Make the install and every directory above it readable and searchable by all users, or install it where they are, as with a MISE_DATA_DIR outside /root.`,
      );
    })
  ).match(/\(PostgreSQL\) (\S+)/)?.[1];
  const found = Number.parseInt(version ?? '', 10);
  if (found < 17 || options.major < 17) {
    throw new Error(
      `@plexus-ms/test-postgres needs PostgreSQL 17 or later, for the builtin locale; the server on the PATH is PostgreSQL ${version} (${bin}). ${pin(Math.max(options.major, 17))}`,
    );
  }
  if (found !== options.major) {
    throw new Error(
      `The server on the PATH is PostgreSQL ${version} (${bin}), but ${options.major} was asked for. ${pin(options.major)}`,
    );
  }
  const supervisor = spawn(process.execPath, [file, '--supervise'], {
    env: { ...process.env, [SUPERVISOR]: JSON.stringify({ bin, owner, settings }) },
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const reports = createInterface({ input: supervisor.stdout })[Symbol.asyncIterator]();
  const exited = once(supervisor, 'exit');
  const next = async (): Promise<Report> => {
    const line = await reports.next();
    if (line.done) {
      const [code, signal] = await exited;
      return { error: `The supervisor of the server exited with ${signal ?? code} before it reported` };
    }
    return JSON.parse(line.value) as Report;
  };
  const ready = await next();
  if (!('url' in ready)) throw new Error('error' in ready ? ready.error : 'The supervisor reported no URL');
  // The supervisor lives on its own now: this process may exit without
  // waiting for it, and the end of its stdin, however it comes, stops it.
  const pipes = [supervisor.stdin, supervisor.stdout] as Socket[];
  supervisor.unref();
  for (const pipe of pipes) pipe.unref();
  let stopped: Promise<void> | undefined;
  return {
    url: ready.url,
    stop() {
      stopped ??= (async () => {
        supervisor.ref();
        for (const pipe of pipes) pipe.ref();
        supervisor.stdin.end();
        const [report] = await Promise.all([next(), exited]);
        if ('error' in report) throw new Error(report.error);
      })();
      return stopped;
    },
  };
}

// What the supervisor writes to its stdout, one JSON line each: the server's
// URL once it runs, and whether it stopped.
type Report = { url: string } | { stopped: true } | { error: string };

// The variable that marks the supervisor and carries what it needs: the
// install's directory, the owner and the settings. `--supervise` on its
// command line only names it in a process list.
const SUPERVISOR = 'PLEXUS_TEST_POSTGRES_SUPERVISOR';

const BUNDLED =
  '@plexus-ms/test-postgres cannot run bundled into another file, since it runs its own file as the supervisor of the server: keep it external to the bundle (for esbuild, --external:@plexus-ms/test-postgres).';

// This file, when it is the package's own: the file whose nearest
// package.json is this package's. A bundle that holds the caller's code too
// would run the caller again as the supervisor, and each such supervisor
// would start the next.
function ownFile(): string {
  const file = fileURLToPath(import.meta.url);
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    let manifest: string;
    try {
      manifest = readFileSync(path.join(dir, 'package.json'), 'utf8');
    } catch {
      continue;
    }
    if (JSON.parse(manifest).name === '@plexus-ms/test-postgres') return file;
    break;
  }
  throw new Error(BUNDLED);
}

// The supervisor: this file run on its own, marked by SUPERVISOR. It starts the cluster and reports its URL, then waits
// for the end of its stdin, and stops the cluster and removes its directory.
// Whether this process is a supervisor, and whether a startPostgres() in it
// refused to start.
let supervising = false;
let refused = false;

async function supervise({ bin, owner, settings }: { bin: string; owner?: Owner; settings: Settings }) {
  supervising = true;
  // A caller bundled into this file runs now, before anything is created.
  await new Promise((resolve) => setImmediate(resolve));
  if (refused) {
    process.exitCode = 1;
    return;
  }
  process.stdout.on('error', () => {});
  const report = (line: Report) => process.stdout.write(`${JSON.stringify(line)}\n`);
  // The end of stdin or one of these signals asks for the stop. One that
  // comes during the start is answered once the start is over, and the start
  // then fails rather than hand out the URL of a server that is going.
  let asked: string | undefined;
  const stopAsked = new Promise<void>((resolve) => {
    const ask = (reason: string) => {
      asked ??= reason;
      resolve();
    };
    process.stdin
      .on('end', () => ask('the end of its stdin'))
      .on('error', () => ask('an error on its stdin'))
      .resume();
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => ask(`signal ${signal}`));
  });
  let cluster: Cluster;
  try {
    cluster = await startCluster(bin, owner, settings);
  } catch (error) {
    report({ error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
    process.stdin.destroy();
    return;
  }
  if (asked !== undefined) {
    await cluster.stop().catch(() => {});
    report({ error: `The supervisor of the server was stopped by ${asked} during the start` });
    process.exitCode = 1;
    process.stdin.destroy();
    return;
  }
  report({ url: cluster.url });
  await stopAsked;
  try {
    await cluster.stop();
    report({ stopped: true });
  } catch (error) {
    report({ error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
}

// The user the server runs as when this process is root.
interface Owner {
  uid: number;
  gid: number;
}

// PostgreSQL refuses to run as root, so as root the server runs as nobody,
// the one unprivileged user that Linux and macOS systems have, containers
// with neither a postgres user nor sudo among them.
async function unprivilegedUser(): Promise<Owner> {
  try {
    const [uid, gid] = await Promise.all([run('id', ['-u', 'nobody']), run('id', ['-g', 'nobody'])]);
    return { uid: Number(uid), gid: Number(gid) };
  } catch (error) {
    throw new Error(
      `The process runs as root, where PostgreSQL refuses to run, and there is no user nobody to run the server as: ${error instanceof Error ? error.message : error}`,
    );
  }
}

interface Cluster {
  url: string;
  stop(): Promise<void>;
}

async function startCluster(bin: string, owner: Owner | undefined, settings: Settings): Promise<Cluster> {
  const dir = await mkdtemp(path.join(tmpdir(), 'test-postgres-'));
  if (owner) await chown(dir, owner.uid, owner.gid);
  const data = path.join(dir, 'data');
  const pgCtl = path.join(bin, 'pg_ctl');
  try {
    const port = await freePort();
    await run(
      path.join(bin, 'initdb'),
      [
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
      ],
      owner,
    );
    await appendFile(
      path.join(data, 'postgresql.conf'),
      configuration({ fsync: 'off', ...settings, port, listen_addresses: '127.0.0.1', unix_socket_directories: dir }),
    );
    const log = path.join(dir, 'server.log');
    await run(pgCtl, ['-D', data, '-l', log, '-w', 'start'], owner).catch(async (error: Error) => {
      // pg_ctl says only that the server did not start; why is in the log,
      // which goes with the directory.
      const tail = (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').slice(-20).join('\n');
      throw new Error(`${error.message}\nThe end of server.log:\n${tail}`);
    });
    return {
      url: `postgres://postgres@127.0.0.1:${port}/postgres`,
      async stop() {
        try {
          await run(pgCtl, ['-D', data, '-m', 'immediate', '-w', 'stop'], owner);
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

/**
 * Creates a database on the server of `url` and returns its URL: an empty one,
 * or a copy of the database named `template` on that server.
 */
export async function createDatabase(url: string, options: { template?: string } = {}): Promise<string> {
  const name = `test_${randomBytes(4).toString('hex')}`;
  const template = options.template === undefined ? '' : ` template ${identifier(options.template)}`;
  await sql(withDatabase(url, 'postgres'), `create database ${name}${template}`);
  return withDatabase(url, name);
}

/** Drops the database `url` names, closing the sessions connected to it. */
export async function dropDatabase(url: string): Promise<void> {
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  await sql(withDatabase(url, 'postgres'), `drop database if exists ${identifier(name)} with (force)`);
}

function withDatabase(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

// One statement through psql, which names the SQLSTATE of an error in its
// message. The environment's PG variables are left out, so that only the URL
// says where and how to connect.
function sql(url: string, statement: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PG')));
  return run(
    path.join(findInstall(), 'psql'),
    ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-d', url, '-c', statement],
    { env },
  );
}

// The directory of the first initdb on the PATH, which must hold the rest of
// the install beside it, or an error that names the pin to add.
function findInstall(major?: number): string {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const dir = dirs.find((candidate) => isExecutable(path.join(candidate, 'initdb')));
  if (!dir) {
    const client = dirs.find((candidate) => isExecutable(path.join(candidate, 'psql')));
    const found = client ? `, and the psql in ${client} is a client-only install` : '';
    throw new Error(`No PostgreSQL server on the PATH: no initdb${found}. ${pin(major)}`);
  }
  const missing = TOOLS.filter((tool) => !isExecutable(path.join(dir, tool)));
  if (missing.length > 0) {
    throw new Error(`The PostgreSQL install in ${dir} has no ${missing.join(', ')} beside initdb. ${pin(major)}`);
  }
  return dir;
}

const TOOLS = ['initdb', 'pg_ctl', 'postgres', 'psql'];

function pin(major: number | undefined): string {
  const version = `${major ?? '<major>'}.<minor>`;
  return `Pin the server in the repo's mise.toml, as "conda:postgresql" = "${version}" under [tools], and run mise install.`;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

type Settings = Record<string, string | number>;

// The settings the package writes itself, which a caller cannot change.
const OWN_SETTINGS = ['port', 'listen_addresses', 'unix_socket_directories'];

// Refuses a caller's setting that the package sets itself, a name that is no
// parameter's, and a value that is not a string or a number on one line.
function checkSettings(settings: Record<string, unknown>): Settings {
  for (const [name, value] of Object.entries(settings)) {
    if (OWN_SETTINGS.includes(name)) throw new Error(`The setting ${name} is the package's own`);
    if (!/^[a-z_][a-z0-9_.]*$/i.test(name)) throw new Error(`Not a server setting: ${name}`);
    if (!(typeof value === 'string' || typeof value === 'number') || /[\r\n]/.test(String(value))) {
      throw new Error(`The setting ${name} needs a string or a number on one line, not ${JSON.stringify(value)}`);
    }
  }
  return settings as Settings;
}

// Lines for postgresql.conf, where a later line wins over the defaults above
// it: no shell and no command line sees a value.
function configuration(settings: Settings): string {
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

// Runs a tool to its end and resolves with its stdout, or rejects with its
// stderr. pg_ctl sends the server's output to the log file, so the started
// server holds no pipe of ours.
function run(file: string, args: string[], options: SpawnOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`${path.basename(file)} exited with ${code}: ${stderr.trim()}`)),
    );
  });
}

const supervisorConfiguration = process.env[SUPERVISOR];
if (supervisorConfiguration !== undefined) void supervise(JSON.parse(supervisorConfiguration));
