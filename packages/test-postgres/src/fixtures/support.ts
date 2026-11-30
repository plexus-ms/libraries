// What the tests share: the major they ask for, a way to ask a server
// something with the psql on the PATH, so that the tests need no driver, a
// way to watch a start that must fail, and the process list.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/** The major of the repo's PostgreSQL pin, which mise puts in PLX_POSTGRES_MAJOR. */
export function askedMajor(): number {
  const major = Number(process.env.PLX_POSTGRES_MAJOR);
  if (!Number.isInteger(major)) throw new Error('PLX_POSTGRES_MAJOR names no major: run the tests through mise');
  return major;
}

/** Runs `sql` against the database `url` names and returns psql's unaligned, tuples-only output. */
export async function query(url: string, sql: string): Promise<string> {
  const { stdout } = await promisify(execFile)('psql', ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', url, '-c', sql]);
  return stdout.trim();
}

/**
 * Runs a start that must fail, with TMPDIR set to a directory of its own, and
 * returns its error and what it left in that directory. A server that starts
 * anyway is stopped, and the error is then undefined.
 */
export async function startThatFails(
  start: () => Promise<{ stop(): Promise<void> }>,
): Promise<{ error: Error | undefined; left: string[] }> {
  const scratch = await mkdtemp(path.join(tmpdir(), 'test-postgres-scratch-'));
  const original = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  try {
    let error: Error | undefined;
    try {
      await (await start()).stop();
    } catch (caught) {
      error = caught as Error;
    }
    return { error, left: await readdir(scratch) };
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The machine's processes, from ps. */
export function processes(): { pid: number; ppid: number; command: string }[] {
  return execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match) => match !== null)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command: command ?? '' }));
}

/** The supervisors this process started, which --supervise names in the process list. */
export function supervisors(): { pid: number; ppid: number; command: string }[] {
  return processes().filter(({ ppid, command }) => ppid === process.pid && command.includes('--supervise'));
}
