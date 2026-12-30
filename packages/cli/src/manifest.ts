import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  ManifestParseError,
  U64_MAX,
  parseManifest,
  type CycleId,
  type Manifest,
} from '@splitstream/sdk';

import { MANIFEST_DIRECTORY } from './config.js';
import { parseRepoSlug } from './contributions.js';
import { cycleIdFromBigInt, compareCycleIds } from './cycleId.js';

/**
 * Where a manifest search failed. Lets callers distinguish "the manifest the
 * user explicitly asked for could not be read/fetched" from "no manifest
 * happened to be lying around locally", instead of collapsing every failure
 * into the same message.
 */
export type ManifestNotFoundSource =
  /** An explicit `--manifest <path>` could not be read. */
  | 'explicit-manifest'
  /** A local checkout passed via `--repo <dir>` has no such manifest. */
  | 'local-repo'
  /** Fetching `manifests/cycle-<id>.json` from a remote `--repo owner/name` failed. */
  | 'remote-repo'
  /** Ordinary local discovery in the working directory found nothing. */
  | 'local-discovery';

/** Raised when a cycle manifest cannot be located. */
export class ManifestNotFoundError extends Error {
  /** Which lookup failed; see {@link ManifestNotFoundSource}. */
  readonly source: ManifestNotFoundSource;

  constructor(message: string, source: ManifestNotFoundSource = 'local-discovery') {
    super(message);
    this.name = 'ManifestNotFoundError';
    this.source = source;
  }
}

/** Raised when a remote manifest fetch does not finish before its timeout. */
export class ManifestFetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestFetchTimeoutError';
  }
}

/** Raised when a remote manifest response exceeds the allowed size. */
export class ManifestTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestTooLargeError';
  }
}

/** Default time to wait for a remote manifest response, in milliseconds. */
export const DEFAULT_MANIFEST_FETCH_TIMEOUT_MS = 15_000;

/** Default maximum size of a remote manifest response, in bytes (2 MiB). */
export const DEFAULT_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

/** Minimal byte-stream reader used to bound remote response reads. */
export interface ManifestBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<void> | void;
}

/** Minimal response shape for a remote manifest fetch. */
export interface ManifestFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
  body?: { getReader(): ManifestBodyReader } | null;
}

/** Minimal text-fetch shape, injectable for tests. */
export type FetchTextLike = (
  url: string,
  init?: { headers?: Record<string, string>; redirect?: 'error'; signal?: AbortSignal },
) => Promise<ManifestFetchResponse>;

export interface LoadManifestOptions {
  /** Required unless an explicit manifest file path is supplied. */
  cycleId?: CycleId;
  /** Explicit path to a manifest JSON file. */
  manifestPath?: string;
  /** `owner/name` for a remote repository, or a local directory of a checkout. */
  repo?: string;
  /** Git ref to read from on a remote repository. */
  gitRef?: string;
  fetchImpl?: FetchTextLike;
  /** Milliseconds to wait for a remote manifest fetch before aborting (default 15_000). */
  fetchTimeoutMs?: number;
  /** Maximum size in bytes accepted for a remote manifest response (default 2 MiB). */
  maxManifestBytes?: number;
  /** Optional GitHub token with contents-read access for private manifests. */
  githubToken?: string;
}

export interface LoadedManifest {
  readonly manifest: Manifest;
  /** Where the manifest came from, for display. */
  readonly source: string;
  /** Raw JSON text, so the file can be copied verbatim. */
  readonly json: string;
}

/**
 * Cycle ids that have a manifest in `manifests/` of the given directory,
 * ascending. Lets `status` anchor on the most recent posted cycle without
 * needing a contract call to discover it.
 */
export function discoverManifestCycleIds(cwd: string = process.cwd()): CycleId[] {
  const directory = join(cwd, MANIFEST_DIRECTORY);
  try {
    const ids = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => /^cycle-(\d+)\.json$/.exec(entry.name)?.[1] ?? /^(\d+)\.json$/.exec(entry.name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map((value) => BigInt(value))
      .filter((value) => value <= U64_MAX);
    return [...new Set(ids)].sort(compareCycleIds).map(cycleIdFromBigInt);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

/** Local filenames checked when no `--manifest` or `--repo` is given. */
export function candidateLocalPaths(cycleId: CycleId, cwd: string = process.cwd()): string[] {
  return [
    join(cwd, MANIFEST_DIRECTORY, `cycle-${cycleId}.json`),
    join(cwd, MANIFEST_DIRECTORY, `${cycleId}.json`),
    join(cwd, `cycle-${cycleId}.json`),
  ];
}

function readAndParse(
  path: string,
  expectedCycleId?: CycleId,
  notFoundSource: ManifestNotFoundSource = 'local-discovery',
): LoadedManifest {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      const message =
        notFoundSource === 'explicit-manifest'
          ? `could not read the manifest at ${path}: ${reason}`
          : `no manifest found at ${path}: ${reason}`;
      throw new ManifestNotFoundError(message, notFoundSource);
    }
    throw new Error(`could not read the manifest at ${displayPath(path)}: ${reason}`);
  }
  return { manifest: parseOrExplain(json, displayPath(path), expectedCycleId), source: resolve(path), json };
}

function parseOrExplain(json: string, source: string, expectedCycleId?: CycleId): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new ManifestParseError(
      `the manifest at ${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let manifest: Manifest;
  try {
    manifest = parseManifest(raw);
  } catch (error) {
    if (error instanceof ManifestParseError) {
      throw new ManifestParseError(`${source}: ${error.message}`);
    }
    throw error;
  }
  if (expectedCycleId !== undefined && compareCycleIds(manifest.cycleId, expectedCycleId) !== 0) {
    throw new ManifestParseError(
      `${source}: manifest cycleId is ${manifest.cycleId}, expected ${expectedCycleId}`,
    );
  }
  return manifest;
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function displayPath(path: string): string {
  return path.replace(/\\/g, '/');
}

function localRepoManifest(repo: string, cycleId: CycleId): LoadedManifest | null {
  for (const candidate of candidateLocalPaths(cycleId, repo)) {
    if (existsSync(candidate)) return readAndParse(candidate, cycleId, 'local-repo');
  }
  return null;
}

function tooLargeError(url: string, bytes: number, maxBytes: number): ManifestTooLargeError {
  return new ManifestTooLargeError(
    `the manifest at ${url} is too large: ${bytes} bytes exceeds the limit of ${maxBytes} bytes. ` +
      'Check --repo and --ref, or pass --manifest <path> for a local file.',
  );
}

/**
 * Reads a remote response body without ever holding more than `maxBytes` of it.
 * Uses `content-length` when present, a streaming reader when available, and
 * falls back to `text()` with a byte-length check for simpler fetch stubs.
 */
async function readRemoteManifestText(
  response: ManifestFetchResponse,
  url: string,
  maxBytes: number,
): Promise<string> {
  const declared = response.headers?.get('content-length');
  if (declared !== undefined && declared !== null && declared.trim() !== '') {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw tooLargeError(url, declaredBytes, maxBytes);
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel?.();
          } catch {
            // Best-effort cancellation; the size error is what matters.
          }
          throw tooLargeError(url, total, maxBytes);
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return chunks.join('');
    } catch (error) {
      if (error instanceof ManifestTooLargeError) throw error;
      throw error;
    }
  }

  const text = await response.text();
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxBytes) {
    throw tooLargeError(url, bytes, maxBytes);
  }
  return text;
}

/**
 * Loads a cycle manifest, in this order of preference:
 *
 * 1. an explicit `--manifest <path>`
 * 2. the `manifests/` directory of a local checkout passed via `--repo`
 * 3. `manifests/cycle-<id>.json` at the ref passed via `--repo` on GitHub
 * 4. `manifests/cycle-<id>.json` in the current working directory
 */
export async function loadManifest(options: LoadManifestOptions): Promise<LoadedManifest> {
  const { cycleId } = options;

  if (options.manifestPath) {
    try {
      return readAndParse(options.manifestPath, cycleId, 'explicit-manifest');
    } catch (error) {
      if (error instanceof ManifestNotFoundError) {
        throw new ManifestNotFoundError(error.message, 'explicit-manifest');
      }
      throw error;
    }
  }

  if (cycleId === undefined) {
    throw new ManifestNotFoundError(
      'a cycle id is required when locating a manifest without an explicit path',
    );
  }

  if (options.repo && isDirectory(options.repo)) {
    const found = localRepoManifest(options.repo, cycleId);
    if (found) return found;
    throw new ManifestNotFoundError(
      `no cycle-${cycleId}.json found under ${join(options.repo, MANIFEST_DIRECTORY)}`,
      'local-repo',
    );
  }

  if (options.repo && existsSync(options.repo)) {
    throw new Error(
      `--repo must be a directory or an "owner/name" slug, received the file "${displayPath(options.repo)}". ` +
        'Pass a manifest file with --manifest <path> instead.',
    );
  }

  if (options.repo) {
    const repo = parseRepoSlug(options.repo);
    if (!repo) {
      throw new Error(
        `--repo must look like "owner/name" or be an existing local checkout, received "${options.repo}"`,
      );
    }
    const ref = options.gitRef ?? 'main';
    const token = options.githubToken;
    const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_MANIFEST_FETCH_TIMEOUT_MS;
    if (!Number.isFinite(fetchTimeoutMs) || fetchTimeoutMs <= 0) {
      throw new Error(
        `invalid fetch timeout of ${fetchTimeoutMs}ms: expected a positive number of milliseconds`,
      );
    }
    const maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    if (!Number.isInteger(maxManifestBytes) || maxManifestBytes <= 0) {
      throw new Error(
        `invalid maxManifestBytes value of ${maxManifestBytes}: expected a positive integer number of bytes`,
      );
    }
    const url = token
      ? `https://api.github.com/repos/${repo}/contents/${MANIFEST_DIRECTORY}/cycle-${cycleId}.json?ref=${encodeURIComponent(ref)}`
      : `https://raw.githubusercontent.com/${repo}/${ref}/${MANIFEST_DIRECTORY}/cycle-${cycleId}.json`;
    const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchTextLike);
    if (typeof fetchImpl !== 'function') {
      throw new Error('no fetch implementation available; pass --manifest <path> instead');
    }
    // Abort the request and the body read together so a stalled connection
    // cannot hang the command forever.
    const controller = new AbortController();
    let timedOut = false;
    const timeoutError = (): ManifestFetchTimeoutError =>
      new ManifestFetchTimeoutError(
        `timed out after ${fetchTimeoutMs}ms while fetching the manifest from ${url}. ` +
          'Check your network connection and retry, or pass --manifest <path> to use a local file.',
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(timeoutError());
      }, fetchTimeoutMs);
    });
    const attempt = (async (): Promise<string> => {
      let response: Awaited<ReturnType<FetchTextLike>>;
      try {
        response = token
          ? await fetchImpl(url, {
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github.raw+json',
                'X-GitHub-Api-Version': '2022-11-28',
              },
              redirect: 'error',
              signal: controller.signal,
            })
          : await fetchImpl(url, { signal: controller.signal });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new ManifestNotFoundError(
          `could not reach GitHub for ${url}: ${token ? detail.split(token).join('[REDACTED]') : detail}`,
          'remote-repo',
        );
      }
      if (!response.ok) {
        throw new ManifestNotFoundError(
          `GitHub returned HTTP ${response.status} for ${url}. Check --repo and --ref, or pass --manifest <path>.` +
            ([401, 403, 404].includes(response.status)
              ? ' Private repositories require a GITHUB_TOKEN with Contents: read access.'
              : ''),
          'remote-repo',
        );
      }
      // The body can only be read once: keep the text and hand the same string to
      // both the parser and the caller (a second `response.text()` rejects with
      // "Body is unusable").
      try {
        return await readRemoteManifestText(response, url, maxManifestBytes);
      } catch (error) {
        if (error instanceof ManifestTooLargeError) throw error;
        throw new Error(
          `could not read the manifest at ${url}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
    let json: string;
    try {
      json = await Promise.race([attempt, timeout]);
    } catch (error) {
      // Normalise the AbortError a fetch implementation may throw after abort.
      if (timedOut) throw timeoutError();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return { manifest: parseOrExplain(json, url, cycleId), source: url, json };
  }

  for (const candidate of candidateLocalPaths(cycleId)) {
    if (existsSync(candidate)) return readAndParse(candidate, cycleId);
  }

  throw new ManifestNotFoundError(
    `no manifest for cycle ${cycleId} found. Looked in ${candidateLocalPaths(cycleId).map(displayPath).join(', ')}. ` +
      'Pass --manifest <path>, or --repo owner/name to fetch it from the repository.',
    'local-discovery',
  );
}
