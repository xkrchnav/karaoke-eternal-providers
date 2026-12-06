/**
 * Pair matching: turns a flat list of discovered media files into logical media
 * units and scan issues.
 *
 * Bucketing key: `(directory, lowercased base name)`. Case-insensitive base-name
 * comparison is required because the tracker must not assume a case-sensitive
 * filesystem (`.mp3`/`.CDG` still form one pair), but the directory must match
 * exactly: an audio file in `Disc 1/` and a sidecar in `Disc 2/` never pair
 * (the scanner logs a warning for that situation).
 *
 * Per bucket:
 *
 * - more than one audio file or more than one sidecar file → `conflict`
 *   (e.g. `song.mp3` + `song.ogg` + `song.cdg`, which is ambiguous);
 * - one audio + one sidecar → complete pair;
 * - only an audio or only a sidecar → `incomplete`;
 * - single-file extensions are independent of pair files, so a bucket may yield
 *   both a pair unit and single-file units (e.g. a video next to a `.mp3`+`.cdg`
 *   copy) and several single-file extensions yield several units.
 *
 * The module is pure: no filesystem access, deterministic output order. The
 * caller (scanner.ts) owns walk, fingerprints, issue logging and the final
 * `ScannedUnit`/`ScannedIssue` construction; files are returned by reference so
 * the scanner can reuse its fingerprinted `ScannedFile` objects.
 */

import type { FileRole } from '../types.js';

import {
  classifyExtension,
  compareDeterministic,
  getBaseName,
  getFileExtension,
  relativeDirName,
} from './pathUtils.js';

/** The subset of a discovered file this module needs (structurally a `ScannedFile`). */
export interface MediaCandidateFile {
  /** Normalized relative POSIX path. */
  relPath: string;
  /** Absolute path; not used for matching, carried for diagnostics. */
  absPath: string;
  /** Basename including the extension. */
  filename: string;
  sizeBytes: number;
  mtimeSec: number;
}

/** Extension lists needed to classify candidates (structurally a `ScannerConfig`). */
export interface PairingConfig {
  singleFileExts: readonly string[];
  pairedAudioExts: readonly string[];
  pairedSidecarExts: readonly string[];
}

/** One file inside an incomplete/conflicting bucket, with the role it would have had. */
export interface MatchedIssueFile<TFile extends MediaCandidateFile> {
  role: FileRole;
  file: TFile;
}

/** A complete single-file unit. */
export interface MatchedSingleUnit<TFile extends MediaCandidateFile> {
  kind: 'single';
  dirRelPath: string;
  baseNameLower: string;
  file: TFile;
}

/** A complete audio + sidecar pair. */
export interface MatchedPairUnit<TFile extends MediaCandidateFile> {
  kind: 'pair';
  dirRelPath: string;
  baseNameLower: string;
  audio: TFile;
  sidecar: TFile;
}

/** A bucket that could not form a complete unit, with all files that belong to it. */
export interface MatchedIssue<TFile extends MediaCandidateFile> {
  kind: 'incomplete' | 'conflict';
  dirRelPath: string;
  baseNameLower: string;
  files: MatchedIssueFile<TFile>[];
  /** Human-readable explanation suitable for a scan issue detail field. */
  detail: string;
}

/** Result of classifying one bucket. */
export type MatchedUnit<TFile extends MediaCandidateFile = MediaCandidateFile> =
  | MatchedSingleUnit<TFile>
  | MatchedPairUnit<TFile>
  | MatchedIssue<TFile>;

interface Bucket<TFile extends MediaCandidateFile> {
  dirRelPath: string;
  baseNameLower: string;
  singles: TFile[];
  audios: TFile[];
  sidecars: TFile[];
}

/** Deterministic kind ordering for results sharing directory + base name. */
const KIND_ORDER: Record<MatchedUnit<MediaCandidateFile>['kind'], number> = {
  single: 0,
  pair: 1,
  incomplete: 2,
  conflict: 3,
};

function formatList(values: readonly string[]): string {
  return values.length === 0 ? 'no extensions configured' : `expected one of: ${values.join(', ')}`;
}

function sortByRelPath<TFile extends MediaCandidateFile>(files: TFile[]): TFile[] {
  return files.sort((a, b) => compareDeterministic(a.relPath, b.relPath));
}

function conflictDetail<TFile extends MediaCandidateFile>(bucket: Bucket<TFile>): string {
  const descriptions: string[] = [];

  if (bucket.audios.length > 1) {
    descriptions.push(`${bucket.audios.length} audio files (${bucket.audios.map((file) => file.filename).join(', ')})`);
  }
  if (bucket.sidecars.length > 1) {
    descriptions.push(
      `${bucket.sidecars.length} sidecar files (${bucket.sidecars.map((file) => file.filename).join(', ')})`,
    );
  }

  if (bucket.audios.length > 1 && bucket.sidecars.length === 1) {
    const sidecar = bucket.sidecars[0];
    const owners = `${bucket.audios.length} audio files (${bucket.audios.map((file) => file.filename).join(', ')})`;
    return sidecar === undefined ? owners : `${owners} share one sidecar file (${sidecar.filename})`;
  }

  if (bucket.sidecars.length > 1 && bucket.audios.length === 1) {
    const audio = bucket.audios[0];
    const owned = bucket.sidecars
      .map((file) => file.filename)
      .join(', ');
    const sidecars = `${bucket.sidecars.length} sidecar files (${owned})`;
    return audio === undefined ? sidecars : `${sidecars} share one audio file (${audio.filename})`;
  }

  return `${descriptions.join(' and ')} share the base name "${bucket.baseNameLower}"`;
}

/**
 * Classifies discovered files into complete units and issues.
 *
 * Candidates whose extension is not configured are ignored defensively (the
 * scanner filters them out before this call and counts them separately).
 * Results are sorted by directory, lowercased base name, kind and primary path
 * so repeated scans produce identical ordering regardless of readdir order.
 */
export function matchMediaUnits<TFile extends MediaCandidateFile>(
  files: readonly TFile[],
  config: PairingConfig,
): MatchedUnit<TFile>[] {
  const buckets = new Map<string, Bucket<TFile>>();

  for (const file of files) {
    const extension = getFileExtension(file.filename);
    const extensionKind = classifyExtension(extension, config);
    if (extensionKind === 'unsupported') continue;

    const dirRelPath = relativeDirName(file.relPath);
    const baseNameLower = getBaseName(file.filename).toLowerCase();
    const bucketKey = `${dirRelPath}\u0000${baseNameLower}`;

    let bucket = buckets.get(bucketKey);
    if (bucket === undefined) {
      bucket = { dirRelPath, baseNameLower, singles: [], audios: [], sidecars: [] };
      buckets.set(bucketKey, bucket);
    }

    if (extensionKind === 'single') bucket.singles.push(file);
    else if (extensionKind === 'paired-audio') bucket.audios.push(file);
    else bucket.sidecars.push(file);
  }

  const results: MatchedUnit<TFile>[] = [];

  for (const bucket of buckets.values()) {
    sortByRelPath(bucket.singles);
    sortByRelPath(bucket.audios);
    sortByRelPath(bucket.sidecars);

    if (bucket.audios.length > 1 || bucket.sidecars.length > 1) {
      const issueFiles: MatchedIssueFile<TFile>[] = [
        ...bucket.audios.map((file) => ({ role: 'audio' as const, file })),
        ...bucket.sidecars.map((file) => ({ role: 'sidecar' as const, file })),
      ];
      results.push({
        kind: 'conflict',
        dirRelPath: bucket.dirRelPath,
        baseNameLower: bucket.baseNameLower,
        files: issueFiles,
        detail: conflictDetail(bucket),
      });
    } else if (bucket.audios.length === 1 && bucket.sidecars.length === 1) {
      const audio = bucket.audios[0];
      const sidecar = bucket.sidecars[0];
      if (audio === undefined || sidecar === undefined) continue; // unreachable, keeps TS honest
      results.push({
        kind: 'pair',
        dirRelPath: bucket.dirRelPath,
        baseNameLower: bucket.baseNameLower,
        audio,
        sidecar,
      });
    } else if (bucket.audios.length === 1) {
      const audio = bucket.audios[0];
      if (audio === undefined) continue;
      results.push({
        kind: 'incomplete',
        dirRelPath: bucket.dirRelPath,
        baseNameLower: bucket.baseNameLower,
        files: [{ role: 'audio', file: audio }],
        detail: `audio file "${audio.filename}" has no matching sidecar file in the same directory (${formatList(
          config.pairedSidecarExts,
        )})`,
      });
    } else if (bucket.sidecars.length === 1) {
      const sidecar = bucket.sidecars[0];
      if (sidecar === undefined) continue;
      results.push({
        kind: 'incomplete',
        dirRelPath: bucket.dirRelPath,
        baseNameLower: bucket.baseNameLower,
        files: [{ role: 'sidecar', file: sidecar }],
        detail: `sidecar file "${sidecar.filename}" has no matching audio file in the same directory (${formatList(
          config.pairedAudioExts,
        )})`,
      });
    }

    for (const file of bucket.singles) {
      results.push({
        kind: 'single',
        dirRelPath: bucket.dirRelPath,
        baseNameLower: bucket.baseNameLower,
        file,
      });
    }
  }

  results.sort((a, b) => {
    const byDirectory = compareDeterministic(a.dirRelPath, b.dirRelPath);
    if (byDirectory !== 0) return byDirectory;

    const byBaseName = compareDeterministic(a.baseNameLower, b.baseNameLower);
    if (byBaseName !== 0) return byBaseName;

    const byKind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (byKind !== 0) return byKind;

    return compareDeterministic(primaryRelPath(a), primaryRelPath(b));
  });

  return results;
}

/** The relPath that identifies a result's primary file (audio for pairs). */
function primaryRelPath(result: MatchedUnit<MediaCandidateFile>): string {
  switch (result.kind) {
    case 'single':
      return result.file.relPath;
    case 'pair':
      return result.audio.relPath;
    case 'incomplete':
    case 'conflict': {
      const first = result.files[0];
      return first === undefined ? '' : first.file.relPath;
    }
  }
}
