import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

import { discoverManifestCycleIds } from '../src/manifest.js';

function fixture(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'splitstream-discovery-'));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

describe('manifest discovery filesystem handling', () => {
  it('includes only regular files and deduplicates numeric cycle ids before sorting', () => {
    fixture((root) => {
      const dir = join(root, 'manifests');
      mkdirSync(dir);
      for (const name of ['cycle-5.json', 'cycle-3.json', '3.json', '03.json', 'cycle-0.json', 'notes.txt']) {
        writeFileSync(join(dir, name), '{}');
      }
      mkdirSync(join(dir, 'cycle-999.json'));
      expect(discoverManifestCycleIds(root)).toEqual([0, 3, 5]);
    });
  });

  it('treats absent and non-directory manifests paths as no local manifests', () => {
    fixture((root) => {
      expect(discoverManifestCycleIds(root)).toEqual([]);
      writeFileSync(join(root, 'manifests'), 'a file');
      expect(discoverManifestCycleIds(root)).toEqual([]);
    });
  });

  it.each(['EACCES', 'EPERM', 'EIO'])('propagates %s instead of silently changing the cycle fallback', (code) => {
    fixture((root) => {
      const error = Object.assign(new Error(`cannot read manifests: ${code}`), { code });
      vi.mocked(readdirSync).mockImplementationOnce(() => { throw error; });
      expect(() => discoverManifestCycleIds(root)).toThrow(error);
    });
  });
});
