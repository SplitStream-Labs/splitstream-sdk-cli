import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MAX_MANIFEST_BYTES,
  ManifestNotFoundError,
  ManifestTooLargeError,
  candidateLocalPaths,
  discoverManifestCycleIds,
  loadManifest,
  type FetchTextLike,
} from '../src/manifest.js';
import { ManifestParseError } from '@splitstream/sdk';
import { manifestDirectory, writeManifestFile } from './fixtures.js';

const REPO = 'owner/name';
const URL_FOR_CYCLE_3 = `https://raw.githubusercontent.com/${REPO}/main/manifests/cycle-3.json`;

/**
 * A `fetch` stub that behaves like the real thing: the body can be read once.
 *
 * The strictness is the point. A stub whose `text()` can be called repeatedly
 * hides a double-read defect, which is exactly how the remote branch of
 * `loadManifest` shipped broken.
 */
function remoteFetch(
  body: string,
  options: { ok?: boolean; status?: number } = {},
): { fetchImpl: FetchTextLike; calls: string[]; readCount: () => number } {
  const calls: string[] = [];
  let reads = 0;
  const fetchImpl: FetchTextLike = async (url) => {
    calls.push(url);
    return {
      ok: options.ok ?? true,
      status: options.status ?? 200,
      text: async () => {
        reads += 1;
        if (reads > 1) {
          throw new TypeError('Body is unusable: Body has already been read');
        }
        return body;
      },
    };
  };
  return { fetchImpl, calls, readCount: () => reads };
}

function fixtureManifestText(cycleId = 3): string {
  return readFileSync(writeManifestFile({ cycleId }), 'utf8');
}

/** Runs `fn` with the process working directory temporarily changed. */
async function withCwd<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    return await fn();
  } finally {
    process.chdir(previous);
  }
}

/**
 * Captures the error a promise rejects with.
 *
 * The stub's single-read guard is per-stub, so each rejecting case is loaded
 * once and asserted against the captured error instead of loading twice.
 */
async function rejection(promise: Promise<unknown>): Promise<{ error: unknown; message: string }> {
  try {
    await promise;
  } catch (error) {
    return {
      error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  throw new Error('expected the promise to reject, but it resolved');
}

describe('discoverManifestCycleIds', () => {
  it('lists the cycles that have a manifest, ascending', () => {
    expect(discoverManifestCycleIds(manifestDirectory([5, 3, 4]))).toEqual([3, 4, 5]);
  });

  it('returns nothing when there is no manifests directory', () => {
    expect(discoverManifestCycleIds(mkdtempSync(join(tmpdir(), 'splitstream-empty-')))).toEqual([]);
  });
});

describe('candidateLocalPaths', () => {
  it('prefers manifests/cycle-<id>.json, then manifests/<id>.json, then the root', () => {
    expect(candidateLocalPaths(3, '/repo')).toEqual([
      join('/repo', 'manifests', 'cycle-3.json'),
      join('/repo', 'manifests', '3.json'),
      join('/repo', 'cycle-3.json'),
    ]);
  });
});

describe('loadManifest source preference', () => {
  it('does not need a cycle id when loading an explicit manifest path', async () => {
    const path = writeManifestFile({ cycleId: 3 });

    const loaded = await loadManifest({ manifestPath: path });

    expect(loaded.manifest.cycleId).toBe(3);
  });

  it('uses an explicit --manifest path and never calls GitHub', async () => {
    const path = writeManifestFile({ cycleId: 3 });
    const remote = remoteFetch(fixtureManifestText(3));

    const loaded = await loadManifest({ cycleId: 3, manifestPath: path, repo: REPO, fetchImpl: remote.fetchImpl });

    expect(loaded.manifest.cycleId).toBe(3);
    expect(loaded.source).toBe(path);
    expect(remote.calls).toEqual([]);
  });

  it('prefers a local checkout passed via --repo over fetching from GitHub', async () => {
    const checkout = manifestDirectory([3]);
    const remote = remoteFetch('{}');

    const loaded = await loadManifest({ cycleId: 3, repo: checkout, fetchImpl: remote.fetchImpl });

    expect(loaded.manifest.cycleId).toBe(3);
    expect(loaded.source).toBe(join(checkout, 'manifests', 'cycle-3.json'));
    expect(remote.calls).toEqual([]);
  });

  it('falls back to the working directory', async () => {
    const cwd = manifestDirectory([3]);
    const loaded = await withCwd(cwd, () => loadManifest({ cycleId: 3 }));
    expect(loaded.manifest.cycleId).toBe(3);
  });
});

describe('loadManifest remote branch', () => {
  it('reads the manifest from raw.githubusercontent.com at the given ref', async () => {
    const body = fixtureManifestText(3);
    const remote = remoteFetch(body);

    const loaded = await loadManifest({ cycleId: 3, repo: REPO, gitRef: 'release', fetchImpl: remote.fetchImpl });

    expect(remote.calls).toEqual([
      `https://raw.githubusercontent.com/${REPO}/release/manifests/cycle-3.json`,
    ]);
    expect(loaded.manifest.cycleId).toBe(3);
    expect(loaded.manifest.totalIssuesClosed).toBeGreaterThan(0);
    expect(loaded.source).toBe(remote.calls[0]);
  });

  it('reads the response body exactly once and returns it verbatim', async () => {
    const body = fixtureManifestText(3);
    const remote = remoteFetch(body);

    const loaded = await loadManifest({ cycleId: 3, repo: REPO, fetchImpl: remote.fetchImpl });

    // The default `--ref` is `main`.
    expect(remote.calls).toEqual([URL_FOR_CYCLE_3]);
    expect(remote.readCount()).toBe(1);
    expect(loaded.json).toBe(body);
  });

  it('reports a 404 as a manifest-not-found error naming the ways out', async () => {
    const remote = remoteFetch('Not Found', { ok: false, status: 404 });

    const { error, message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl: remote.fetchImpl }),
    );

    expect(error).toBeInstanceOf(ManifestNotFoundError);
    expect(message).toMatch(/HTTP 404/);
    expect(message).toMatch(/--repo and --ref/);
    expect(message).toMatch(/--manifest/);
    expect(remote.readCount()).toBe(0);
  });

  it('names the URL when the fetched body is not valid JSON', async () => {
    const remote = remoteFetch('<html>not json</html>');

    const { error, message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl: remote.fetchImpl }),
    );

    expect(error).toBeInstanceOf(ManifestParseError);
    expect(message).toContain(URL_FOR_CYCLE_3);
    expect(message).toMatch(/not valid JSON/);
  });

  it('names the URL when the fetched body is JSON but not a manifest', async () => {
    const remote = remoteFetch('{"hello":"world"}');

    await expect(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl: remote.fetchImpl }),
    ).rejects.toThrow(URL_FOR_CYCLE_3);
  });

  it('surfaces a transport failure instead of pretending there is no manifest', async () => {
    const fetchImpl: FetchTextLike = async () => {
      throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com');
    };

    const { error, message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl }),
    );
    expect(error).not.toBeInstanceOf(ManifestNotFoundError);
    expect(message).toMatch(/could not reach GitHub.*ENOTFOUND/s);
  });
});

describe('loadManifest remote size limits', () => {
  it('rejects a response whose content-length exceeds the default limit before reading the body', async () => {
    const text = vi.fn(async () => fixtureManifestText(3));
    const fetchImpl: FetchTextLike = async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name) =>
          name.toLowerCase() === 'content-length'
            ? String(DEFAULT_MAX_MANIFEST_BYTES + 1)
            : null,
      },
      text,
    });

    const { error, message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl }),
    );

    expect(error).toBeInstanceOf(ManifestTooLargeError);
    expect(message).toMatch(/too large/i);
    expect(message).toContain(URL_FOR_CYCLE_3);
    expect(message).toContain(String(DEFAULT_MAX_MANIFEST_BYTES + 1));
    expect(text).not.toHaveBeenCalled();
  });

  it('rejects a body larger than the limit when content-length is absent', async () => {
    const fetchImpl: FetchTextLike = async () => ({
      ok: true,
      status: 200,
      text: async () => 'x'.repeat(65),
    });

    const { error, message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl, maxManifestBytes: 64 }),
    );

    expect(error).toBeInstanceOf(ManifestTooLargeError);
    expect(message).toMatch(/too large/i);
    expect(message).toContain('65 bytes');
    expect(message).toContain('64 bytes');
  });

  it('stops reading a streamed body once it exceeds the limit and cancels the reader', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(40));
    let cancelled = false;
    const fetchImpl: FetchTextLike = async () => ({
      ok: true,
      status: 200,
      text: async () => {
        throw new Error('text() must not be used when a body stream exists');
      },
      body: {
        getReader: () => {
          let reads = 0;
          return {
            read: async () => {
              reads += 1;
              return reads <= 3 ? { done: false, value: chunk } : { done: true };
            },
            cancel: async () => {
              cancelled = true;
            },
          };
        },
      },
    });

    const { error, message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl, maxManifestBytes: 50 }),
    );

    expect(error).toBeInstanceOf(ManifestTooLargeError);
    expect(message).toMatch(/too large/i);
    expect(message).toContain(URL_FOR_CYCLE_3);
    expect(cancelled).toBe(true);
  });

  it('reads a small streamed body across chunks and returns it verbatim', async () => {
    const body = fixtureManifestText(3);
    const bytes = new TextEncoder().encode(body);
    const fetchImpl: FetchTextLike = async () => {
      let offset = 0;
      return {
        ok: true,
        status: 200,
        text: async () => {
          throw new Error('text() must not be used when a body stream exists');
        },
        body: {
          getReader: () => ({
            read: async () => {
              if (offset >= bytes.length) return { done: true };
              const value = bytes.slice(offset, offset + 7);
              offset += value.length;
              return { done: false, value };
            },
          }),
        },
      };
    };

    const loaded = await loadManifest({ cycleId: 3, repo: REPO, fetchImpl });

    expect(loaded.json).toBe(body);
    expect(loaded.manifest.cycleId).toBe(3);
  });

  it('rejects a non-positive maxManifestBytes before fetching', async () => {
    const fetchImpl = vi.fn<FetchTextLike>(async () => ({
      ok: true,
      status: 200,
      text: async () => fixtureManifestText(3),
    }));

    const { message } = await rejection(
      loadManifest({ cycleId: 3, repo: REPO, fetchImpl, maxManifestBytes: 0 }),
    );

    expect(message).toMatch(/invalid maxManifestBytes/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('loadManifest when nothing is found', () => {
  it('lists every candidate path it looked at', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'splitstream-none-'));
    try {
      const { error, message } = await rejection(withCwd(cwd, () => loadManifest({ cycleId: 12 })));

      expect(error).toBeInstanceOf(ManifestNotFoundError);
      expect(message).toMatch(/no manifest for cycle 12 found/);
      expect(message).toMatch(/manifests\/cycle-12\.json/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reports a filesystem read failure with its path instead of classifying it as missing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-manifest-read-'));
    try {
      const { error, message } = await rejection(
        loadManifest({ cycleId: 3, manifestPath: directory }),
      );

      expect(error).not.toBeInstanceOf(ManifestNotFoundError);
      expect(message).toContain(directory);
      expect(message).toMatch(/could not read.*EISDIR/i);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
