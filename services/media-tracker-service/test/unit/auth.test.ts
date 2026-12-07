import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ANONYMOUS_ADMIN_USERNAME, AuthService, readCookie } from '../../src/auth/authService.js';
import { signSessionToken, verifySessionToken } from '../../src/auth/jwt.js';
import { hashPassword, verifyPassword } from '../../src/auth/password.js';
import { loadConfig } from '../../src/config.js';

const SECRET = 'x'.repeat(48);

test('argon2id hashes verify the right password only', async () => {
  const hash = await hashPassword('correct horse battery staple');
  assert.equal(hash.startsWith('$argon2id$'), true);
  assert.equal(await verifyPassword(hash, 'correct horse battery staple'), true);
  assert.equal(await verifyPassword(hash, 'wrong password'), false);
  assert.equal(await verifyPassword('not-a-hash', 'anything'), false);
});

test('hashPassword enforces the minimum length', async () => {
  await assert.rejects(hashPassword('short'), /at least 8 characters/);
});

test('JWT round-trip verifies the signature and expiry', () => {
  const now = 1_700_000_000_000;
  const exp = Math.floor((now + 60_000) / 1000);
  const token = signSessionToken(SECRET, { sub: 'admin', sid: 'session-1', exp }, now);
  const payload = verifySessionToken(SECRET, token, now + 1_000);

  assert.equal(payload?.sub, 'admin');
  assert.equal(payload?.sid, 'session-1');
  assert.equal(payload?.exp, exp);
  assert.equal(verifySessionToken(SECRET, token, now + 61_000), null);
  assert.equal(verifySessionToken('y'.repeat(48), token, now), null);
});

test('JWT rejects tampering, wrong algorithms and garbage', () => {
  const now = 1_700_000_000_000;
  const token = signSessionToken(SECRET, { sub: 'admin', sid: 'session-1', exp: Math.floor(now / 1000) + 60 }, now);
  const [header, payload, signature] = token.split('.');
  assert.ok(header !== undefined && payload !== undefined && signature !== undefined);

  const tampered = `${header}.${payload}.${signature.slice(0, -1)}A`;
  assert.equal(verifySessionToken(SECRET, tampered, now), null);

  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const noneToken = `${noneHeader}.${payload}.`;
  assert.equal(verifySessionToken(SECRET, noneToken, now), null);

  assert.equal(verifySessionToken(SECRET, 'not-a-token', now), null);
  assert.equal(verifySessionToken(SECRET, '', now), null);
});

test('JWT rejects a token issued far in the future', () => {
  const now = 1_700_000_000_000;
  const issuedAt = now + 5 * 60_000;
  const token = signSessionToken(SECRET, { sub: 'admin', sid: 'session-1', exp: Math.floor(issuedAt / 1000) + 60 }, issuedAt);
  assert.equal(verifySessionToken(SECRET, token, now), null);
});

test('readCookie parses a Cookie header without a dependency', () => {
  assert.equal(readCookie('a=1; tracker_session=abc; b=2', 'tracker_session'), 'abc');
  assert.equal(readCookie('tracker_session="quoted"', 'tracker_session'), 'quoted');
  assert.equal(readCookie('a=1', 'tracker_session'), null);
  assert.equal(readCookie(undefined, 'tracker_session'), null);
});

test('AuthService login, session verification and sliding refresh', async () => {
  const passwordHash = await hashPassword('secret admin password');
  const config = loadConfig({
    LOG_LEVEL: 'silent',
    TRACKER_ADMIN_PASSWORD_HASH: passwordHash,
    TRACKER_SESSION_SECRET: SECRET,
    TRACKER_SESSION_TTL_MS: '3600000',
  });
  const auth = new AuthService(config);

  assert.equal(auth.configured, true);

  const realNow = Date.now();
  const good = await auth.login('admin', 'secret admin password');
  assert.ok(good !== null);
  assert.equal(good.session.username, 'admin');

  assert.equal(await auth.login('admin', 'wrong password'), null);
  assert.equal(await auth.login('someone-else', 'secret admin password'), null);
  assert.equal(await auth.login('admin', ''), null);

  const session = auth.verifySession(good.token);
  assert.equal(session?.username, 'admin');
  const justExpired = good.session.expiresAt * 1000 + 1_000;
  assert.equal(auth.verifySession(good.token, justExpired), null);
  assert.equal(auth.verifySession('garbage', realNow), null);

  assert.equal(auth.shouldRefresh(good.session, realNow), false);
  assert.equal(auth.shouldRefresh(good.session, good.session.issuedAt * 1000 + 6 * 60_000), true);
});

function sessionAuth(overrides: Record<string, string> = {}): AuthService {
  return new AuthService(
    loadConfig({
      LOG_LEVEL: 'silent',
      TRACKER_ADMIN_PASSWORD_HASH: '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaA',
      TRACKER_SESSION_SECRET: SECRET,
      ...overrides,
    }),
  );
}

test('a revoked session stops working even with a valid signature', () => {
  const auth = sessionAuth();
  const now = Date.now();
  const issued = auth.issueSession('admin', now);
  const session = auth.verifySession(issued.token, now);
  assert.ok(session !== null);

  auth.revokeSession(session.sessionId);

  assert.equal(auth.verifySession(issued.token, now), null);
  assert.equal(auth.refreshSession(session, now), null);
});

test('sliding refreshes never extend a session past its absolute lifetime', () => {
  const auth = sessionAuth({ TRACKER_SESSION_TTL_MS: '3600000', TRACKER_SESSION_ABSOLUTE_TTL_MS: '7200000' });
  const start = Date.now();
  const issued = auth.issueSession('admin', start);
  assert.equal(issued.session.absoluteExpiresAt, Math.floor((start + 7_200_000) / 1000));

  // 90 minutes in, an active session is refreshed but capped at the 2 hour limit.
  const later = start + 90 * 60_000;
  const session = auth.verifySession(issued.token, start + 30 * 60_000);
  assert.ok(session !== null);
  const refreshed = auth.refreshSession(session, later);
  assert.ok(refreshed !== null);
  assert.equal(refreshed.session.expiresAt, issued.session.absoluteExpiresAt);
  assert.equal(auth.shouldRefresh(refreshed.session, later + 10 * 60_000), false);

  assert.equal(auth.verifySession(refreshed.token, start + 7_200_000 + 1_000), null);
});

test('another tracker process (or a restart) does not accept old sessions', () => {
  const issued = sessionAuth().issueSession('admin');
  assert.equal(sessionAuth().verifySession(issued.token), null);
});

test('the absolute session lifetime cannot be shorter than the idle lifetime', () => {
  assert.throws(
    () => sessionAuth({ TRACKER_SESSION_TTL_MS: '7200000', TRACKER_SESSION_ABSOLUTE_TTL_MS: '3600000' }),
    /TRACKER_SESSION_ABSOLUTE_TTL_MS/,
  );
});

test('AuthService is disabled without a configured hash', () => {
  const auth = new AuthService(loadConfig({ LOG_LEVEL: 'silent' }));
  assert.equal(auth.configured, false);
  assert.equal(auth.anonymous, false);
  assert.equal(auth.verifySession('anything'), null);
});

test('UNSAFE_ANONYMOUS enables the admin UI without credentials', () => {
  const auth = new AuthService(loadConfig({ LOG_LEVEL: 'silent', UNSAFE_ANONYMOUS: 'true' }));

  assert.equal(auth.anonymous, true);
  assert.equal(auth.configured, true);
  assert.equal(auth.verifySession('anything'), null);

  const now = 1_700_000_000_000;
  const session = auth.anonymousSession(now);
  assert.equal(session.username, ANONYMOUS_ADMIN_USERNAME);
  assert.equal(session.issuedAt, Math.floor(now / 1000));
  assert.equal(session.expiresAt, Math.floor((now + auth.sessionTtlMs) / 1000));
});
