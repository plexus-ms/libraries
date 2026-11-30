// What the tests share: the major they ask for and a way to ask a server
// something, with the psql on the PATH, so that the tests need no driver.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** The major of the repo's PostgreSQL pin, which mise puts in POSTGRES_MAJOR. */
export function askedMajor(): number {
  const major = Number(process.env.POSTGRES_MAJOR);
  if (!Number.isInteger(major)) throw new Error('POSTGRES_MAJOR names no major: run the tests through mise');
  return major;
}

/** Runs `sql` against the database `url` names and returns psql's unaligned, tuples-only output. */
export async function query(url: string, sql: string): Promise<string> {
  const { stdout } = await promisify(execFile)('psql', ['-X', '-At', '-v', 'ON_ERROR_STOP=1', '-d', url, '-c', sql]);
  return stdout.trim();
}
