/**
 * argon2id password hashing for the single admin account.
 *
 * The hash is stored as an argon2 PHC string (`$argon2id$v=19$m=...`) in
 * `TRACKER_ADMIN_PASSWORD_HASH`; parameters are read from the hash on verify, so
 * rotating the cost later does not lock the admin out.
 *
 * Generate one with:
 *   npm run tracker:hash-password -- --password 'your password'
 */

import { hash, verify } from '@node-rs/argon2';

/**
 * Parameters used for new hashes (brief §2: argon2id, m=64 MiB, t=3, p=4).
 * `algorithm` is omitted because the library's default is Argon2id (v19); the
 * const enum cannot be imported as a value under `verbatimModuleSyntax`.
 */
export const ARGON2_OPTIONS = {
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 4,
} as const;

/** Minimum password length accepted by the CLI and the login endpoint. */
export const MIN_PASSWORD_LENGTH = 8;

/** Hashes a password into an argon2id PHC string. */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }
  return hash(password, ARGON2_OPTIONS);
}

/**
 * Verifies a password against a stored hash. Malformed hashes verify as `false`
 * instead of throwing: the login endpoint must answer 401, not 500.
 */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  if (password === '') return false;
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}
