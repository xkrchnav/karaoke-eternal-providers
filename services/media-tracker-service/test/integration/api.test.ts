import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';

import { createApiServer } from '../../src/api/server.js';
import { AuthService } from '../../src/auth/authService.js';
import { hashPassword } from '../../src/auth/password.js';
import { CurationService } from '../../src/curation/curationService.js';
import { createLogger } from '../../src/logger.js';
import { MediaRootScanner } from '../../src/scanner/scanner.js';
import { TrackerService } from '../../src/service.js';
import {
  makeTempDir,
  openTestRepository,
  removeTempDir,
  testConfig,
  writeMediaFile,
} from '../helpers.js';
import type { Config, TrackerRepository } from '../../src/types.js';

const ADMIN_PASSWORD = 'correct horse battery';
const ADMIN_HASH = await hashPassword(ADMIN_PASSWORD);
const SESSION_SECRET = 's'.repeat(48);

interface Harness {
  root: string;
  adminDist: string;
  config: Config;
  repository: TrackerRepository;
  curation: CurationService;
  service: TrackerService;
  baseUrl: string;
  close(): Promise<void>;
}

async function setup(
  options: { admin?: boolean; anonymous?: boolean; feedToken?: string } = {},
): Promise<Harness> {
  const root = await makeTempDir();
  const mediaRoot = path.join(root, 'media');
  const adminDist = path.join(root, 'admin-dist');
  await fs.mkdir(mediaRoot, { recursive: true });
  await fs.mkdir(adminDist, { recursive: true });
  await fs.writeFile(
    path.join(adminDist, 'index.html'),
    '<!doctype html><html><body><div id="root">admin</div></body></html>',
  );

  const admin = options.admin ?? true;
  const config = testConfig({
    MEDIA_ROOT: mediaRoot,
    TRACKER_DB_PATH: path.join(root, 'tracker.sqlite'),
    ...(admin
      ? {
          TRACKER_ADMIN_PASSWORD_HASH: ADMIN_HASH,
          TRACKER_SESSION_SECRET: SESSION_SECRET,
        }
      : {}),
    ...(options.anonymous === true ? { UNSAFE_ANONYMOUS: 'true' } : {}),
    ...(options.feedToken === undefined ? {} : { TRACKER_FEED_TOKEN: options.feedToken }),
  });

  const logger = createLogger('silent');
  const repository = openTestRepository(config.trackerDbPath);
  const scanner = new MediaRootScanner(config, logger);
  const curation = new CurationService({ config, repository, logger });
  const service = new TrackerService({ config, repository, scanner, curation, logger });
  const auth = new AuthService(config);

  const api = createApiServer({
    service,
    config,
    auth,
    curation,
    repository,
    adminUiDistPath: adminDist,
    logger,
  });
  const server = await api.start(0, '127.0.0.1');
  const port = (server.address() as AddressInfo).port;

  return {
    root,
    adminDist,
    config,
    repository,
    curation,
    service,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await api.close();
      repository.close();
      await removeTempDir(root);
    },
  };
}

function sessionCookie(response: Response): string {
  const raw = response.headers.getSetCookie();
  const cookie = raw.find((value) => value.startsWith('tracker_session='));
  assert.ok(cookie !== undefined, 'expected a session cookie');
  return cookie.split(';')[0] ?? '';
}

async function login(h: Harness): Promise<string> {
  const response = await fetch(`${h.baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  assert.equal(response.status, 200);
  return sessionCookie(response);
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

test('public health and tracker endpoints work without auth', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'Original.mp4', 'video-bytes');
  await h.service.runScan();

  const health = await fetch(`${h.baseUrl}/health`);
  assert.equal(health.status, 200);
  const status = await json<Record<string, unknown>>(health);
  assert.equal(status['adminConfigured'], true);
  assert.equal(status['trackedUnits'], 1);
  assert.equal(status['ready'], true);

  const feed = await fetch(`${h.baseUrl}/api/tracked/original-names`);
  assert.equal(feed.status, 200);
  const payload = await json<{ units: Array<{ originalFilename: string }> }>(feed);
  assert.equal(payload.units[0]?.originalFilename, 'Original.mp4');

  const lookup = await fetch(`${h.baseUrl}/api/tracked/lookup?filename=Original.mp4`);
  assert.equal(lookup.status, 200);
  assert.equal((await json<Record<string, unknown>>(lookup))['tracked'], true);

  // Operator actions are no longer public; old scripts get a pointer instead.
  const rescan = await fetch(`${h.baseUrl}/api/rescan`, { method: 'POST' });
  assert.equal(rescan.status, 410);
  assert.match((await json<{ error: string }>(rescan)).error, /\/admin\/api\/rescan/);
  const renames = await fetch(`${h.baseUrl}/api/reports/renames`);
  assert.equal(renames.status, 410);
  assert.match((await json<{ error: string }>(renames)).error, /\/admin\/api\/reports\/renames/);
});

test('the provider reads require the feed token when one is configured', async (t) => {
  const feedToken = 'feed-token-0123456789';
  const h = await setup({ feedToken });
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'Original.mp4', 'video-bytes');
  await h.service.runScan();

  for (const route of [
    '/api/tracked/original-names',
    '/api/tracked/lookup?filename=Original.mp4',
    '/api/tracked/by-fingerprint?fingerprint=abc',
  ]) {
    const anonymous = await fetch(`${h.baseUrl}${route}`);
    assert.equal(anonymous.status, 401, route);
    assert.equal(anonymous.headers.get('www-authenticate'), 'Bearer');

    const wrong = await fetch(`${h.baseUrl}${route}`, { headers: { authorization: 'Bearer wrong-token-value' } });
    assert.equal(wrong.status, 401, route);

    const allowed = await fetch(`${h.baseUrl}${route}`, { headers: { authorization: `Bearer ${feedToken}` } });
    assert.equal(allowed.status, 200, route);
  }

  // Health stays open for container health checks.
  assert.equal((await fetch(`${h.baseUrl}/health`)).status, 200);
});

test('reports, scan status and library rescans need an admin session', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'lonely.mp3', 'audio only');
  await h.service.runScan();

  for (const route of ['/admin/api/status', '/admin/api/reports/renames', '/admin/api/reports/incomplete']) {
    assert.equal((await fetch(`${h.baseUrl}${route}`)).status, 401, route);
  }
  const anonymousRescan = await fetch(`${h.baseUrl}/admin/api/rescan`, {
    method: 'POST',
    headers: { 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(anonymousRescan.status, 401);

  const cookie = await login(h);
  const status = await fetch(`${h.baseUrl}/admin/api/status`, { headers: { cookie } });
  assert.equal(status.status, 200);
  const state = await json<{ scanning: boolean; lastScan: unknown }>(status);
  assert.equal(state.scanning, false);
  assert.notEqual(state.lastScan, null);

  const incomplete = await fetch(`${h.baseUrl}/admin/api/reports/incomplete`, { headers: { cookie } });
  assert.equal(incomplete.status, 200);
  assert.equal((await json<{ issues: unknown[] }>(incomplete)).issues.length, 1);

  const renames = await fetch(`${h.baseUrl}/admin/api/reports/renames?limit=5`, { headers: { cookie } });
  assert.deepEqual(await json<{ renames: unknown[] }>(renames), { renames: [] });

  const rescan = await fetch(`${h.baseUrl}/admin/api/rescan`, {
    method: 'POST',
    headers: { cookie, 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(rescan.status, 202);
  assert.deepEqual(await json<Record<string, unknown>>(rescan), { started: true, reason: null });
});

test('admin API requires a session and CSRF header', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  const unauthenticated = await fetch(`${h.baseUrl}/admin/api/me`);
  assert.equal(unauthenticated.status, 401);

  const noCsrf = await fetch(`${h.baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  assert.equal(noCsrf.status, 403);

  const wrongPassword = await fetch(`${h.baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ username: 'admin', password: 'wrong password' }),
  });
  assert.equal(wrongPassword.status, 401);

  const cookie = await login(h);
  const me = await fetch(`${h.baseUrl}/admin/api/me`, { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.equal((await json<Record<string, unknown>>(me))['username'], 'admin');

  const queueWithoutCsrf = await fetch(`${h.baseUrl}/admin/api/queue`, { headers: { cookie } });
  assert.equal(queueWithoutCsrf.status, 200, 'GET requests do not need the CSRF header');
});

test('the queue approve flow renames the file and the feed keeps original names', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  const mediaRoot = path.join(h.root, 'media');
  await writeMediaFile(mediaRoot, 'Messy Name.mp4', 'video-bytes');
  await h.service.runScan();

  const cookie = await login(h);
  const queueResponse = await fetch(`${h.baseUrl}/admin/api/queue`, { headers: { cookie } });
  assert.equal(queueResponse.status, 200);
  const queue = await json<{ items: Array<{ queueId: number; proposedArtist: string | null }>; total: number }>(
    queueResponse,
  );
  assert.equal(queue.total, 1);
  const item = queue.items[0];
  assert.ok(item !== undefined);

  const approveWithoutCsrf = await fetch(`${h.baseUrl}/admin/api/approve/${item.queueId}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ artist: 'Artist', title: 'Song' }),
  });
  assert.equal(approveWithoutCsrf.status, 403);

  const approve = await fetch(`${h.baseUrl}/admin/api/approve/${item.queueId}`, {
    method: 'POST',
    headers: {
      cookie,
      'content-type': 'application/json',
      'x-requested-with': 'XMLHttpRequest',
    },
    body: JSON.stringify({ artist: 'Artist', title: 'Song' }),
  });
  assert.equal(approve.status, 200);
  const result = await json<{ item: { status: string }; renamed: unknown[] }>(approve);
  assert.equal(result.item.status, 'approved');
  assert.equal(result.renamed.length, 1);

  assert.deepEqual(await fs.readdir(mediaRoot), ['Artist - Song.mp4']);

  const feed = await fetch(`${h.baseUrl}/api/tracked/original-names`);
  const payload = await json<{ units: Array<{ originalFilename: string; currentFilename: string }> }>(feed);
  assert.equal(payload.units[0]?.originalFilename, 'Messy Name.mp4');
  assert.equal(payload.units[0]?.currentFilename, 'Artist - Song.mp4');

  const approved = await fetch(`${h.baseUrl}/admin/api/approved`, { headers: { cookie } });
  assert.equal(approved.status, 200);
  const page = await json<{ total: number; items: Array<{ approvedFilename: string }> }>(approved);
  assert.equal(page.total, 1);
  assert.equal(page.items[0]?.approvedFilename, 'Artist - Song.mp4');
});

test('the rename preview shows the exact curated names without renaming anything', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  const mediaRoot = path.join(h.root, 'media');
  await writeMediaFile(mediaRoot, 'old.mp3', 'audio-bytes');
  await writeMediaFile(mediaRoot, 'old.cdg', 'lyrics-bytes');
  await h.service.runScan();
  h.repository.recordArtistApproval('ac dc', 'AC/DC', new Date().toISOString());
  const item = h.curation.listQueue({}).items[0];
  assert.ok(item !== undefined);

  const cookie = await login(h);
  const query = new URLSearchParams({ artist: 'ac dc', title: 'Señorita: Live' });
  const response = await fetch(`${h.baseUrl}/admin/api/preview/${item.queueId}?${query.toString()}`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  const preview = await json<{
    artist: string;
    baseName: string;
    files: Array<{ role: string; currentFilename: string; newFilename: string; unchanged: boolean }>;
  }>(response);

  // The known spelling wins and forbidden characters are replaced exactly as an approval would.
  assert.equal(preview.artist, 'AC/DC');
  assert.equal(preview.baseName, 'AC DC - Señorita Live');
  assert.deepEqual(
    preview.files.map((file) => [file.role, file.currentFilename, file.newFilename, file.unchanged]),
    [
      ['audio', 'old.mp3', 'AC DC - Señorita Live.mp3', false],
      ['sidecar', 'old.cdg', 'AC DC - Señorita Live.cdg', false],
    ],
  );
  assert.deepEqual((await fs.readdir(mediaRoot)).sort(), ['old.cdg', 'old.mp3']);

  const unusable = await fetch(
    `${h.baseUrl}/admin/api/preview/${item.queueId}?${new URLSearchParams({ artist: '???', title: 'Song' }).toString()}`,
    { headers: { cookie } },
  );
  assert.equal(unusable.status, 400);
  assert.match((await json<{ error: string }>(unusable)).error, /usable character/);
});

test('skipped items are listed and can return to the queue', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'Skip Me.mp4', 'video-bytes');
  await h.service.runScan();
  const item = h.curation.listQueue({}).items[0];
  assert.ok(item !== undefined);

  const cookie = await login(h);
  const headers = { cookie, 'x-requested-with': 'XMLHttpRequest' };
  assert.equal((await fetch(`${h.baseUrl}/admin/api/skip/${item.queueId}`, { method: 'POST', headers })).status, 200);

  const skipped = await json<{ total: number; items: Array<{ queueId: number; status: string }> }>(
    await fetch(`${h.baseUrl}/admin/api/skipped?search=skip`, { headers: { cookie } }),
  );
  assert.equal(skipped.total, 1);
  assert.equal(skipped.items[0]?.status, 'skipped');

  assert.equal((await fetch(`${h.baseUrl}/admin/api/unskip/${item.queueId}`, { method: 'POST', headers })).status, 200);
  const after = await json<{ total: number }>(await fetch(`${h.baseUrl}/admin/api/skipped`, { headers: { cookie } }));
  assert.equal(after.total, 0);
  assert.equal(h.curation.listQueue({}).total, 1);
});

test('skip, unskip and reopen are exposed over HTTP', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'Skip Me.mp4', 'video-bytes');
  await h.service.runScan();
  const queue = h.curation.listQueue({});
  const item = queue.items[0];
  assert.ok(item !== undefined);

  const cookie = await login(h);
  const csrf = { cookie, 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' };

  const skip = await fetch(`${h.baseUrl}/admin/api/skip/${item.queueId}`, {
    method: 'POST',
    headers: csrf,
    body: '{}',
  });
  assert.equal(skip.status, 200);
  assert.equal((await json<{ item: { status: string } }>(skip)).item.status, 'skipped');

  const unskip = await fetch(`${h.baseUrl}/admin/api/unskip/${item.queueId}`, {
    method: 'POST',
    headers: csrf,
    body: '{}',
  });
  assert.equal(unskip.status, 200);
  assert.equal((await json<{ item: { status: string } }>(unskip)).item.status, 'pending');
});

test('unknown units and rescan validation answer with the right status', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'Rescan.mp4', 'video-bytes');
  await h.service.runScan();
  const unit = h.repository.listUnits()[0];
  assert.ok(unit !== undefined);

  const cookie = await login(h);
  const missing = await fetch(`${h.baseUrl}/admin/api/rescan/999999`, {
    method: 'POST',
    headers: { cookie, 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(missing.status, 404);

  const rescan = await fetch(`${h.baseUrl}/admin/api/rescan/${unit.id}`, {
    method: 'POST',
    headers: { cookie, 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(rescan.status, 202);
});

test('artist suggestions expose only known artists plus the match threshold', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  await writeMediaFile(path.join(h.root, 'media'), 'Zed - Song.mp4', 'video-bytes');
  await h.service.runScan();
  h.repository.recordArtistApproval('alpha', 'Alpha', new Date().toISOString());

  const cookie = await login(h);
  const response = await fetch(`${h.baseUrl}/admin/api/artists`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const payload = await json<{
    artists: Array<{ name: string; key: string }>;
    minChars: number;
  }>(response);
  // The scanned but never-approved "Zed" is not a suggestion.
  assert.deepEqual(
    payload.artists.map((artist) => artist.name),
    ['Alpha'],
  );
  assert.equal(payload.artists[0]?.key, 'alpha');
  assert.equal(payload.minChars, 3);
});

test('the admin SPA fallback serves index.html and missing assets 404', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  const queuePage = await fetch(`${h.baseUrl}/admin/queue`);
  assert.equal(queuePage.status, 200);
  assert.equal(queuePage.headers.get('content-type')?.includes('text/html'), true);
  assert.match(await queuePage.text(), /id="root"/);

  const missingAsset = await fetch(`${h.baseUrl}/admin/assets/missing.js`);
  assert.equal(missingAsset.status, 404);
  assert.equal((await json<Record<string, unknown>>(missingAsset))['error'], 'not found');
});

test('the admin UI answers 503 when no password hash is configured', async (t) => {
  const h = await setup({ admin: false });
  t.after(() => h.close());

  const me = await fetch(`${h.baseUrl}/admin/api/me`);
  assert.equal(me.status, 503);
  assert.match(await me.text(), /admin UI is disabled/);

  const page = await fetch(`${h.baseUrl}/admin/queue`);
  assert.equal(page.status, 503);
  assert.match(await page.text(), /admin UI is disabled/);

  const health = await fetch(`${h.baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await json<Record<string, unknown>>(health))['adminConfigured'], false);
});

test('UNSAFE_ANONYMOUS skips the login and audits actions as anonymous', async (t) => {
  const h = await setup({ admin: false, anonymous: true });
  t.after(() => h.close());

  const health = await fetch(`${h.baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await json<Record<string, unknown>>(health))['adminConfigured'], true);

  const page = await fetch(`${h.baseUrl}/admin/queue`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="root"/);

  const me = await fetch(`${h.baseUrl}/admin/api/me`);
  assert.equal(me.status, 200);
  assert.deepEqual(me.headers.getSetCookie(), [], 'anonymous mode must not issue a session cookie');
  const user = await json<{ username: string; anonymous: boolean }>(me);
  assert.equal(user.username, 'anonymous');
  assert.equal(user.anonymous, true);

  const queue = await fetch(`${h.baseUrl}/admin/api/queue`);
  assert.equal(queue.status, 200);

  const settings = await fetch(`${h.baseUrl}/admin/api/settings`);
  assert.equal(settings.status, 200);
  assert.equal((await json<Record<string, unknown>>(settings))['anonymous'], true);

  // Mutations work without a cookie, still require the CSRF header and are
  // recorded as the anonymous reviewer.
  const mediaRoot = path.join(h.root, 'media');
  await writeMediaFile(mediaRoot, 'Anonymous Song.mp4', 'video-bytes');
  await h.service.runScan();
  const item = h.curation.listQueue({}).items[0];
  assert.ok(item !== undefined);

  const approveWithoutCsrf = await fetch(`${h.baseUrl}/admin/api/approve/${item.queueId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ artist: 'Artist', title: 'Song' }),
  });
  assert.equal(approveWithoutCsrf.status, 403);

  const approve = await fetch(`${h.baseUrl}/admin/api/approve/${item.queueId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ artist: 'Artist', title: 'Song' }),
  });
  assert.equal(approve.status, 200);
  const result = await json<{ item: { status: string; reviewedBy: string | null } }>(approve);
  assert.equal(result.item.status, 'approved');
  assert.equal(result.item.reviewedBy, 'anonymous');
  assert.deepEqual(await fs.readdir(mediaRoot), ['Artist - Song.mp4']);

  // Login is a no-op that returns the anonymous user (no cookie, credentials
  // are not checked).
  const loginResponse = await fetch(`${h.baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ username: 'anyone', password: 'anything' }),
  });
  assert.equal(loginResponse.status, 200);
  assert.deepEqual(loginResponse.headers.getSetCookie(), []);
  const login = await json<{ user: { username: string; anonymous: boolean } }>(loginResponse);
  assert.equal(login.user.username, 'anonymous');
  assert.equal(login.user.anonymous, true);
});

test('UNSAFE_ANONYMOUS overrides configured credentials', async (t) => {
  const h = await setup({ admin: true, anonymous: true });
  t.after(() => h.close());

  const me = await fetch(`${h.baseUrl}/admin/api/me`);
  assert.equal(me.status, 200);
  const user = await json<{ username: string; anonymous: boolean }>(me);
  assert.equal(user.username, 'anonymous');
  assert.equal(user.anonymous, true);

  // Even a wrong password yields the anonymous session instead of a 401.
  const login = await fetch(`${h.baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ username: 'admin', password: 'wrong password' }),
  });
  assert.equal(login.status, 200);
  assert.equal((await json<{ user: { anonymous: boolean } }>(login)).user.anonymous, true);

  const queue = await fetch(`${h.baseUrl}/admin/api/queue`);
  assert.equal(queue.status, 200);
});

test('logout clears the session cookie and revokes the session', async (t) => {
  const h = await setup();
  t.after(() => h.close());

  const login = await fetch(`${h.baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  const issued = login.headers.getSetCookie().find((value) => value.startsWith('tracker_session='));
  assert.ok(issued !== undefined);
  assert.match(issued, /Path=\/admin\/api(;|$)/);
  assert.match(issued, /HttpOnly/);
  assert.match(issued, /SameSite=Strict/);
  const cookie = issued.split(';')[0] ?? '';

  const logout = await fetch(`${h.baseUrl}/admin/api/logout`, {
    method: 'POST',
    headers: { cookie, 'x-requested-with': 'XMLHttpRequest' },
  });
  assert.equal(logout.status, 200);
  const cleared = logout.headers.getSetCookie().filter((value) => value.startsWith('tracker_session='));
  assert.ok(cleared.some((value) => /Path=\/admin\/api(;|$)/.test(value) && /Expires=Thu, 01 Jan 1970/.test(value)));

  // A copy of the old cookie no longer authenticates.
  const replay = await fetch(`${h.baseUrl}/admin/api/me`, { headers: { cookie } });
  assert.equal(replay.status, 401);
});
