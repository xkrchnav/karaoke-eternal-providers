/**
 * Admin authentication: one username, one argon2id password hash, signed
 * HttpOnly session cookies.
 *
 * The admin UI is optional: when `TRACKER_ADMIN_PASSWORD_HASH` is unset, the
 * scanner and the provider feed keep working and `/admin/*` answers 503 with an
 * explanation.
 *
 * `UNSAFE_ANONYMOUS=true` overrides all of that: every `/admin` request is
 * treated as the synthetic `anonymous` admin, no login is required and the
 * configured credentials are ignored. It is deliberately unsafe and intended
 * only for trusted networks.
 */

import { timingSafeEqual } from 'node:crypto';

import type { AdminSession, Config } from '../types.js';
import { signSessionToken, verifySessionToken } from './jwt.js';
import { verifyPassword } from './password.js';

/** Re-issue the session cookie when the token is older than this (sliding expiry). */
export const SESSION_REFRESH_AFTER_MS = 5 * 60 * 1_000;

/** Synthetic admin username used when `UNSAFE_ANONYMOUS=true`. */
export const ANONYMOUS_ADMIN_USERNAME = 'anonymous';

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) return false;
  return timingSafeEqual(leftBuffer, rightBuffer);
}

/** Reads one cookie value from a `Cookie` header without adding a dependency. */
export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (cookieHeader === undefined || cookieHeader === '') return null;

  for (const segment of cookieHeader.split(';')) {
    const equals = segment.indexOf('=');
    if (equals < 0) continue;
    const key = segment.substring(0, equals).trim();
    if (key !== name) continue;

    const raw = segment.substring(equals + 1).trim();
    // A quoted cookie value is legal; strip the quotes.
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    try {
      return decodeURIComponent(unquoted);
    } catch {
      return unquoted;
    }
  }
  return null;
}

export interface LoginResult {
  token: string;
  session: AdminSession;
}

export class AuthService {
  readonly #config: Config;

  constructor(config: Config) {
    this.#config = config;
  }

  /** True when the admin UI is available: anonymous mode, or a hash and session secret. */
  get configured(): boolean {
    return this.anonymous || (this.#config.adminPasswordHash !== null && this.#config.sessionSecret !== null);
  }

  /** True when `UNSAFE_ANONYMOUS=true`: no login, every request is the anonymous admin. */
  get anonymous(): boolean {
    return this.#config.unsafeAnonymous;
  }

  /**
   * Synthetic session used in anonymous mode. No token is signed and no cookie
   * is set; every admin request gets this session for the audit trail.
   */
  anonymousSession(now: number = Date.now()): AdminSession {
    return {
      username: ANONYMOUS_ADMIN_USERNAME,
      issuedAt: Math.floor(now / 1000),
      expiresAt: Math.floor((now + this.#config.sessionTtlMs) / 1000),
    };
  }

  get username(): string {
    return this.#config.adminUsername;
  }

  get cookieName(): string {
    return this.#config.sessionCookieName;
  }

  get sessionTtlMs(): number {
    return this.#config.sessionTtlMs;
  }

  /**
   * Verifies a username/password pair and returns a signed session token.
   * Returns `null` for any invalid combination; never reveals which part failed.
   */
  async login(username: string, password: string): Promise<LoginResult | null> {
    if (!this.configured) return null;
    if (username.length === 0 || password.length === 0) return null;

    const passwordHash = this.#config.adminPasswordHash;
    if (passwordHash === null) return null;

    // Verify the password even when the username is wrong, so both failures take
    // the same argon2 time. (`&&` would short-circuit and leak the username.)
    const passwordValid = await verifyPassword(passwordHash, password);
    const usernameValid = constantTimeEquals(username, this.#config.adminUsername);
    if (!passwordValid || !usernameValid) return null;

    return this.issueSession(this.#config.adminUsername);
  }

  /** Issues a fresh session token for `username`. */
  issueSession(username: string, now: number = Date.now()): LoginResult {
    const secret = this.#config.sessionSecret;
    if (secret === null) throw new Error('session secret is not configured');

    const token = signSessionToken(secret, username, this.#config.sessionTtlMs, now);
    const expiresAt = now + this.#config.sessionTtlMs;
    return {
      token,
      session: {
        username,
        issuedAt: Math.floor(now / 1000),
        expiresAt: Math.floor(expiresAt / 1000),
      },
    };
  }

  /** Returns the session for a valid token, or `null` when unauthenticated. */
  verifySession(token: string | null, now: number = Date.now()): AdminSession | null {
    if (token === null || !this.configured) return null;
    const secret = this.#config.sessionSecret;
    if (secret === null) return null;

    const payload = verifySessionToken(secret, token, now);
    if (payload === null) return null;
    if (!constantTimeEquals(payload.sub, this.#config.adminUsername)) return null;

    return { username: payload.sub, issuedAt: payload.iat, expiresAt: payload.exp };
  }

  /** True when the token is old enough to be rolled forward on this request. */
  shouldRefresh(session: AdminSession, now: number = Date.now()): boolean {
    return now - session.issuedAt * 1000 >= SESSION_REFRESH_AFTER_MS;
  }
}
