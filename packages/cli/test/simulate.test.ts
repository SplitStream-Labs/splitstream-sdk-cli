import { readFileSync, writeFileSync } from 'node:fs';

import { formatTokenAmountWithSeparators } from '@splitstream/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertManifestMatchesCycle,
  buildSimulation,
  printSimulation,
  readAddressMap,
  resolveSince,
  runSimulate,
  serializeSimulation,
} from '../src/commands/simulate.js';
import type { MergedPullRequest } from '../src/contributions.js';
import { ADDRESS_A, ADDRESS_B, manifestDirectory, writeManifestFile } from './fixtures.js';

const REPO = 'splitstream/splitstream-actions';

function pullRequest(overrides: Partial<MergedPullRequest> = {}): MergedPullRequest {
  return {
    repo: REPO,
    number: 1,
    title: 'a change',
    author: 'ada',
    mergedAt: '2026-08-01T00:00:00Z',
    body: 'Closes #1',
    url: `https://github.com/${REPO}/pull/1`,
    ...overrides,
  };
}

describe('buildSimulation', () => {
  it('splits the pool by issues closed with the frozen floor formula', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 3,
      poolAmount: 100_000_000n,
      tokenDecimals: 7,
      pullRequests: [
        pullRequest({ number: 1, author: 'ada', body: 'Closes #1\nCloses #2' }),
        pullRequest({ number: 2, author: 'grace', body: 'Fixes #3' }),
        pullRequest({ number: 3, author: 'linus', body: 'resolves #4' }),
      ],
      addressByHandle: { grace: ADDRESS_B },
    });

    expect(result.totalIssuesClosed).toBe(4);
    expect(result.mergedPullRequests).toBe(3);
    const byHandle = Object.fromEntries(result.allocations.map((entry) => [entry.github, entry.amount]));
    expect(byHandle).toEqual({ ada: 50_000_000n, grace: 25_000_000n, linus: 25_000_000n });
    expect(result.dustRemainder).toBe(0n);

    const ada = result.allocations.find((entry) => entry.github === 'ada');
    expect(ada?.issuesClosed).toBe(2);
    expect(ada?.address).toBeNull();
    expect(ada?.sharePercent).toBe('50');
    expect(result.unmappedContributors).toEqual(['ada', 'linus']);
    expect(result.allocations.find((entry) => entry.github === 'grace')?.address).toBe(ADDRESS_B);

    expect(result.cost.contributorCount).toBe(3);
    expect(result.cost.writeEntries).toBe(4);
  });

  it('ignores issue labels entirely - only closing keywords count', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 1,
      poolAmount: 1_000n,
      tokenDecimals: 7,
      pullRequests: [
        // A "documentation" PR that closes nothing scores nothing, however big.
        pullRequest({ number: 1, author: 'ada', body: 'no closing keyword', title: '[size/XL] docs' }),
        pullRequest({ number: 2, author: 'grace', body: 'Closes #7' }),
      ],
    });
    expect(result.totalIssuesClosed).toBe(1);
    expect(result.allocations.map((entry) => entry.github)).toEqual(['grace']);
    expect(result.allocations[0]?.amount).toBe(1_000n);
  });

  it('counts a PR with no closing reference as zero and leaves the pool as dust', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 1,
      poolAmount: 1_000n,
      tokenDecimals: 7,
      pullRequests: [pullRequest({ body: 'no keywords here' })],
    });
    expect(result.allocations).toEqual([]);
    expect(result.totalIssuesClosed).toBe(0);
    expect(result.dustRemainder).toBe(1_000n);
  });

  it('does not double-count the same issue referenced by two PRs from one author', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 1,
      poolAmount: 100n,
      tokenDecimals: 7,
      pullRequests: [
        pullRequest({ number: 1, author: 'ada', body: 'Closes #5' }),
        pullRequest({ number: 2, author: 'ada', body: 'Fixes #5' }),
      ],
    });
    expect(result.totalIssuesClosed).toBe(1);
    expect(result.allocations[0]?.issuesClosed).toBe(1);
  });

  it('sums counts across every supplied repo', () => {
    const result = buildSimulation({
      repos: ['org/a', 'org/b'],
      cycleId: 1,
      poolAmount: 100n,
      tokenDecimals: 7,
      pullRequests: [
        pullRequest({ repo: 'org/a', number: 1, author: 'ada', body: 'Closes #1' }),
        pullRequest({ repo: 'org/b', number: 1, author: 'ada', body: 'Closes #1' }),
      ],
    });
    // Issue numbers are only unique per repo, so these are two distinct issues.
    expect(result.totalIssuesClosed).toBe(2);
    expect(result.allocations[0]?.issuesClosed).toBe(2);
  });

  it('records the window lower bound when one is supplied', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 2,
      poolAmount: 10n,
      tokenDecimals: 7,
      since: '2026-08-01T00:00:00Z',
      pullRequests: [pullRequest()],
    });
    expect(result.since).toBe('2026-08-01T00:00:00Z');
  });
});

describe('assertManifestMatchesCycle', () => {
  it('accepts a manifest for the requested cycle, or no --cycle at all', () => {
    expect(() => assertManifestMatchesCycle(3, 3, 'cycle-3.json')).not.toThrow();
    expect(() => assertManifestMatchesCycle(null, 3, 'cycle-3.json')).not.toThrow();
  });

  it('names both cycle ids and the manifest when they disagree', () => {
    expect(() => assertManifestMatchesCycle(5, 3, 'manifests/cycle-3.json')).toThrow(
      /--cycle 5 does not match the manifest at manifests\/cycle-3\.json, which is for cycle 3/,
    );
  });

  it('treats cycle 0 as a real request rather than "not given"', () => {
    expect(() => assertManifestMatchesCycle(0, 1, 'cycle-1.json')).toThrow(/--cycle 0/);
  });
});

describe('runSimulate with --cycle and --manifest', () => {
  /**
   * GitHub is stubbed: the PR list comes back empty and every raw manifest
   * lookup (the previous-cycle window) is a 404, so these tests stay offline.
   */
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) =>
      url.includes('raw.githubusercontent.com')
        ? { ok: false, status: 404, text: async () => '', json: async () => null }
        : { ok: true, status: 200, text: async () => '[]', json: async () => [] },
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('simulates the requested cycle when the manifest agrees', async () => {
    const result = await runSimulate({
      cycle: '3',
      manifest: writeManifestFile({ cycleId: 3 }),
      repo: [REPO],
    });

    expect(result.cycleId).toBe(3);
    expect(result.poolAmount).toBe(100_000_000n);
  });

  it('takes the cycle id from the manifest when --cycle is omitted', async () => {
    const result = await runSimulate({ manifest: writeManifestFile({ cycleId: 7 }), repo: [REPO] });
    expect(result.cycleId).toBe(7);
  });

  it('refuses a manifest for a different cycle before reading any pull requests', async () => {
    const path = writeManifestFile({ cycleId: 3 });

    await expect(runSimulate({ cycle: '5', manifest: path, repo: [REPO] })).rejects.toThrow(
      /--cycle 5 does not match the manifest at .*cycle-3\.json, which is for cycle 3/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('resolveSince across repos', () => {
  const FIRST = 'acme/widgets';
  const SECOND = 'acme/manifests';

  /** A cycle manifest's JSON text, stamped with its own `generatedAt`. */
  function manifestJson(cycleId: number, generatedAt: string): string {
    const raw = JSON.parse(readFileSync(writeManifestFile({ cycleId }), 'utf8')) as Record<string, unknown>;
    return JSON.stringify({ ...raw, generatedAt });
  }

  /**
   * Serves `manifests/cycle-<id>.json` from raw.githubusercontent.com for the
   * given `repo -> json` table, and 404s everything else.
   */
  function stubGitHub(files: Record<string, string>): string[] {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url);
      const match = /raw\.githubusercontent\.com\/([^/]+\/[^/]+)\//.exec(url);
      const body = match?.[1] === undefined ? undefined : files[match[1]];
      return body === undefined
        ? { ok: false, status: 404, text: async () => '', json: async () => null }
        : { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    });
    return requested;
  }

  let stderr: string[];

  beforeEach(() => {
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('finds the previous manifest in a later repo when the first has none', async () => {
    const requested = stubGitHub({ [SECOND]: manifestJson(4, '2026-10-01T00:00:00.000Z') });

    const since = await resolveSince({}, 5, [FIRST, SECOND]);

    expect(since).toBe('2026-10-01T00:00:00.000Z');
    expect(requested).toEqual([
      `https://raw.githubusercontent.com/${FIRST}/main/manifests/cycle-4.json`,
      `https://raw.githubusercontent.com/${SECOND}/main/manifests/cycle-4.json`,
    ]);
  });

  it('stops at the first repo that has the manifest, in --repo order', async () => {
    const requested = stubGitHub({
      [FIRST]: manifestJson(4, '2026-10-01T00:00:00.000Z'),
      [SECOND]: manifestJson(4, '2026-11-01T00:00:00.000Z'),
    });

    expect(await resolveSince({}, 5, [FIRST, SECOND])).toBe('2026-10-01T00:00:00.000Z');
    expect(requested).toHaveLength(1);

    expect(await resolveSince({}, 5, [SECOND, FIRST])).toBe('2026-11-01T00:00:00.000Z');
  });

  it('reads the ref passed with --ref from every repo', async () => {
    const requested = stubGitHub({ [SECOND]: manifestJson(4, '2026-10-01T00:00:00.000Z') });

    await resolveSince({ ref: 'release' }, 5, [FIRST, SECOND]);

    expect(requested.every((url) => url.includes('/release/manifests/'))).toBe(true);
  });

  it('searches local checkouts too', async () => {
    stubGitHub({});
    const checkout = manifestDirectory([4]);

    expect(await resolveSince({}, 5, [FIRST, checkout])).toBe('2026-09-01T00:00:00.000Z');
  });

  it('drops the window with a note when no repo has the previous manifest', async () => {
    const requested = stubGitHub({});

    expect(await resolveSince({}, 5, [FIRST, SECOND])).toBeUndefined();
    expect(requested).toHaveLength(2);
    expect(stderr.join('')).toMatch(
      /No cycle 4 manifest found in acme\/widgets, acme\/manifests; considering every merged PR/,
    );
  });

  it('fails on a malformed manifest instead of falling through to the next repo', async () => {
    const requested = stubGitHub({
      [FIRST]: '{"cycleId": 4, "entries": "not-an-array"}',
      [SECOND]: manifestJson(4, '2026-11-01T00:00:00.000Z'),
    });

    await expect(resolveSince({}, 5, [FIRST, SECOND])).rejects.toThrow(
      /cycle 4 manifest in acme\/widgets could not be read.*entries must be an array.*--since/,
    );
    expect(requested).toHaveLength(1);
  });

  it('never reads a manifest when --since is given or there is no previous cycle', async () => {
    const requested = stubGitHub({ [FIRST]: manifestJson(4, '2026-10-01T00:00:00.000Z') });

    expect(await resolveSince({ since: '2026-01-01T00:00:00Z' }, 5, [FIRST])).toBe(
      '2026-01-01T00:00:00Z',
    );
    expect(await resolveSince({}, 0, [FIRST])).toBeUndefined();
    expect(await resolveSince({}, null, [FIRST])).toBeUndefined();
    expect(requested).toEqual([]);
  });

  it('applies the window from a later repo in a full simulation', async () => {
    stubGitHub({ [SECOND]: manifestJson(4, '2026-10-01T00:00:00.000Z') });
    // The PR list endpoint is api.github.com; answer it with an empty page.
    const rawFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: string) =>
      url.startsWith('https://api.github.com/')
        ? { ok: true, status: 200, text: async () => '[]', json: async () => [] }
        : rawFetch(url),
    );

    const result = await runSimulate({ cycle: '5', pool: '100', repo: [FIRST, SECOND] });

    expect(result.since).toBe('2026-10-01T00:00:00.000Z');
  });
});

describe('printSimulation', () => {
  /** Captures stdout with any terminal styling removed. */
  function captureStdout(): () => string {
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    return () => chunks.join('').replace(/\u001b\[[0-9;]*m/g, '');
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function simulate(pullRequests: readonly MergedPullRequest[]) {
    return buildSimulation({
      repos: [REPO],
      pullRequests,
      poolAmount: 1_000_000_000n,
      tokenDecimals: 7,
      cycleId: 4,
    });
  }

  it('still prints the dust remainder and cost estimate when no issue qualifies', () => {
    const result = simulate([pullRequest({ body: 'no closing keyword here' })]);
    const pool = formatTokenAmountWithSeparators(1_000_000_000n, 7);

    const output = captureStdout();
    printSimulation(result);
    const text = output();

    expect(text).toContain('no contributor qualifies and nothing would be allocated');
    expect(text).toContain(`dust remainder: ${pool} (the entire pool stays in the vault)`);
    expect(text).toContain('Estimated post_cycle_root cost');
    expect(text).toContain(`${result.cost.totalStroops.toString()} stroops (${result.cost.totalXlm} XLM)`);
    expect(text).toContain('fixed baseline cost of the call alone');
    expect(text).toContain('Assumptions:');
    expect(text).not.toContain('est. amount');
    expect(text).not.toContain('nothing to simulate');
  });

  it('prints the same blocks when there are no merged pull requests at all', () => {
    const output = captureStdout();
    printSimulation(simulate([]));
    const text = output();

    expect(text).toContain('merged PRs: 0');
    expect(text).toContain('(the entire pool stays in the vault)');
    expect(text).toContain('Estimated post_cycle_root cost');
  });

  it('prints allocations without the empty-cycle wording when someone qualifies', () => {
    const result = simulate([pullRequest()]);

    const output = captureStdout();
    printSimulation(result);
    const text = output();

    expect(text).toContain('est. amount');
    expect(text).toContain('@ada');
    expect(text).toContain(`dust remainder: ${formatTokenAmountWithSeparators(result.dustRemainder, 7)}\n`);
    expect(text).toContain('Estimated post_cycle_root cost');
    expect(text).not.toContain('entire pool stays in the vault');
    expect(text).not.toContain('fixed baseline cost');
    expect(text).not.toContain('no contributor qualifies');
  });
});

describe('serializeSimulation', () => {
  it('encodes every amount as a decimal string, never as a JSON number', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 4,
      poolAmount: 900_719_925_474_099_300n,
      tokenDecimals: 7,
      pullRequests: [pullRequest({ body: 'Closes #1' })],
      addressByHandle: { ada: ADDRESS_A },
    });

    const parsed = JSON.parse(serializeSimulation(result)) as Record<string, unknown>;
    expect(parsed.poolAmount).toBe('900719925474099300');
    expect(parsed.dustRemainder).toBe('0');
    expect(parsed.totalIssuesClosed).toBe(1);

    const allocations = parsed.allocations as Record<string, unknown>[];
    expect(allocations[0]?.amount).toBe('900719925474099300');
    expect(typeof allocations[0]?.amount).toBe('string');
    expect(allocations[0]?.issuesClosed).toBe(1);

    const cost = parsed.cost as Record<string, unknown>;
    expect(typeof cost.totalStroops).toBe('string');
  });
});

describe('readAddressMap', () => {
  it('returns an empty map when no path is given', () => {
    expect(readAddressMap(undefined)).toEqual({});
  });

  it('reads a handle -> address object and normalizes handles', () => {
    const path = writeManifestFile({ cycleId: 1 });
    const mapPath = `${path}.map.json`;
    writeFileSync(mapPath, JSON.stringify({ '  @Ada  ': ADDRESS_A, Grace: ADDRESS_B }), 'utf8');
    expect(readAddressMap(mapPath)).toEqual({
      ada: ADDRESS_A,
      '@ada': ADDRESS_A,
      grace: ADDRESS_B,
      '@grace': ADDRESS_B,
    });
  });

  it('accepts case-insensitive and @-prefixed lookups after normalization', () => {
    const path = writeManifestFile({ cycleId: 1 });
    const mapPath = `${path}.case.json`;
    writeFileSync(mapPath, JSON.stringify({ '@MiXeD': ADDRESS_A }), 'utf8');
    const map = readAddressMap(mapPath);
    expect(map.mixed).toBe(ADDRESS_A);
    expect(map['@mixed']).toBe(ADDRESS_A);
  });

  it('rejects a missing map file with the path in the error', () => {
    const missing = '/tmp/splitstream-no-such-map-163.json';
    expect(() => readAddressMap(missing)).toThrow(missing);
    expect(() => readAddressMap(missing)).toThrow(/could not read address map/);
  });

  it('rejects malformed JSON with the path in the error', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const mapPath = `${path}.broken.json`;
    writeFileSync(mapPath, '{not json', 'utf8');
    expect(() => readAddressMap(mapPath)).toThrow(mapPath);
    expect(() => readAddressMap(mapPath)).toThrow(/not valid JSON/);
  });

  it('rejects non-object JSON with the path in the error', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const arrPath = `${path}.arr.json`;
    writeFileSync(arrPath, JSON.stringify([ADDRESS_A]), 'utf8');
    expect(() => readAddressMap(arrPath)).toThrow(arrPath);
    expect(() => readAddressMap(arrPath)).toThrow(/must be a JSON object/);

    const nullPath = `${path}.null.json`;
    writeFileSync(nullPath, 'null', 'utf8');
    expect(() => readAddressMap(nullPath)).toThrow(/must be a JSON object/);
  });

  it('rejects a non-string address and includes the map path and handle', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const badPath = `${path}.bad.json`;
    writeFileSync(badPath, JSON.stringify({ ada: 12 }), 'utf8');
    expect(() => readAddressMap(badPath)).toThrow(badPath);
    expect(() => readAddressMap(badPath)).toThrow(/"ada"/);
    expect(() => readAddressMap(badPath)).toThrow(/non-string address/);
  });

  it('rejects an invalid Stellar address and includes the map path and handle', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const badPath = `${path}.invalid-address.json`;
    writeFileSync(badPath, JSON.stringify({ ada: 'not-a-stellar-address' }), 'utf8');
    expect(() => readAddressMap(badPath)).toThrow(badPath);
    expect(() => readAddressMap(badPath)).toThrow(/"ada"/);
    expect(() => readAddressMap(badPath)).toThrow(/invalid Stellar address/);
  });
});
