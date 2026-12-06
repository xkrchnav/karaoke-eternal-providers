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

function readPassword(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--password' || argument === '-p') {
      return argv[index + 1] ?? null;
    }
    if (argument.startsWith('--password=')) {
      return argument.substring('--password='.length);
    }
  }
  return process.env['TRACKER_PASSWORD'] ?? null;
}

async function main(): Promise<void> {
  const password = readPassword(process.argv.slice(2));
  if (password === null || password === '') {
    process.stderr.write(
      'Usage: npm run tracker:hash-password -- --password \'your password\'\n' +
        `(minimum ${MIN_PASSWORD_LENGTH} characters; TRACKER_PASSWORD is also accepted)\n`,
    );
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
