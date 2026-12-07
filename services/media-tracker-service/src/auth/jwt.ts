/**
 * Minimal HS256 JWT implementation for the admin session cookie.
 *
 * The service intentionally does not depend on a JWT library: the token format
 * is trivial, the only algorithm accepted is HS256, and verification is
 * constant-time and strict (no `alg: none`, no algorithm confusion).
 *
 * Payload: `{ sub: <admin username>, sid: <server-side session id>, iat, exp }`
 * (unix seconds). A valid signature is not enough on its own: the session id
 * must also still exist in the tracker's session store (see `authService.ts`).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SessionTokenPayload {
  sub: string;
  sid: string;
  iat: number;
  exp: number;
}

export interface SessionTokenClaims {
  /** Admin username. */
  sub: string;
  /** Server-side session id. */
  sid: string;
  /** Expiry in unix seconds. */
  exp: number;
}

function base64UrlEncode(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function signHmac(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Issues a signed session token.
 *
 * `now` is injectable so tests can assert expiry without sleeping.
 */
export function signSessionToken(secret: string, claims: SessionTokenClaims, now: number = Date.now()): string {
  if (secret.length === 0) throw new Error('session secret must not be empty');
  if (claims.sub.length === 0) throw new Error('session username must not be empty');
  if (claims.sid.length === 0) throw new Error('session id must not be empty');

  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: claims.sub,
      sid: claims.sid,
      iat: Math.floor(now / 1000),
      exp: claims.exp,
    } satisfies SessionTokenPayload),
  );
  const signature = signHmac(secret, `${header}.${payload}`);
  return `${header}.${payload}.${signature}`;
}

/**
 * Verifies a session token. Returns `null` for anything that is not a valid,
 * unexpired HS256 token signed with `secret`.
 */
export function verifySessionToken(
  secret: string,
  token: string,
  now: number = Date.now(),
): SessionTokenPayload | null {
  if (secret.length === 0 || token.length === 0) return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;
  if (headerPart === undefined || payloadPart === undefined || signaturePart === undefined) return null;

  const expectedSignature = signHmac(secret, `${headerPart}.${payloadPart}`);
  const expected = Buffer.from(expectedSignature, 'utf8');
  const actual = Buffer.from(signaturePart, 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!isRecord(header) || header['alg'] !== 'HS256' || header['typ'] !== 'JWT') return null;
  if (!isRecord(payload)) return null;

  const sub = payload['sub'];
  const sid = payload['sid'];
  const issuedAt = payload['iat'];
  const expiresAt = payload['exp'];
  if (typeof sub !== 'string' || sub === '') return null;
  if (typeof sid !== 'string' || sid === '') return null;
  if (typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt)) return null;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null;

  const nowSeconds = Math.floor(now / 1000);
  if (expiresAt <= nowSeconds) return null;
  if (issuedAt > nowSeconds + 60) return null; // tolerate small clock skew

  return { sub, sid, iat: issuedAt, exp: expiresAt };
}
