import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { loadManifest, ManifestNotFoundError, type FetchTextLike } from '../src/manifest.js';
import { writeManifestFile } from './fixtures.js';

const token = 'fixture-private-repository-token';
const repo = 'owner/private-repository';
const contentsUrl = `https://api.github.com/repos/${repo}/contents/manifests/cycle-3.json?ref=feature%2Fprivate`;

describe('authenticated remote manifests', () => {
  it('uses configured authentication only in headers and reads raw contents once', async () => {
    const json = readFileSync(writeManifestFile({ cycleId: 3 }), 'utf8');
    const text = vi.fn(async () => json);
    const fetchImpl = vi.fn<FetchTextLike>(async () => ({ ok: true, status: 200, text }));
    const loaded = await loadManifest({ cycleId: 3, repo, gitRef: 'feature/private', githubToken: token, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(contentsUrl, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(text).toHaveBeenCalledOnce();
    expect(loaded.manifest.cycleId).toBe(3);
    expect(loaded.json).toBe(json);
    expect(loaded.source).toBe(contentsUrl);
    expect(loaded.source).not.toContain(token);
  });

  it.each([401, 403, 404])('reports HTTP %s with a permissions hint and no token', async (status) => {
    const text = vi.fn(async () => 'not a manifest');
    const fetchImpl: FetchTextLike = async () => ({ ok: false, status, text });
    const result = loadManifest({ cycleId: 3, repo, githubToken: token, fetchImpl });
    await expect(result).rejects.toBeInstanceOf(ManifestNotFoundError);
    await expect(result).rejects.toThrow(`HTTP ${status}`);
    await expect(result).rejects.toThrow('Contents: read');
    await expect(result).rejects.not.toThrow(token);
    expect(text).not.toHaveBeenCalled();
  });

  it('redacts the configured token if a transport error includes it', async () => {
    const fetchImpl: FetchTextLike = async () => { throw new Error(`network rejected Bearer ${token}`); };
    const result = loadManifest({ cycleId: 3, repo, githubToken: token, fetchImpl });
    await expect(result).rejects.toThrow('network rejected Bearer [REDACTED]');
    await expect(result).rejects.not.toThrow(token);
  });
});
