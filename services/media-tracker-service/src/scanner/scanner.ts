/**
 * `MediaRootScanner`: walks `MEDIA_ROOT`, fingerprints every supported media
 * file and classifies the result into logical units and scan issues.
 *
 * The scanner is deliberately database-free (see `src/types.ts`): it produces a
 * `ScanOutcome` from the filesystem only, so it can be unit-tested against temp
 * directories and the orchestration in `service.ts` stays the single place that
 * combines the scanner with the tracker DB and Karaoke Eternal.
 *
 * Behaviour summary:
 *
 * - Recursive walk of `MEDIA_ROOT`; symlinks are never followed (a symlinked
 *   file or directory is skipped) and non-regular files are ignored.
 * - Files whose extension is not configured are counted in
 *   `ScanOutcome.unsupportedFiles` and otherwise ignored.
 * - Every supported file is content-fingerprinted (`fingerprint.ts`); a file
 *   that cannot be read is logged and omitted, which safely makes its unit look
 *   absent for this scan (the service marks it missing; it never writes).
 * - Pair matching is delegated to `pairMatcher.ts`; incomplete/ambiguous buckets
 *   become issues and are never returned as units.
 * - Both units and issues are sorted deterministically (`relPath` based), so
 *   repeated scans over the same tree produce byte-identical outcomes.
 *
 * mtime is recorded (`mtimeSec`, floored to whole seconds like Eternal's
 * `dateUpdated`) but is never used for identity; fingerprints are.
 */

import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';

import type { Logger } from '../logger.js';
import type { MediaScanner, ScanOutcome, ScannedFile, ScannedIssue, ScannedUnit, ScannerConfig } from '../types.js';
import { hashFileFingerprint, pairUnitFingerprint, singleUnitFingerprint } from './fingerprint.js';
import { parseMediaFilename } from './mediaParser.js';
import { matchMediaUnits } from './pairMatcher.js';
import type { MatchedUnit, MediaCandidateFile } from './pairMatcher.js';
import {
  compareDeterministic,
  getBaseName,
  getFileExtension,
  isPairedAudioExtension,
  isPairedSidecarExtension,
  isSupportedExtension,
  relativeDirName,
  relativePathFromAbsolute,
} from './pathUtils.js';

/** How many files are fingerprinted concurrently (bounded open file handles). */
const FINGERPRINT_CONCURRENCY = 4;

interface WalkedMediaRoot {
  files: MediaCandidateFile[];
  unsupportedFiles: number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `worker` over `items` with at most `limit` promises in flight. Results
 * stay in input order, so concurrency never makes the scan non-deterministic.
 * `worker` must handle its own errors (a rejection would leave holes).
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const run = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;

      const item = items[index];
      if (item === undefined) return;
      results[index] = await worker(item, index);
    }
  };

  const workerCount = Math.min(Math.max(limit, 1), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => run()));

  return results;
}

function sortFilesByRelPath(files: ScannedFile[]): ScannedFile[] {
  return files.sort((a, b) => compareDeterministic(a.relPath, b.relPath));
}

function firstIssueRelPath(issue: ScannedIssue): string {
  const first = issue.files[0];
  return first === undefined ? '' : first.file.relPath;
}

/** Lowercase base name → set of relative directories that contain one of its files. */
type DirectoryIndex = Map<string, Set<string>>;

function addToDirectoryIndex(index: DirectoryIndex, baseNameLower: string, dirRelPath: string): void {
  let dirs = index.get(baseNameLower);
  if (dirs === undefined) {
    dirs = new Set();
    index.set(baseNameLower, dirs);
  }
  dirs.add(dirRelPath);
}

export class MediaRootScanner implements MediaScanner {
  private readonly config: ScannerConfig;
  private readonly logger: Logger;

  constructor(config: ScannerConfig, logger: Logger) {
    this.config = config;
    this.logger = logger;
  }

  /** Walks the media root once and returns the complete, sorted scan outcome. */
  async scan(): Promise<ScanOutcome> {
    const startedAt = Date.now();
    const rootAbs = path.resolve(this.config.mediaRoot);

    this.logger.debug('scanning media root', {
      mediaRoot: rootAbs,
      fingerprintChunkBytes: this.config.fingerprintChunkBytes,
      singleFileExts: this.config.singleFileExts,
      pairedAudioExts: this.config.pairedAudioExts,
      pairedSidecarExts: this.config.pairedSidecarExts,
    });

    const walked = await this.walkMediaRoot(rootAbs);
    const scannedFiles = await this.fingerprintFiles(walked.files);
    const matches = matchMediaUnits(scannedFiles, this.config);

    const units: ScannedUnit[] = [];
    const issues: ScannedIssue[] = [];

    for (const match of matches) {
      if (match.kind === 'single') {
        units.push(this.buildSingleUnit(match.file));
      } else if (match.kind === 'pair') {
        units.push(this.buildPairUnit(match.audio, match.sidecar));
      } else {
        issues.push(this.buildIssue(match));
        if (match.kind === 'conflict') {
          this.logger.warn('ambiguous media unit reported as conflict', {
            dir: match.dirRelPath,
            baseName: match.baseNameLower,
            detail: match.detail,
          });
        } else {
          this.logger.debug('incomplete media unit detected', {
            dir: match.dirRelPath,
            baseName: match.baseNameLower,
            detail: match.detail,
          });
        }
      }
    }

    units.sort((a, b) => compareDeterministic(a.primaryFile.relPath, b.primaryFile.relPath));
    issues.sort((a, b) => {
      const byDirectory = compareDeterministic(a.dirRelPath, b.dirRelPath);
      if (byDirectory !== 0) return byDirectory;
      const byBaseName = compareDeterministic(a.baseName, b.baseName);
      if (byBaseName !== 0) return byBaseName;
      return compareDeterministic(a.kind, b.kind) || compareDeterministic(firstIssueRelPath(a), firstIssueRelPath(b));
    });

    this.warnAboutSplitPairs(issues, scannedFiles);

    // Contract: supported files considered = complete-unit files + issue files.
    const filesSeen =
      units.reduce((total, unit) => total + unit.files.length, 0) +
      issues.reduce((total, issue) => total + issue.files.length, 0);

    this.logger.info('media root scan complete', {
      mediaRoot: rootAbs,
      units: units.length,
      pairs: units.filter((unit) => unit.mediaKind === 'pair').length,
      issues: issues.length,
      filesSeen,
      unsupportedFiles: walked.unsupportedFiles,
      durationMs: Date.now() - startedAt,
    });

    return { units, issues, filesSeen, unsupportedFiles: walked.unsupportedFiles };
  }

  /**
   * Iterative depth-first walk (no recursion, so a very deep library cannot blow
   * the stack). Directory entries are sorted before descending to keep logs and
   * diagnostics deterministic.
   */
  private async walkMediaRoot(rootAbs: string): Promise<WalkedMediaRoot> {
    const files: MediaCandidateFile[] = [];
    let unsupportedFiles = 0;
    const pendingDirs: string[] = [rootAbs];

    while (pendingDirs.length > 0) {
      const dirAbs = pendingDirs.pop();
      if (dirAbs === undefined) break;

      let entries: Dirent[];
      try {
        entries = await fs.readdir(dirAbs, { withFileTypes: true });
      } catch (error) {
        if (dirAbs === rootAbs) {
          // A missing/unreadable media root is a scan failure, not an empty
          // library: bubbling up keeps the service from marking everything missing.
          throw new Error(`cannot read MEDIA_ROOT "${rootAbs}": ${describeError(error)}`, { cause: error });
        }
        this.logger.warn('skipping unreadable media subdirectory', {
          dir: dirAbs,
          error: describeError(error),
        });
        continue;
      }

      entries.sort((a, b) => compareDeterministic(a.name, b.name));
      const childDirs: string[] = [];

      for (const entry of entries) {
        const absPath = path.join(dirAbs, entry.name);

        // Never follow symlinks (files or directories): they can loop, escape
        // the media root, or duplicate content under several paths.
        if (entry.isSymbolicLink()) {
          this.logger.debug('skipping symlink', { path: absPath });
          continue;
        }
        if (entry.isDirectory()) {
          childDirs.push(absPath);
          continue;
        }
        if (!entry.isFile()) {
          this.logger.debug('skipping non-regular filesystem entry', { path: absPath });
          continue;
        }

        const extension = getFileExtension(entry.name);
        if (!isSupportedExtension(extension, this.config)) {
          unsupportedFiles += 1;
          this.logger.debug('skipping file with unsupported extension', {
            path: absPath,
            extension,
          });
          continue;
        }

        let stats: Awaited<ReturnType<typeof fs.lstat>>;
        try {
          // lstat (not stat): a file replaced by a symlink between readdir and
          // this call must not be followed outside the media root.
          stats = await fs.lstat(absPath);
        } catch (error) {
          this.logger.warn('skipping media file whose metadata cannot be read', {
            path: absPath,
            error: describeError(error),
          });
          continue;
        }
        if (!stats.isFile()) continue;

        let relPath: string;
        try {
          relPath = relativePathFromAbsolute(rootAbs, absPath);
        } catch (error) {
          this.logger.warn('skipping media file outside MEDIA_ROOT', {
            path: absPath,
            error: describeError(error),
          });
          continue;
        }

        files.push({
          relPath,
          absPath,
          filename: entry.name,
          sizeBytes: stats.size,
          mtimeSec: Math.floor(stats.mtimeMs / 1000),
        });
      }

      // LIFO stack: push in reverse so directories are visited in sorted order.
      for (let index = childDirs.length - 1; index >= 0; index -= 1) {
        const childDir = childDirs[index];
        if (childDir !== undefined) pendingDirs.push(childDir);
      }
    }

    return { files, unsupportedFiles };
  }

  /**
   * Fingerprints every supported file. Unreadable files are logged and dropped:
   * a unit that loses one of its files becomes an issue (or disappears) for this
   * scan, which is safe because the service only ever writes for complete units.
   */
  private async fingerprintFiles(files: readonly MediaCandidateFile[]): Promise<ScannedFile[]> {
    const results = await mapWithConcurrency(files, FINGERPRINT_CONCURRENCY, async (file) => {
      try {
        const fingerprint = await hashFileFingerprint(file.absPath, this.config.fingerprintChunkBytes);
        return {
          relPath: file.relPath,
          absPath: file.absPath,
          filename: file.filename,
          extension: getFileExtension(file.filename),
          sizeBytes: file.sizeBytes,
          mtimeSec: file.mtimeSec,
          fingerprint,
        } satisfies ScannedFile;
      } catch (error) {
        this.logger.error('failed to fingerprint media file; skipping it for this scan', {
          relPath: file.relPath,
          error: describeError(error),
        });
        return null;
      }
    });

    return sortFilesByRelPath(results.filter((file): file is ScannedFile => file !== null));
  }

  private buildSingleUnit(file: ScannedFile): ScannedUnit {
    return {
      mediaKind: 'single',
      unitFingerprint: singleUnitFingerprint(file.fingerprint.fileHash),
      files: [{ role: 'single', file }],
      primaryFile: file,
      sidecarFile: null,
      parsed: parseMediaFilename(getBaseName(file.filename)),
      sizeBytesTotal: file.sizeBytes,
    };
  }

  private buildPairUnit(audio: ScannedFile, sidecar: ScannedFile): ScannedUnit {
    return {
      mediaKind: 'pair',
      unitFingerprint: pairUnitFingerprint(audio.fingerprint.fileHash, sidecar.fingerprint.fileHash),
      files: [
        { role: 'audio', file: audio },
        { role: 'sidecar', file: sidecar },
      ],
      primaryFile: audio,
      sidecarFile: sidecar,
      // Metadata always comes from the audio filename base name; the `.cdg`
      // name only identifies the sidecar (it may differ in case).
      parsed: parseMediaFilename(getBaseName(audio.filename)),
      sizeBytesTotal: audio.sizeBytes + sidecar.sizeBytes,
    };
  }

  private buildIssue(match: Extract<MatchedUnit<ScannedFile>, { kind: 'incomplete' | 'conflict' }>): ScannedIssue {
    return {
      kind: match.kind,
      dirRelPath: match.dirRelPath,
      // Contract: `ScannedIssue.baseName` is the lowercased shared base name.
      baseName: match.baseNameLower,
      files: match.files.map((entry) => ({ role: entry.role, file: entry.file })),
      detail: match.detail,
    };
  }

  /**
   * The brief asks for a warning when an audio file and its sidecar exist in
   * different directories: such a pair is never formed, but the operator should
   * know why the two files show up as incomplete units.
   */
  private warnAboutSplitPairs(issues: readonly ScannedIssue[], files: readonly ScannedFile[]): void {
    const audioDirsByBase: DirectoryIndex = new Map();
    const sidecarDirsByBase: DirectoryIndex = new Map();

    for (const file of files) {
      const baseNameLower = getBaseName(file.filename).toLowerCase();
      if (isPairedAudioExtension(file.extension, this.config)) {
        addToDirectoryIndex(audioDirsByBase, baseNameLower, relativeDirName(file.relPath));
      } else if (isPairedSidecarExtension(file.extension, this.config)) {
        addToDirectoryIndex(sidecarDirsByBase, baseNameLower, relativeDirName(file.relPath));
      }
    }

    for (const issue of issues) {
      if (issue.kind !== 'incomplete' || issue.files.length !== 1) continue;

      const onlyFile = issue.files[0];
      if (onlyFile === undefined || onlyFile.role === 'single') continue;

      const baseNameLower = getBaseName(onlyFile.file.filename).toLowerCase();
      const otherDirs =
        onlyFile.role === 'audio' ? sidecarDirsByBase.get(baseNameLower) : audioDirsByBase.get(baseNameLower);
      if (otherDirs === undefined) continue;

      const ownDir = relativeDirName(onlyFile.file.relPath);
      const elsewhere = [...otherDirs].filter((dir) => dir !== ownDir).sort(compareDeterministic);
      if (elsewhere.length === 0) continue;

      const missingRole = onlyFile.role === 'audio' ? 'sidecar' : 'audio';
      this.logger.warn(
        `audio and sidecar for the same song are in different directories; ${missingRole} will not be paired`,
        {
          baseName: baseNameLower,
          file: onlyFile.file.relPath,
          otherDirectories: elsewhere,
        },
      );
    }
  }
}
