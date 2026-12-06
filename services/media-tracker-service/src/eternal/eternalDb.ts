/**
 * Karaoke Eternal database connection and `EternalReconciler` implementation.
 *
 * Uses only the Node built-in `node:sqlite` module (no native dependency), the
 * same driver Karaoke Eternal itself uses.
 *
 * Structural dry-run safety: when `writeEnabled` is false the database is opened
 * with `readOnly: true` and `PRAGMA query_only = ON`, so a dry-run process
 * physically cannot modify `database.sqlite3` — the write gate is not just an
 * `if` in the orchestration layer. `applyPlan` additionally refuses to run when
 * writes are disabled.
 *
 * The database file is `database.sqlite3` (the name Karaoke Eternal 2.x creates,
 * confirmed from a real installation); it lives inside the directory configured
 * as `ETERNAL_DB_DIR`. If it is missing or is not a readable Eternal schema the
 * reconciler reports `available: false` and every lookup returns `[]`, letting
 * the rest of the service keep running.
 *
 * SQLite in WAL mode may create/refresh `-wal`/`-shm` side files in the database
 * directory even for a read-only connection; that is why the whole directory is
 * mounted, not just the database file. The database file itself is never written
 * in read-only mode.
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Logger } from '../logger.js';
import type {
  EternalApplyResult,
  EternalChangePlan,
  EternalMediaRecord,
  EternalMetadataRenameInput,
  EternalPlanResult,
  EternalReconciler,
  EternalRenameInput,
} from '../types.js';
import {
  applyPlan as applyEternalPlan,
  findMediaByRelPath as findMedia,
  planMetadataRename as planMetadata,
  planPathRename as planPath,
  type EternalDbAccess,
  type EternalSqlParam,
} from './reconciliation.js';

export interface OpenEternalReconcilerOptions {
  /** Directory containing `database.sqlite3` (and its `-wal`/`-shm` side files). */
  dbDir: string;
  /** Database file name inside `dbDir`; a real installation uses `database.sqlite3`. */
  dbFile: string;
  /** Open read-write and allow `applyPlan`. Must be false in dry-run mode. */
  writeEnabled: boolean;
  logger?: Logger;
  /** `PRAGMA busy_timeout` in milliseconds for the connection. Default: 5000. */
  busyTimeoutMs?: number;
  /**
   * Backoff delays (ms) between bounded retries when SQLite reports
   * `SQLITE_BUSY`/`SQLITE_LOCKED`. Default: `[100, 250, 500]` (4 attempts).
   */
  busyRetryDelaysMs?: readonly number[];
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_BUSY_RETRY_DELAYS_MS: readonly number[] = [100, 250, 500];

/** Fails the open when the file cannot possibly be a Karaoke Eternal database. */
const SCHEMA_PROBE_SQL = 'SELECT "mediaId" FROM "media" LIMIT 1';

class EternalReconcilerImpl implements EternalReconciler, EternalDbAccess {
  readonly logger: Logger | undefined;
  readonly busyRetryDelaysMs: readonly number[];
  private readonly writeEnabledFlag: boolean;
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(options: OpenEternalReconcilerOptions) {
    this.writeEnabledFlag = options.writeEnabled;
    this.logger = options.logger;
    this.busyRetryDelaysMs = [...(options.busyRetryDelaysMs ?? DEFAULT_BUSY_RETRY_DELAYS_MS)];

    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(`busyTimeoutMs must be a non-negative integer, got ${String(busyTimeoutMs)}`);
    }
    for (const delay of this.busyRetryDelaysMs) {
      if (!Number.isInteger(delay) || delay < 0) {
        throw new Error(`busyRetryDelaysMs entries must be non-negative integers, got ${String(delay)}`);
      }
    }

    this.dbPath = path.join(options.dbDir, options.dbFile);
    this.db = this.openReadable(busyTimeoutMs, options.writeEnabled);
  }

  private openReadable(busyTimeoutMs: number, writeEnabled: boolean): DatabaseSync | null {
    // Never let node:sqlite create a database file: a wrong ETERNAL_DB_DIR must
    // not silently produce an empty one. `readOnly` open also fails on a missing
    // file, but a write-enabled open would create it, so check first.
    try {
      const stats = statSync(this.dbPath);
      if (!stats.isFile()) {
        this.logger?.warn('Karaoke Eternal database path is not a regular file; reconciliation disabled', {
          path: this.dbPath,
        });
        return null;
      }
    } catch (error) {
      this.logger?.warn('Karaoke Eternal database file not found; reconciliation disabled', {
        path: this.dbPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: !writeEnabled });
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      if (!writeEnabled) db.exec('PRAGMA query_only = ON');
      // Prove that this really is a Karaoke Eternal database (and not, e.g., an
      // empty file created by a mistaken Docker bind mount).
      db.prepare(SCHEMA_PROBE_SQL).get();
      this.logger?.info('opened Karaoke Eternal database', {
        path: this.dbPath,
        readOnly: !writeEnabled,
        busyTimeoutMs,
      });
      return db;
    } catch (error) {
      try {
        db?.close();
      } catch {
        // nothing to do: the handle is unusable anyway
      }
      this.logger?.warn('Karaoke Eternal database is unreadable or has an unexpected schema; reconciliation disabled', {
        path: this.dbPath,
        readOnly: !writeEnabled,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  get available(): boolean {
    return this.db !== null && !this.closed;
  }

  get writeEnabled(): boolean {
    return this.writeEnabledFlag;
  }

  get inTransaction(): boolean {
    return this.db !== null && !this.closed && this.db.isTransaction;
  }

  findMediaByRelPath(relPath: string): EternalMediaRecord[] {
    if (!this.available) return [];
    try {
      return findMedia(this, relPath);
    } catch (error) {
      this.logger?.error('Karaoke Eternal lookup failed', {
        relPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  planPathRename(media: EternalMediaRecord, input: EternalRenameInput): EternalChangePlan {
    return planPath(media, input);
  }

  planMetadataRename(media: EternalMediaRecord, input: EternalMetadataRenameInput): EternalPlanResult {
    return planMetadata(this, media, input);
  }

  async applyPlan(plan: EternalChangePlan): Promise<EternalApplyResult> {
    return applyEternalPlan(this, plan);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const db = this.db;
    this.db = null;
    if (!db) return;
    try {
      db.close();
      this.logger?.debug('closed Karaoke Eternal database', { path: this.dbPath });
    } catch (error) {
      this.logger?.warn('closing the Karaoke Eternal database failed', {
        path: this.dbPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  all<T>(sql: string, params: readonly EternalSqlParam[] = []): T[] {
    return this.requireDb().prepare(sql).all(...params) as T[];
  }

  get<T>(sql: string, params: readonly EternalSqlParam[] = []): T | undefined {
    return this.requireDb().prepare(sql).get(...params) as T | undefined;
  }

  run(sql: string, params: readonly EternalSqlParam[] = []): { changes: number } {
    const result = this.requireDb().prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  exec(sql: string): void {
    this.requireDb().exec(sql);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  private requireDb(): DatabaseSync {
    if (this.db === null || this.closed) {
      throw new Error('Karaoke Eternal database is not open');
    }
    return this.db;
  }
}

/**
 * Opens the Karaoke Eternal database and returns a reconciler for it.
 *
 * When `writeEnabled` is false (dry-run / write gate closed) the database is
 * opened read-only; when it is true the connection is writable and `applyPlan`
 * executes the transactional updates.
 *
 * A missing/unreadable database never throws: the returned reconciler has
 * `available === false`, `findMediaByRelPath` returns `[]` and `applyPlan`
 * returns an error result, so the service keeps working without Eternal.
 */
export function openEternalReconciler(options: OpenEternalReconcilerOptions): EternalReconciler {
  return new EternalReconcilerImpl(options);
}
