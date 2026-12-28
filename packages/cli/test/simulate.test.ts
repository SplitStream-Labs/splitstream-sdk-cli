import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildSimulation,
  readAddressMap,
  runSimulate,
  serializeSimulation,
  type SimulateFlags,
} from '../src/commands/simulate.js';
import type { MergedPullRequest } from '../src/contributions.js';
import { ADDRESS_A, ADDRESS_B, writeManifestFile } from './fixtures.js';
import { stubSimulationFetch } from './simulate-helpers.js';

const REPO = 'splitstream/splitstream-actions';

async function withLocalRepo<T>(
  manifestBody: string | undefined,
  run: (manifestPath: string) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'splitstream-simulate-local-'));
  const manifestPath = join(root, 'owner', 'name', 'manifests', 'cycle-6.json');
  mkdirSync(join(root, 'owner', 'name', 'manifests'), { recursive: true });
  if (manifestBody !== undefined) writeFileSync(manifestPath, manifestBody, 'utf8');

  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    return await run(manifestPath);
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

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

/** Stubs GitHub with one merged PR per author; manifests are reported missing. */
function stubMergedPullRequests(authors: readonly string[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (!url.includes('/pulls?')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        json: async () =>
          authors.map((author, index) => ({
            number: index + 1,
            title: 'a change',
            user: { login: author },
            merged_at: '2026-08-01T00:00:00Z',
            body: `Closes #${index + 1}`,
            html_url: `https://github.com/${REPO}/pull/${index + 1}`,
          })),
      };
    }),
  );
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

  it('rejects two contributors mapped to the same Stellar address', () => {
    expect(() =>
      buildSimulation({
        repos: [REPO],
        cycleId: 3,
        poolAmount: 100n,
        tokenDecimals: 7,
        pullRequests: [
          pullRequest({ number: 1, author: 'ada', body: 'Closes #1' }),
          pullRequest({ number: 2, author: 'grace', body: 'Closes #2' }),
        ],
        addressByHandle: { ada: ADDRESS_A, grace: ADDRESS_A },
      }),
    ).toThrow(/duplicate Stellar address/);
  });

  it('resolves mapped addresses through case, @ and whitespace variants', () => {
    const result = buildSimulation({
      repos: [REPO],
      cycleId: 3,
      poolAmount: 100n,
      tokenDecimals: 7,
      pullRequests: [
        pullRequest({ number: 1, author: 'Ada', body: 'Closes #1' }),
        pullRequest({ number: 2, author: 'Grace', body: 'Closes #2' }),
      ],
      addressByHandle: { '  @ADA ': ADDRESS_A, grace: ADDRESS_B },
    });

    expect(result.allocations.map((entry) => entry.address)).toEqual([ADDRESS_A, ADDRESS_B]);
    expect(result.unmappedContributors).toEqual([]);
  });
});

describe('runSimulate manifest errors', () => {
  it.each([
    { body: '{not json', reason: /not valid JSON/ },
    { body: '{}', reason: /manifest\.entries is required/ },
  ])('surfaces an invalid implicit current-cycle manifest ($body)', async ({ body, reason }) => {
    stubSimulationFetch({ 6: { status: 200, body } });

    let error: unknown;
    try {
      await runSimulate({ cycle: '6', pool: '1', repo: [REPO] });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('expected invalid manifest to reject');
    expect(error.message).toMatch(/raw\.githubusercontent\.com\/.*cycle-6\.json/);
    expect(error.message).toMatch(reason);
  });

  it('still proceeds when the implicit current-cycle manifest is genuinely missing', async () => {
    stubSimulationFetch({ 6: { status: 404 }, 5: { status: 404 } });

    const result = await runSimulate({ cycle: '6', pool: '1', repo: [REPO] });

    expect(result.cycleId).toBe(6);
    expect(result.since).toBeNull();
  });

  it('still proceeds when the local implicit current-cycle manifest is missing', async () => {
    stubSimulationFetch({});

    await withLocalRepo(undefined, async () => {
      const result = await runSimulate({
        cycle: '6',
        pool: '1',
        repo: ['owner/name'],
      });

      expect(result.cycleId).toBe(6);
      expect(result.since).toBeNull();
    });
  });

  it.each([
    { body: '{not json', reason: /not valid JSON/ },
    { body: '{}', reason: /manifest\.entries is required/ },
  ])('surfaces an invalid local implicit manifest ($body)', async ({ body, reason }) => {
    await withLocalRepo(body, async () => {
      const error = await runSimulate({
        cycle: '6',
        pool: '1',
        repo: ['owner/name'],
      }).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected invalid manifest to reject');
      expect(error.message).toMatch(/manifests[\\/]cycle-6\.json/);
      expect(error.message).toMatch(reason);
    });
  });

  it('surfaces a local implicit manifest read error with its path and reason', async () => {
    await withLocalRepo(undefined, async (manifestPath) => {
      mkdirSync(manifestPath);

      const error = await runSimulate({
        cycle: '6',
        pool: '1',
        repo: ['owner/name'],
      }).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected manifest read to reject');
      expect(error.message).toMatch(/manifests[\\/]cycle-6\.json/);
      expect(error.message).toMatch(/could not read.*EISDIR/i);
    });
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
    expect(parsed).not.toHaveProperty('provenance');

    const allocations = parsed.allocations as Record<string, unknown>[];
    expect(allocations[0]?.amount).toBe('900719925474099300');
    expect(typeof allocations[0]?.amount).toBe('string');
    expect(allocations[0]?.issuesClosed).toBe(1);

    const cost = parsed.cost as Record<string, unknown>;
    expect(typeof cost.totalStroops).toBe('string');
  });

  it('includes contributor, repository, pull request and closing issue provenance when requested', () => {
    const parsed = JSON.parse(
      serializeSimulation(
        buildSimulation({
          repos: [REPO, 'acme/widgets'],
          cycleId: 4,
          poolAmount: 100n,
          tokenDecimals: 7,
          explain: true,
          pullRequests: [
            pullRequest({
              number: 17,
              url: `https://github.com/${REPO}/pull/17`,
              body: 'Closes #1 and fixes #2',
            }),
            pullRequest({
              repo: 'acme/widgets',
              number: 9,
              url: 'https://github.com/acme/widgets/pull/9',
              body: 'Resolves #5',
            }),
          ],
        }),
      ),
    ) as Record<string, unknown>;

    expect(parsed.provenance).toEqual([
      {
        github: 'ada',
        repos: [REPO, 'acme/widgets'],
        pullRequests: [
          {
            repo: REPO,
            number: 17,
            url: `https://github.com/${REPO}/pull/17`,
            author: 'ada',
            closingIssues: [
              { number: 1, url: `https://github.com/${REPO}/issues/1` },
              { number: 2, url: `https://github.com/${REPO}/issues/2` },
            ],
          },
          {
            repo: 'acme/widgets',
            number: 9,
            url: 'https://github.com/acme/widgets/pull/9',
            author: 'ada',
            closingIssues: [{ number: 5, url: 'https://github.com/acme/widgets/issues/5' }],
          },
        ],
      },
    ]);
  });
});

describe('runSimulate flag parsing', () => {
  function simulateFlags(extra: Partial<SimulateFlags> = {}): SimulateFlags {
    return { repo: [REPO], pool: '100', ...extra };
  }

  it('rejects --cycle values parseInt would have silently truncated', async () => {
    for (const bad of ['3abc', '1.9', '+3', '3.0', '-1']) {
      await expect(
        runSimulate(simulateFlags({ cycle: bad })),
        `--cycle ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/--cycle must be a non-negative integer/);
    }
  });

  it('rejects --decimals junk before any network work', async () => {
    for (const bad of ['7abc', '1.5', '+7', '7.0', '39', '-1']) {
      await expect(
        runSimulate(simulateFlags({ decimals: bad })),
        `--decimals ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/--decimals must be an integer between 0 and 38/);
    }
  });

  it('rejects --max-prs junk before fetching pull requests', async () => {
    for (const bad of ['300abc', '1.9', '+300', '0']) {
      await expect(
        runSimulate(simulateFlags({ maxPrs: bad })),
        `--max-prs ${JSON.stringify(bad)}`,
      ).rejects.toThrow(/--max-prs must be a positive integer/);
    }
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
    expect(() => readAddressMap(badPath)).toThrow(/"not-a-stellar-address"/);
  });

  it.each([
    { value: 'GABC', label: 'a truncated account address' },
    { value: `${ADDRESS_A.slice(0, -1)}X`, label: 'an account address with a bad checksum' },
    { value: 'not-a-stellar-address', label: 'an arbitrary string' },
  ])('rejects $label and names the handle and value', ({ value }) => {
    const path = writeManifestFile({ cycleId: 2 });
    const badPath = `${path}.bad-address.json`;
    writeFileSync(badPath, JSON.stringify({ '@Ada': value }), 'utf8');

    expect(() => readAddressMap(badPath)).toThrow(badPath);
    expect(() => readAddressMap(badPath)).toThrow(/"@Ada"/);
    expect(() => readAddressMap(badPath)).toThrow(new RegExp(value));
    expect(() => readAddressMap(badPath)).toThrow(/invalid Stellar address/);
  });

  it('keeps every valid address intact', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const mapPath = `${path}.valid.json`;
    writeFileSync(
      mapPath,
      JSON.stringify({ ada: ADDRESS_A, ' @Grace ': `  ${ADDRESS_B}  ` }),
      'utf8',
    );

    const map = readAddressMap(mapPath);
    expect(map.ada).toBe(ADDRESS_A);
    expect(map['@ada']).toBe(ADDRESS_A);
    expect(map.grace).toBe(ADDRESS_B);
    expect(map['@grace']).toBe(ADDRESS_B);
  });

  it('rejects keys that normalize to the same handle with different addresses', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const mapPath = `${path}.conflict.json`;
    writeFileSync(mapPath, JSON.stringify({ ada: ADDRESS_A, ' @Ada ': ADDRESS_B }), 'utf8');

    expect(() => readAddressMap(mapPath)).toThrow(mapPath);
    expect(() => readAddressMap(mapPath)).toThrow(/conflicting entries/);
    expect(() => readAddressMap(mapPath)).toThrow(/"ada"/);
    expect(() => readAddressMap(mapPath)).toThrow(/" @Ada "/);
    expect(() => readAddressMap(mapPath)).toThrow(new RegExp(ADDRESS_A));
    expect(() => readAddressMap(mapPath)).toThrow(new RegExp(ADDRESS_B));
  });

  it('accepts keys that normalize to the same handle with the same address', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const mapPath = `${path}.agree.json`;
    writeFileSync(mapPath, JSON.stringify({ ada: ADDRESS_A, ' @Ada ': ADDRESS_A }), 'utf8');

    expect(readAddressMap(mapPath)).toEqual({ ada: ADDRESS_A, '@ada': ADDRESS_A });
  });

  it('rejects a key that normalizes to an empty handle', () => {
    const path = writeManifestFile({ cycleId: 2 });
    const mapPath = `${path}.empty-handle.json`;
    writeFileSync(mapPath, JSON.stringify({ ' @ ': ADDRESS_A }), 'utf8');

    expect(() => readAddressMap(mapPath)).toThrow(/empty GitHub handle/);
  });
});

describe('runSimulate address-map errors', () => {
  it('surfaces a missing address-map file with its path', async () => {
    stubSimulationFetch({});

    const root = mkdtempSync(join(tmpdir(), 'splitstream-simulate-missing-map-'));
    const missing = join(root, 'missing.json');

    try {
      const error = await runSimulate({
        cycle: '6',
        pool: '1',
        repo: [REPO],
        map: missing,
      }).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected missing address map to reject');
      expect(error.message).toContain(missing);
      expect(error.message).toMatch(/could not read address map/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('surfaces a malformed address-map file with its path', async () => {
    stubSimulationFetch({});

    const root = mkdtempSync(join(tmpdir(), 'splitstream-simulate-map-'));
    const mapPath = join(root, 'broken.json');
    writeFileSync(mapPath, '{not json', 'utf8');

    try {
      const error = await runSimulate({
        cycle: '6',
        pool: '1',
        repo: [REPO],
        map: mapPath,
      }).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected malformed address map to reject');
      expect(error.message).toContain(mapPath);
      expect(error.message).toMatch(/not valid JSON/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('surfaces an invalid Stellar address with the handle and invalid value', async () => {
    stubMergedPullRequests(['ada']);

    const root = mkdtempSync(join(tmpdir(), 'splitstream-simulate-invalid-map-'));
    const mapPath = join(root, 'map.json');
    writeFileSync(mapPath, JSON.stringify({ '@Ada': 'not-a-stellar-address' }), 'utf8');

    try {
      const error = await runSimulate({
        cycle: '6',
        pool: '1',
        repo: [REPO],
        map: mapPath,
      }).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected invalid address map to reject');
      expect(error.message).toContain(mapPath);
      expect(error.message).toMatch(/"@Ada"/);
      expect(error.message).toMatch(/"not-a-stellar-address"/);
      expect(error.message).toMatch(/invalid Stellar address/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects duplicate mapped addresses before any payout is shown', async () => {
    stubMergedPullRequests(['ada', 'grace']);

    const root = mkdtempSync(join(tmpdir(), 'splitstream-simulate-duplicate-map-'));
    const mapPath = join(root, 'map.json');
    writeFileSync(mapPath, JSON.stringify({ ada: ADDRESS_A, grace: ADDRESS_A }), 'utf8');

    try {
      const error = await runSimulate({
        cycle: '6',
        pool: '100',
        repo: [REPO],
        map: mapPath,
      }).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('expected duplicate addresses to reject');
      expect(error.message).toMatch(/duplicate Stellar address/);
      expect(error.message).toContain(ADDRESS_A);
      expect(error.message).toMatch(/"ada"/);
      expect(error.message).toMatch(/"grace"/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves contributors through case, @ and whitespace map keys', async () => {
    stubMergedPullRequests(['Ada', 'Grace']);

    const root = mkdtempSync(join(tmpdir(), 'splitstream-simulate-normalized-map-'));
    const mapPath = join(root, 'map.json');
    writeFileSync(
      mapPath,
      JSON.stringify({ '  @ADA ': ADDRESS_A, grace: ADDRESS_B }),
      'utf8',
    );

    try {
      const result = await runSimulate({
        cycle: '6',
        pool: '100',
        repo: [REPO],
        map: mapPath,
      });

      expect(result.allocations.map((entry) => entry.github)).toEqual(['Ada', 'Grace']);
      expect(result.allocations.map((entry) => entry.address)).toEqual([ADDRESS_A, ADDRESS_B]);
      expect(result.unmappedContributors).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('requestedRepos', () => {
  it('normalizes and deduplicates repeated --repo flags in first-seen order', () => {
    expect(
      requestedRepos({
        repo: ['Org/A', 'org/b', 'org/a', 'https://github.com/Org/B.git'],
      }),
    ).toEqual(['org/a', 'org/b']);
  });
});
