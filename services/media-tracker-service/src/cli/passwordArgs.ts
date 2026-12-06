/**
 * Argument parsing for the `tracker:hash-password` CLI.
 *
 * Kept separate from the executable so it can be unit-tested. npm treats
 * `--password` as one of its own configuration flags and strips it before
 * running a script (`npm run tracker:hash-password --password secret` reaches
 * the script as just `secret`), so a bare positional value is accepted as a
 * fallback in addition to the documented `-- --password secret` form.
 */

export const HASH_PASSWORD_USAGE = [
  "Usage: npm run tracker:hash-password -- --password 'your password'",
  "   or: TRACKER_PASSWORD='your password' npm run tracker:hash-password",
  "(the `--` before --password is required by npm; minimum 8 characters)",
].join('\n');

type Env = Record<string, string | undefined>;

/** Returns the password from argv/env, or `null` when none was supplied. */
export function readPassword(argv: readonly string[], env: Env = process.env): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;

    if (argument === '--password' || argument === '-p') {
      const value = argv[index + 1];
      if (value !== undefined && value !== '') return value;
      continue;
    }
    if (argument.startsWith('--password=')) {
      const value = argument.substring('--password='.length);
      if (value !== '') return value;
    }
  }

  const fromEnv = env['TRACKER_PASSWORD'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;

  // Fallback for `npm run tracker:hash-password --password value`: npm consumes
  // the flag and leaves the value as the script's first positional argument.
  for (const argument of argv) {
    if (argument === undefined) continue;
    if (!argument.startsWith('-')) return argument;
  }

  // npm may also put the flag value in npm_config_password, but for a boolean
  // config flag it sets the literal string "true"; never treat that as a password.
  const fromNpmConfig = env['npm_config_password'];
  if (fromNpmConfig !== undefined && fromNpmConfig !== '' && fromNpmConfig !== 'true' && fromNpmConfig !== 'false') {
    return fromNpmConfig;
  }

  return null;
}
