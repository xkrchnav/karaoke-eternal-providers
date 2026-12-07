/**
 * Admin authentication: one username, one argon2id password hash, signed
 * HttpOnly session cookies backed by a server-side session store.
 *
 * Every signed token names a session id that must still be in this process's
 * session store: logout revokes it, a session can never outlive
 * `TRACKER_SESSION_ABSOLUTE_TTL_MS` (sliding refreshes stop there), and a
 * restart — for example after changing the password — signs every admin out.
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

import { randomBytes, timingSafeEqual } from 'node:crypto';

import type { AdminSession, Config } from '../types.js';
import { signSessionToken, verifySessionToken } from './jwt.js';
import { verifyPassword } from './password.js';

/** Re-issue the session cookie when the token is older than this (sliding expiry). */
export const SESSION_REFRESH_AFTER_MS = 5 * 60 * 1_000;

/** Sessions kept in memory at most; the oldest one is signed out beyond this. */
export const MAX_ACTIVE_SESSIONS = 50;

/** Synthetic admin username used when `UNSAFE_ANONYMOUS=true`. */
export const ANONYMOUS_ADMIN_USERNAME = 'anonymous';

interface ActiveSession {
  username: string;
  /** Hard end of the session in epoch milliseconds, regardless of activity. */
  absoluteExpiresAt: number;
}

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
  /** Live sessions by id, oldest first (Map insertion order). */
  readonly #sessions = new Map<string, ActiveSession>();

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
    const expiresAt = Math.floor((now + this.#config.sessionTtlMs) / 1000);
    return {
      username: ANONYMOUS_ADMIN_USERNAME,
      sessionId: null,
      issuedAt: Math.floor(now / 1000),
      expiresAt,
      absoluteExpiresAt: expiresAt,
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

  /** Starts a new server-side session for `username` and signs its first token. */
  issueSession(username: string, now: number = Date.now()): LoginResult {
    this.#dropExpired(now);

    const sessionId = randomBytes(32).toString('base64url');
    const absoluteExpiresAt = now + this.#config.sessionAbsoluteTtlMs;
    this.#sessions.set(sessionId, { username, absoluteExpiresAt });
    while (this.#sessions.size > MAX_ACTIVE_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }

    return this.#sign(sessionId, username, absoluteExpiresAt, now);
  }

  /**
   * Re-signs the token of a live session with a fresh idle lifetime that never
   * reaches past the session's absolute expiry. Returns `null` when the session
   * is gone (logged out, expired or the tracker restarted).
   */
  refreshSession(session: AdminSession, now: number = Date.now()): LoginResult | null {
    if (session.sessionId === null) return null;
    const active = this.#sessions.get(session.sessionId);
    if (active === undefined || now >= active.absoluteExpiresAt) return null;
    return this.#sign(session.sessionId, active.username, active.absoluteExpiresAt, now);
  }

  /** Ends a session server-side, so its tokens stop working immediately. */
  revokeSession(sessionId: string | null): void {
    if (sessionId !== null) this.#sessions.delete(sessionId);
  }

  /** Returns the session for a valid token of a live session, or `null`. */
  verifySession(token: string | null, now: number = Date.now()): AdminSession | null {
    if (token === null || !this.configured) return null;
    const secret = this.#config.sessionSecret;
    if (secret === null) return null;

    const payload = verifySessionToken(secret, token, now);
    if (payload === null) return null;
    if (!constantTimeEquals(payload.sub, this.#config.adminUsername)) return null;

    const active = this.#sessions.get(payload.sid);
    if (active === undefined || active.username !== payload.sub) return null;
    if (now >= active.absoluteExpiresAt) {
      this.#sessions.delete(payload.sid);
      return null;
    }

    return {
      username: payload.sub,
      sessionId: payload.sid,
      issuedAt: payload.iat,
      expiresAt: payload.exp,
      absoluteExpiresAt: Math.floor(active.absoluteExpiresAt / 1000),
    };
  }

  /** True when the token is old enough to be rolled forward and can still be extended. */
  shouldRefresh(session: AdminSession, now: number = Date.now()): boolean {
    if (session.sessionId === null) return false;
    return now - session.issuedAt * 1000 >= SESSION_REFRESH_AFTER_MS && session.expiresAt < session.absoluteExpiresAt;
  }

  #sign(sessionId: string, username: string, absoluteExpiresAt: number, now: number): LoginResult {
    const secret = this.#config.sessionSecret;
    if (secret === null) throw new Error('session secret is not configured');

    const expiresAt = Math.floor(Math.min(now + this.#config.sessionTtlMs, absoluteExpiresAt) / 1000);
    const token = signSessionToken(secret, { sub: username, sid: sessionId, exp: expiresAt }, now);
    return {
      token,
      session: {
        username,
        sessionId,
        issuedAt: Math.floor(now / 1000),
        expiresAt,
        absoluteExpiresAt: Math.floor(absoluteExpiresAt / 1000),
      },
    };
  }

  #dropExpired(now: number): void {
    for (const [sessionId, session] of this.#sessions) {
      if (now >= session.absoluteExpiresAt) this.#sessions.delete(sessionId);
    }
  }
}
