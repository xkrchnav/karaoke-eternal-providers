#!/usr/bin/env node
/**
 * Prints an argon2id hash for `TRACKER_ADMIN_PASSWORD_HASH`.
 *
 * Usage:
 *   npm run tracker:hash-password -- --password 'your password'
 *
 * The password is passed as an argument because the tracker is normally run
 * through Docker Compose, where an interactive prompt is awkward. Avoid putting
 * real passwords in shared shell history; `TRACKER_PASSWORD` is also accepted.
 */

import { hashPassword, MIN_PASSWORD_LENGTH } from '../auth/password.js';
import { HASH_PASSWORD_USAGE, readPassword } from './passwordArgs.js';

async function main(): Promise<void> {
  const password = readPassword(process.argv.slice(2));
  if (password === null || password === '') {
    process.stderr.write(`${HASH_PASSWORD_USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    process.stderr.write(`Password must be at least ${MIN_PASSWORD_LENGTH} characters long.\n`);
    process.exitCode = 2;
    return;
  }

  const hash = await hashPassword(password);
  process.stdout.write(`${hash}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`Fatal: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
