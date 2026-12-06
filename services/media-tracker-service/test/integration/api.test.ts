/**
 * Integration tests for the tracker HTTP API.
 *
 * A real Express app is bound to an ephemeral port and driven over loopback with
 * a fake `MediaTrackerService`, so the tests cover routing, validation, status
 * codes and JSON shapes without touching the filesystem, a scanner or SQLite.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { after, before, it } from 'node:test';

import { createApiServer } from '../../src/api/server.js';
import type { ApiServer } from '../../src/api/server.js';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/logger.js';
import type { Config, LookupQuery, LookupResult, MediaTrackerService, OriginalNamesResponse, RenameEventRecord, ReportResult, RescanTriggerResult, ScanIssueRecord, ScanRunRecord, ServiceStatus, TrackedUnitRecord } from '../../src/types.js';

const config: Config = loadConfig({});
const silentLogger = createLogger('silent');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function trackedUnit(overrides: Partial<TrackedUnitRecord> = {}): TrackedUnitRecord {
  return {
    id: 1,
    unitFingerprint: 'unit-fingerprint-1',
    mediaKind: 'single',
    sizeBytesTotal: 1_000,
    currentRelPath: 'Queen - Bohemian Rhapsody (Remastered).mp4',
    originalRelPath: 'Queen - Bohemian Rhapsody.mp4',
    currentAbsPath: '/media/Queen - Bohemian Rhapsody (Remastered).mp4',
    currentSidecarRelPath: null,
    originalSidecarRelPath: null,
    currentSidecarAbsPath: null,
    originalFilename: 'Queen - Bohemian Rhapsody.mp4',
    currentFilename: 'Queen - Bohemian Rhapsody (Remastered).mp4',
    originalSidecarFilename: null,
    currentSidecarFilename: null,
    originalArtist: 'Queen',
    originalTitle: 'Bohemian Rhapsody',
    currentArtist: 'Queen',
    currentTitle: 'Bohemian Rhapsody (Remastered)',
    eternalPathId: 1,
    eternalMediaId: 34,
    eternalSongId: 12,
    lastMtime: 1_700_000_000,
    firstSeenAt: '2024-01-01T00:00:00.000Z',
    lastSeenAt: '2024-01-02T00:00:00.000Z',
    status: 'active',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-02T00:00:00.000Z',
    ...overrides,
  };
}

const lastScan: ScanRunRecord = {
  id: 7,
  startedAt: '2024-01-02T00:00:00.000Z',
  finishedAt: '2024-01-02T00:01:00.000Z',
  unitsSeen: 3,
  filesSeen: 4,
  newUnits: 1,
  renamesDetected: 2,
  conflicts: 1,
  incompletes: 1,
  error: null,
};

const serviceStatus: ServiceStatus = {
  ready: true,
  scanning: false,
  dryRun: true,
  eternalWriteEnabled: false,
  eternalDbAvailable: true,
  mediaRoot: '/media',
  trackerDbPath: '/data/media-tracker.sqlite',
  lastScan,
  trackedUnits: 3,
};

const lookupResult: LookupResult = {
  tracked: true,
  trackedMediaId: 1,
  mediaKind: 'single',
  status: 'active',
  originalFilename: 'Queen - Bohemian Rhapsody.mp4',
  currentFilename: 'Queen - Bohemian Rhapsody (Remastered).mp4',
  originalSidecarFilename: null,
  currentSidecarFilename: null,
  originalArtist: 'Queen',
  originalTitle: 'Bohemian Rhapsody',
  currentArtist: 'Queen',
  currentTitle: 'Bohemian Rhapsody (Remastered)',
  eternalSongId: 12,
  eternalMediaId: 34,
  matchedBy: 'filename',
};

const originalNames: OriginalNamesResponse = {
  generatedAt: '2024-01-02T00:02:00.000Z',
  units: [
    {
      trackedMediaId: 1,
      mediaKind: 'single',
      status: 'active',
      originalFilename: 'Queen - Bohemian Rhapsody.mp4',
      currentFilename: 'Queen - Bohemian Rhapsody (Remastered).mp4',
      originalSidecarFilename: null,
      currentSidecarFilename: null,
      artistTitleKeys: ['queen\nbohemian rhapsody'],
      filenameKeys: ['queen bohemian rhapsody mp4', 'queen bohemian rhapsody'],
    },
  ],
};

const renameEvent: RenameEventRecord = {
  id: 11,
  trackedMediaId: 1,
  role: 'single',
  oldRelPath: 'Queen - Bohemian Rhapsody.mp4',
  newRelPath: 'Queen - Bohemian Rhapsody (Remastered).mp4',
  detectedAt: '2024-01-02T00:00:30.000Z',
  appliedToEternal: false,
  error: null,
};

const conflictIssue: ScanIssueRecord = {
  id: 5,
  kind: 'conflict',
  relPaths: ['Artist - Song.mp3', 'Artist - Song.ogg', 'Artist - Song.cdg'],
  detail: 'two audio files share one sidecar',
  detectedAt: '2024-01-02T00:00:00.000Z',
  resolvedAt: null,
};

const conflictReport: ReportResult = { units: [trackedUnit({ status: 'conflict' })], issues: [conflictIssue] };
const incompleteReport: ReportResult = {
  units: [trackedUnit({ id: 2, status: 'incomplete' })],
  issues: [],
};

// ---------------------------------------------------------------------------
// Fake service
// ---------------------------------------------------------------------------

class FakeTrackerService implements MediaTrackerService {
  readonly status: ServiceStatus = serviceStatus;
  readonly lookupResult: LookupResult = lookupResult;
  readonly originalNames: OriginalNamesResponse = originalNames;
  readonly renameEvents: RenameEventRecord[] = [renameEvent];
  readonly conflicts: ReportResult = conflictReport;
  readonly incomplete: ReportResult = incompleteReport;

  rescanStarted = true;
  failNext: Error | null = null;

  statusCalls = 0;
  rescanCalls = 0;
  originalNamesCalls = 0;
  conflictsCalls = 0;
  incompleteCalls = 0;
  closeCalls = 0;
  lookups: LookupQuery[] = [];
  renameLimitCalls: number[] = [];

  getStatus(): ServiceStatus {
    this.statusCalls += 1;
    this.throwIfFailing();
    return this.status;
  }

  triggerRescan(): RescanTriggerResult {
    this.rescanCalls += 1;
    this.throwIfFailing();
    return this.rescanStarted ? { started: true, reason: null } : { started: false, reason: 'already-running' };
  }

  lookup(query: LookupQuery): LookupResult {
    this.lookups.push(query);
    this.throwIfFailing();
    return {
      ...this.lookupResult,
      matchedBy: query.fingerprint !== undefined ? 'fingerprint' : 'filename',
    };
  }

  getOriginalNames(): OriginalNamesResponse {
    this.originalNamesCalls += 1;
    this.throwIfFailing();
    return this.originalNames;
  }

  listRenames(limit: number): RenameEventRecord[] {
    this.renameLimitCalls.push(limit);
    this.throwIfFailing();
    return this.renameEvents.slice(0, limit);
  }

  listConflicts(): ReportResult {
    this.conflictsCalls += 1;
    this.throwIfFailing();
    return this.conflicts;
  }

  listIncomplete(): ReportResult {
    this.incompleteCalls += 1;
    this.throwIfFailing();
    return this.incomplete;
  }

  close(): void {
    this.closeCalls += 1;
  }

  private throwIfFailing(): void {
    if (this.failNext === null) return;
    const error = this.failNext;
    this.failNext = null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

let baseUrl = '';

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected the API server to be bound to a TCP port');
  }
  return address.port;
}

interface RequestOptions {
  body?: string;
  headers?: Record<string, string>;
}

function requestAt(base: string, method: string, path: string, options: RequestOptions = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(options.body, 'utf8');
    const headers: Record<string, string | number> = { ...options.headers };
    if (payload !== undefined) headers['content-length'] = payload.byteLength;

    // `agent: false` disables keep-alive, so closing the test server never waits
    // for an idle pooled socket.
    const request = http.request(`${base}${path}`, { method, agent: false, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    request.on('error', reject);
    request.end(payload);
  });
}

async function jsonRequest<T>(method: string, path: string): Promise<{ response: RawResponse; json: T }> {
  const response = await requestAt(baseUrl, method, path);
  const contentType = String(response.headers['content-type'] ?? '');
  assert.match(contentType, /application\/json/, `expected JSON for ${method} ${path}, got: ${response.body}`);

  try {
    return { response, json: JSON.parse(response.body) as T };
  } catch {
    throw new Error(`invalid JSON for ${method} ${path}: ${response.body}`);
  }
}

function getJson<T = Record<string, unknown>>(path: string): Promise<{ response: RawResponse; json: T }> {
  return jsonRequest<T>('GET', path);
}

function postJson<T = Record<string, unknown>>(path: string): Promise<{ response: RawResponse; json: T }> {
  return jsonRequest<T>('POST', path);
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

let service: FakeTrackerService;
let api: ApiServer;

before(async () => {
  service = new FakeTrackerService();
  api = createApiServer({ service, config, logger: silentLogger });
  const server = await api.start(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${portOf(server)}`;
});

after(async () => {
  await api.close();
});

it('GET /health returns the cheap service status without scanning', async () => {
  const { response, json } = await getJson<ServiceStatus>('/health');

  assert.equal(response.status, 200);
  assert.equal(service.statusCalls, 1);
  assert.equal(service.rescanCalls, 0, '/health must not trigger a scan');
  assert.equal(json.ready, true);
  assert.equal(json.scanning, false);
  assert.equal(json.dryRun, true);
  assert.equal(json.eternalWriteEnabled, false);
  assert.equal(json.eternalDbAvailable, true);
  assert.equal(json.trackedUnits, 3);
  assert.deepEqual(json.lastScan, lastScan);
});

it('GET / serves the plain-text endpoint index', async () => {
  const response = await requestAt(baseUrl, 'GET', '/');

  assert.equal(response.status, 200);
  assert.match(String(response.headers['content-type'] ?? ''), /text\/plain/);
  assert.match(response.body, /GET  \/health/);
  assert.match(response.body, /POST \/api\/rescan/);
  assert.match(response.body, /GET  \/api\/tracked\/lookup/);
});

it('GET /api/tracked/by-fingerprint forwards the fingerprint and returns the lookup result', async () => {
  const { response, json } = await getJson<LookupResult>('/api/tracked/by-fingerprint?fingerprint=unit-fingerprint-1');

  assert.equal(response.status, 200);
  assert.deepEqual(service.lookups.at(-1), { fingerprint: 'unit-fingerprint-1' });
  assert.deepEqual(json, { ...lookupResult, matchedBy: 'fingerprint' });
});

it('GET /api/tracked/by-fingerprint rejects missing, blank, repeated and oversized values', async () => {
  const lookupsBefore = service.lookups.length;
  const paths = [
    '/api/tracked/by-fingerprint',
    '/api/tracked/by-fingerprint?fingerprint=',
    '/api/tracked/by-fingerprint?fingerprint=a&fingerprint=b',
    `/api/tracked/by-fingerprint?fingerprint=${'a'.repeat(2_000)}`,
  ];

  for (const path of paths) {
    const { response, json } = await getJson(path);
    assert.equal(response.status, 400, path);
    assert.equal(typeof json['error'], 'string', path);
  }
  assert.equal(service.lookups.length, lookupsBefore, 'invalid requests must not reach the service');
});

it('GET /api/tracked/lookup forwards artist, title and filename', async () => {
  const search = new URLSearchParams({
    artist: 'Queen',
    title: 'Bohemian Rhapsody',
    filename: 'Queen - Bohemian Rhapsody.mp4',
  });
  const { response, json } = await getJson<LookupResult>(`/api/tracked/lookup?${search.toString()}`);

  assert.equal(response.status, 200);
  assert.deepEqual(service.lookups.at(-1), {
    artist: 'Queen',
    title: 'Bohemian Rhapsody',
    filename: 'Queen - Bohemian Rhapsody.mp4',
  });
  assert.equal(json.tracked, true);
  assert.equal(json.trackedMediaId, 1);
  assert.equal(json.matchedBy, 'filename');
});

it('GET /api/tracked/lookup accepts a filename-only or artist-only query and validates empty ones', async () => {
  const filenameOnly = await getJson<LookupResult>(
    `/api/tracked/lookup?filename=${encodeURIComponent('Artist - Song.cdg')}`,
  );
  assert.equal(filenameOnly.response.status, 200);
  assert.deepEqual(service.lookups.at(-1), { filename: 'Artist - Song.cdg' });

  const artistOnly = await getJson<LookupResult>('/api/tracked/lookup?artist=Queen');
  assert.equal(artistOnly.response.status, 200);
  assert.deepEqual(service.lookups.at(-1), { artist: 'Queen' });

  for (const path of ['/api/tracked/lookup', '/api/tracked/lookup?artist=', '/api/tracked/lookup?artist=&title=']) {
    const { response, json } = await getJson(path);
    assert.equal(response.status, 400, path);
    assert.equal(typeof json['error'], 'string', path);
  }
});

it('GET /api/tracked/original-names returns the provider feed', async () => {
  const { response, json } = await getJson<OriginalNamesResponse>('/api/tracked/original-names');

  assert.equal(response.status, 200);
  assert.equal(service.originalNamesCalls, 1);
  assert.deepEqual(json, originalNames);
});

it('POST /api/rescan returns 202 when a scan starts', async () => {
  const { response, json } = await postJson<RescanTriggerResult>('/api/rescan');

  assert.equal(response.status, 202);
  assert.equal(service.rescanCalls, 1);
  assert.deepEqual(json, { started: true, reason: null });
});

it('POST /api/rescan returns 409 when a scan is already running', async () => {
  service.rescanStarted = false;
  try {
    const { response, json } = await postJson('/api/rescan');

    assert.equal(response.status, 409);
    assert.equal(json['started'], false);
    assert.equal(json['reason'], 'already-running');
    assert.equal(json['error'], 'scan already running');
  } finally {
    service.rescanStarted = true;
  }
});

it('GET /api/reports/renames applies the default limit and forwards an explicit one', async () => {
  const defaultLimit = await getJson<{ renames: RenameEventRecord[] }>('/api/reports/renames');
  assert.equal(defaultLimit.response.status, 200);
  assert.equal(service.renameLimitCalls.at(-1), 100);
  assert.deepEqual(defaultLimit.json.renames, [renameEvent]);

  const explicitLimit = await getJson<{ renames: RenameEventRecord[] }>('/api/reports/renames?limit=5');
  assert.equal(explicitLimit.response.status, 200);
  assert.equal(service.renameLimitCalls.at(-1), 5);

  // A blank limit means "use the default" rather than an error.
  const blankLimit = await getJson('/api/reports/renames?limit=');
  assert.equal(blankLimit.response.status, 200);
  assert.equal(service.renameLimitCalls.at(-1), 100);
});

it('GET /api/reports/renames rejects invalid limits', async () => {
  for (const badLimit of ['0', '-5', 'abc', '1.5', '1001']) {
    const { response, json } = await getJson(`/api/reports/renames?limit=${encodeURIComponent(badLimit)}`);
    assert.equal(response.status, 400, `limit=${badLimit}`);
    assert.equal(typeof json['error'], 'string', `limit=${badLimit}`);
  }
});

it('GET /api/reports/conflicts and /incomplete return the report results', async () => {
  const conflicts = await getJson<ReportResult>('/api/reports/conflicts');
  assert.equal(conflicts.response.status, 200);
  assert.equal(service.conflictsCalls, 1);
  assert.deepEqual(conflicts.json, conflictReport);

  const incomplete = await getJson<ReportResult>('/api/reports/incomplete');
  assert.equal(incomplete.response.status, 200);
  assert.equal(service.incompleteCalls, 1);
  assert.deepEqual(incomplete.json, incompleteReport);
});

it('returns a JSON 400 for a malformed JSON request body', async () => {
  const rescanCallsBefore = service.rescanCalls;
  const response = await requestAt(baseUrl, 'POST', '/api/rescan', {
    body: '{not json',
    headers: { 'content-type': 'application/json' },
  });

  assert.equal(response.status, 400);
  assert.match(String(response.headers['content-type'] ?? ''), /application\/json/);
  const json = JSON.parse(response.body) as Record<string, unknown>;
  assert.equal(typeof json['error'], 'string');
  assert.equal(service.rescanCalls, rescanCallsBefore, 'the route must not run for an unparsable body');
});

it('returns a JSON 404 for unknown routes', async () => {
  for (const path of ['/api/does-not-exist', '/nope']) {
    const { response, json } = await getJson(path);
    assert.equal(response.status, 404, path);
    assert.deepEqual(json, { error: 'not found' });
  }
});

it('returns a JSON 500 (without leaking the error) when the service throws', async () => {
  service.failNext = new Error('repository exploded');

  const failed = await getJson('/api/reports/conflicts');
  assert.equal(failed.response.status, 500);
  assert.deepEqual(failed.json, { error: 'internal server error' });

  // The next request works again: the failure was a one-off.
  const recovered = await getJson<ReportResult>('/api/reports/conflicts');
  assert.equal(recovered.response.status, 200);
  assert.deepEqual(recovered.json, conflictReport);
});

it('close() stops the HTTP server, is idempotent and leaves the service alone', async () => {
  const extraService = new FakeTrackerService();
  const extra = createApiServer({ service: extraService, config, logger: silentLogger });
  const server = await extra.start(0, '127.0.0.1');
  const extraUrl = `http://127.0.0.1:${portOf(server)}`;

  assert.equal((await requestAt(extraUrl, 'GET', '/health')).status, 200);

  await extra.close();
  await extra.close(); // idempotent

  assert.equal(extraService.closeCalls, 0, 'the injected service lifecycle belongs to the composition root');
  await assert.rejects(requestAt(extraUrl, 'GET', '/health'));
});
