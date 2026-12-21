import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ManifestParseError, parseManifest, type Manifest } from '@splitstream/sdk';

import { MANIFEST_DIRECTORY } from './config.js';

/** Raised when a cycle manifest cannot be located. */
export class ManifestNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestNotFoundError';
  }
}

/** Raised when a remote manifest response exceeds the allowed size. */
export class ManifestTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestTooLargeError';
  }
}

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
  init?: { headers: Record<string, string>; redirect: 'error' },
) => Promise<ManifestFetchResponse>;

export interface LoadManifestOptions {
  /** Required unless an explicit manifest file path is supplied. */
  cycleId?: number;
  /** Explicit path to a manifest JSON file. */
  manifestPath?: string;
  /** `owner/name` for a remote repository, or a local directory of a checkout. */
  repo?: string;
  /** Git ref to read from on a remote repository. */
  gitRef?: string;
  fetchImpl?: FetchTextLike;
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
export function discoverManifestCycleIds(cwd: string = process.cwd()): number[] {
  const directory = join(cwd, MANIFEST_DIRECTORY);
  try {
    const ids = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => /^cycle-(\d+)\.json$/.exec(entry.name)?.[1] ?? /^(\d+)\.json$/.exec(entry.name)?.[1])
      .filter((value): value is string => value !== undefined)
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isInteger(value));
    return [...new Set(ids)].sort((a, b) => a - b);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

/** Local filenames checked when no `--manifest` or `--repo` is given. */
export function candidateLocalPaths(cycleId: number, cwd: string = process.cwd()): string[] {
  return [
    join(cwd, MANIFEST_DIRECTORY, `cycle-${cycleId}.json`),
    join(cwd, MANIFEST_DIRECTORY, `${cycleId}.json`),
    join(cwd, `cycle-${cycleId}.json`),
  ];
}

function readAndParse(path: string): LoadedManifest {
  let json: string;
  try {
    json = readFileSync(path, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new ManifestNotFoundError(`no manifest found at ${path}: ${reason}`);
    }
    throw new Error(`could not read the manifest at ${path}: ${reason}`);
  }
  return { manifest: parseOrExplain(json, path), source: resolve(path), json };
}

function parseOrExplain(json: string, source: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    throw new ManifestParseError(
      `the manifest at ${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseManifest(raw);
  } catch (error) {
    if (error instanceof ManifestParseError) {
      throw new ManifestParseError(`${source}: ${error.message}`);
    }
    throw error;
  }
}

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function looksLikeLocalRepo(repo: string): boolean {
  return isDirectory(repo) || existsSync(repo);
}

function localRepoManifest(repo: string, cycleId: number): LoadedManifest | null {
  for (const candidate of candidateLocalPaths(cycleId, repo)) {
    if (existsSync(candidate)) return readAndParse(candidate);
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
    return readAndParse(options.manifestPath);
  }

  if (cycleId === undefined) {
    throw new ManifestNotFoundError(
      'a cycle id is required when locating a manifest without an explicit path',
    );
  }

  if (options.repo && looksLikeLocalRepo(options.repo)) {
    const found = localRepoManifest(options.repo, cycleId);
    if (found) return found;
    throw new ManifestNotFoundError(
      `no cycle-${cycleId}.json found under ${join(options.repo, MANIFEST_DIRECTORY)}`,
    );
  }

  if (options.repo) {
    const ref = options.gitRef ?? 'main';
    const token = options.githubToken;
    const maxManifestBytes = options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES;
    if (!Number.isInteger(maxManifestBytes) || maxManifestBytes <= 0) {
      throw new Error(
        `invalid maxManifestBytes value of ${maxManifestBytes}: expected a positive integer number of bytes`,
      );
    }
    const url = token
      ? `https://api.github.com/repos/${options.repo}/contents/${MANIFEST_DIRECTORY}/cycle-${cycleId}.json?ref=${encodeURIComponent(ref)}`
      : `https://raw.githubusercontent.com/${options.repo}/${ref}/${MANIFEST_DIRECTORY}/cycle-${cycleId}.json`;
    const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchTextLike);
    if (typeof fetchImpl !== 'function') {
      throw new Error('no fetch implementation available; pass --manifest <path> instead');
    }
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
          })
        : await fetchImpl(url);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `could not reach GitHub for ${url}: ${token ? detail.split(token).join('[REDACTED]') : detail}`,
      );
    }
    if (!response.ok) {
      throw new ManifestNotFoundError(
        `GitHub returned HTTP ${response.status} for ${url}. Check --repo and --ref, or pass --manifest <path>.` +
          ([401, 403, 404].includes(response.status)
            ? ' Private repositories require a GITHUB_TOKEN with Contents: read access.'
            : ''),
      );
    }
    // The body can only be read once: keep the text and hand the same string to
    // both the parser and the caller (a second `response.text()` rejects with
    // "Body is unusable").
    let json: string;
    try {
      json = await readRemoteManifestText(response, url, maxManifestBytes);
    } catch (error) {
      if (error instanceof ManifestTooLargeError) throw error;
      throw new Error(
        `could not read the manifest at ${url}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { manifest: parseOrExplain(json, url), source: url, json };
  }

  for (const candidate of candidateLocalPaths(cycleId)) {
    if (existsSync(candidate)) return readAndParse(candidate);
  }

  throw new ManifestNotFoundError(
    `no manifest for cycle ${cycleId} found. Looked in ${candidateLocalPaths(cycleId).join(', ')}. ` +
      'Pass --manifest <path>, or --repo owner/name to fetch it from the repository.',
  );
}
