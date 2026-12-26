import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { truncateAddress, type SplitStreamClient } from '@splitstream/sdk';
import { Networks } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mapWithConcurrency, runReport } from '../src/commands/report.js';
import {
  DEFAULT_REPORT_PATH,
  generateReport,
  summarizeReport,
  writeReport,
  type ReportEntry,
} from '../src/report.js';
import {
  ADDRESS_A,
  ADDRESS_B,
  ADDRESS_C,
  ROWS,
  TOKEN_ID,
  VAULT_ID,
  buildManifest,
  fixtureRoot,
  writeManifestFile,
} from './fixtures.js';

function entries(): ReportEntry[] {
  return [
    { github: 'ada', address: ADDRESS_A, issuesClosed: 50, amount: 50_000_000n, claimed: true },
    { github: 'grace', address: ADDRESS_B, issuesClosed: 30, amount: 30_000_000n, claimed: false },
    { github: 'linus', address: ADDRESS_C, issuesClosed: 20, amount: 20_000_000n, claimed: false },
  ];
}

function report(overrides: Partial<Parameters<typeof generateReport>[0]> = {}): string {
  return generateReport({
    manifest: buildManifest({ cycleId: 3 }),
    entries: entries(),
    tokenDecimals: 7,
    vaultContractId: VAULT_ID,
    network: 'testnet',
    tokenSymbol: 'SPLIT',
    generatedAt: new Date('2026-09-10T12:00:00.000Z'),
    ...overrides,
  });
}

describe('generateReport', () => {
  it('summarizes the cycle', () => {
    const content = report();
    expect(content).toContain('# SplitStream payout report - cycle 3');
    expect(content).toContain('- **Pool funded:** 10 SPLIT');
    expect(content).toContain('- **Contributors:** 3');
    expect(content).toContain('- **Issues closed:** 100');
    expect(content).toContain('- **Allocated:** 10 SPLIT');
    expect(content).toContain('- **Claimed so far:** 5 SPLIT (1/3 contributors)');
    expect(content).toContain('- **Vault contract:** `' + VAULT_ID + '`');
    expect(content).toContain('- **Manifest generated:** 2026-09-01T00:00:00.000Z');
  });

  it('renders the manifest source and generated time for auditing', () => {
    const content = report({
      manifestSource: 'https://raw.githubusercontent.com/org/repo/main/manifests/cycle-3.json',
      manifestGeneratedAt: '2026-09-02T03:04:05.000Z',
    });
    expect(content).toContain(
      '- **Manifest source:** `https://raw.githubusercontent.com/org/repo/main/manifests/cycle-3.json`',
    );
    expect(content).toContain('- **Manifest generated:** 2026-09-02T03:04:05.000Z');
  });

  it('emits a plain markdown table with one row per contributor, highest first', () => {
    const lines = report().split('\n');
    expect(lines).toContain('| GitHub | Stellar address | Issues closed | Amount | Claimed |');
    expect(lines).toContain('| --- | --- | ---: | ---: | :---: |');

    const rows = lines.filter((line) => line.startsWith('| @'));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('| @ada |');
    expect(rows[0]).toContain('| 50 |');
    expect(rows[0]).toContain('| 5 |');
    expect(rows[0]).toContain('| yes |');
    expect(rows[1]).toContain('| @grace |');
    expect(rows[1]).toContain('| no |');
    expect(rows[2]).toContain('| @linus |');
  });

  it('truncates addresses but keeps enough of them to identify the account', () => {
    const content = report();
    for (const address of [ADDRESS_A, ADDRESS_B, ADDRESS_C]) {
      expect(content).toContain(`\`${truncateAddress(address)}\``);
    }
    expect(content).not.toContain(ADDRESS_A);
  });

  it('normalizes prefixed and padded handles before display and sorting', () => {
    const input: ReportEntry[] = [
      { github: ' @linus ', address: ADDRESS_C, issuesClosed: 1, amount: 1n, claimed: false },
      { github: ' grace ', address: ADDRESS_B, issuesClosed: 1, amount: 1n, claimed: false },
      { github: '@ada', address: ADDRESS_A, issuesClosed: 1, amount: 1n, claimed: false },
    ];
    const rows = report({ entries: input }).split('\n').filter((line) => line.startsWith('| @'));
    expect(rows.map((line) => line.split(' | ')[0])).toEqual(['| @ada', '| @grace', '| @linus']);
    expect(input[0]!.github).toBe(' @linus ');
    expect(rows.join('\n')).not.toContain('@@');
  });

  it('preserves issue-count priority and sorts equivalent normalized handles deterministically', () => {
    const input: ReportEntry[] = [
      { github: ' @ada ', address: ADDRESS_B, issuesClosed: 1, amount: 1n, claimed: false },
      { github: 'ada', address: ADDRESS_A, issuesClosed: 1, amount: 1n, claimed: false },
      { github: ' @zebra ', address: ADDRESS_C, issuesClosed: 2, amount: 2n, claimed: false },
    ];
    const content = report({ entries: input });
    expect(content).toBe(report({ entries: [...input].reverse() }));
    expect(content.split('\n').find((line) => line.startsWith('| @'))).toContain('| @zebra |');
  });

  it('continues escaping table cells after normalization', () => {
    const content = report({ entries: [
      { github: ' @a|b\nname ', address: ADDRESS_A, issuesClosed: 1, amount: 1n, claimed: false },
    ] });
    expect(content).toContain('| @a\\|b name |');
  });

  it('reports the dust remainder only when there is dust', () => {
    expect(report()).not.toContain('of dust remains in the vault');
    expect(report({ manifest: buildManifest({ cycleId: 3, dustRemainder: '3' }) })).toContain(
      '0.0000003 SPLIT of dust remains in the vault',
    );
  });

  it('escapes table-breaking characters in a GitHub handle', () => {
    const content = report({
      entries: [{ github: 'a|b', address: ADDRESS_A, issuesClosed: 1, amount: 1n, claimed: false }],
    });
    expect(content).toContain('| @a\\|b |');
  });

  it('contains no HTML', () => {
    const content = report({
      manifest: buildManifest({ cycleId: 3, dustRemainder: '1' }),
      accountExplorerUrl: 'https://stellar.expert/explorer/testnet/contract/' + VAULT_ID,
    });
    // Requires a tag-name boundary (`<div>`, `<br/>`, `</div>`), so the
    // `<path-to-manifest.json>` placeholder in the reproduction snippet below
    // is not mistaken for markup.
    expect(content).not.toMatch(/<\/?[a-z][a-z0-9]*[\s/>]/i);
    expect(content).toContain('https://stellar.expert/explorer/testnet/contract/' + VAULT_ID);
  });

  it('tells a reader how to reproduce the numbers', () => {
    expect(report()).toContain('splitstream status --cycle 3 --manifest <path-to-manifest.json>');
    // With no known symbol the report says "tokens" rather than inventing one.
    expect(report({ tokenSymbol: undefined })).toContain('10 tokens');
  });

  it('records that the root matches the vault when the read succeeded', () => {
    const manifest = buildManifest({ cycleId: 3 });
    const content = report({
      manifest,
      cycleInfo: {
        cycleId: 3,
        root: manifest.merkleRoot,
        totalAmount: 10_000_000n,
        postedAt: 1_700_000_000n,
        claimsStarted: false,
        replaced: false,
        claimsOpenAt: 1_700_086_400n,
      },
    });
    expect(content).toContain('- **Root check:** matches the on-chain root');
    expect(content).toContain('challenge window closes 2023-11-15T22:13:20.000Z');
    expect(content).not.toContain('> **Warning:**');
  });

  it('warns loudly when the on-chain root differs from the manifest', () => {
    const manifest = buildManifest({ cycleId: 3 });
    const content = report({
      manifest,
      cycleInfo: {
        cycleId: 3,
        root: 'ab'.repeat(32),
        totalAmount: 10_000_000n,
        postedAt: 1_700_000_000n,
        claimsStarted: true,
        replaced: true,
        claimsOpenAt: 1_700_086_400n,
      },
    });
    expect(content).toContain('- **Root check:** MISMATCH');
    expect(content).toContain('> **Warning:** the on-chain root is');
    expect(content).toContain('would fail with InvalidProof');
  });

  it('states when the on-chain root was challenged and replaced', () => {
    const manifest = buildManifest({ cycleId: 3 });
    const content = report({
      manifest,
      cycleInfo: {
        cycleId: 3,
        root: manifest.merkleRoot,
        totalAmount: 10_000_000n,
        postedAt: 1_700_000_000n,
        claimsStarted: true,
        replaced: true,
        claimsOpenAt: 1_700_086_400n,
      },
    });
    expect(content).toContain('- **Root check:** matches the on-chain root');
    expect(content).toContain('root was challenged and replaced');
    expect(content).toContain('> **Warning:** the cycle root was challenged and replaced on-chain');
  });

  it('warns when the cycle has no posted root or could not be read', () => {
    expect(report({ cycleInfo: null })).toContain('has no root posted on-chain');
    expect(report({ cycleInfoError: 'RPC unavailable' })).toContain('RPC unavailable');
  });

  it('flags rows that were edited while the manifest root was left unchanged', () => {
    const honest = buildManifest({ cycleId: 3 });
    const tampered = {
      ...honest,
      entries: honest.entries.map((entry, index) =>
        index === 0 ? { ...entry, amount: entry.amount + 1n } : entry,
      ),
    };
    // Even with an on-chain root equal to the (unchanged) manifest root, the
    // rows no longer hash to it, so the report must not say "matches".
    const content = report({
      manifest: tampered,
      cycleInfo: {
        cycleId: 3,
        root: honest.merkleRoot,
        totalAmount: 10_000_000n,
        postedAt: 1_700_000_000n,
        claimsStarted: true,
        replaced: false,
        claimsOpenAt: 1_700_086_400n,
      },
    });
    expect(content).toContain('- **Root check:** MISMATCH - manifest rows do not hash to the manifest root');
    expect(content).toContain('> **Warning:** the rows in this manifest hash to');
    expect(content).not.toContain('matches the on-chain root');
  });

  it('does not flag an untampered manifest', () => {
    expect(report()).not.toContain('rows do not hash');
  });

  it('handles a cycle with no allocations', () => {
    const content = report({ entries: [] });
    expect(content).toContain('- **Contributors:** 0');
    expect(content).toContain('- **Claimed so far:** 0 SPLIT (0/0 contributors)');
  });
});

describe('summarizeReport', () => {
  it('counts claimed contributors from structured entries', () => {
    const summary = summarizeReport({
      entries: entries(),
      rootStatus: 'match',
      path: 'SPLITSTREAM_REPORT.md',
    });
    expect(summary).toEqual({
      claimed: 1,
      total: 3,
      rootStatus: 'match',
      path: 'SPLITSTREAM_REPORT.md',
    });
  });

  it('does not depend on markdown cell formatting', () => {
    const summary = summarizeReport({
      entries: [
        { github: 'yes', address: ADDRESS_A, issuesClosed: 1, amount: 1n, claimed: false },
        { github: '| yes |', address: ADDRESS_B, issuesClosed: 1, amount: 1n, claimed: true },
      ],
      rootStatus: 'mismatch',
      path: null,
    });
    expect(summary.claimed).toBe(1);
    expect(summary.total).toBe(2);
    expect(summary.rootStatus).toBe('mismatch');
    expect(summary.path).toBeNull();
  });
});

describe('writeReport', () => {
  it('writes the markdown next to the manifest by default name', () => {
    const manifestPath = writeManifestFile({ cycleId: 9 });
    const outPath = `${manifestPath}.report.md`;
    writeReport(outPath, report());
    expect(readFileSync(outPath, 'utf8')).toContain('# SplitStream payout report - cycle 3');
    expect(DEFAULT_REPORT_PATH).toBe('SPLITSTREAM_REPORT.md');
    expect(ROWS).toHaveLength(3);
  });

  it('creates missing parent directories for a nested --out path', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitstream-report-'));
    const outPath = join(root, 'reports', 'nested', 'cycle-3.md');

    writeReport(outPath, 'hello\n');

    expect(readFileSync(outPath, 'utf8')).toBe('hello\n');
  });

  it('replaces an existing report and leaves no temporary file behind', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitstream-report-'));
    const outPath = join(root, 'cycle-3.md');
    writeFileSync(outPath, 'old report that is much longer than the new one\n');

    writeReport(outPath, 'new\n');

    expect(readFileSync(outPath, 'utf8')).toBe('new\n');
    expect(readdirSync(root)).toEqual(['cycle-3.md']);
  });

  it('keeps the existing file intact and cleans up when the write fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'splitstream-report-'));
    // The target is a directory, so the final rename must fail.
    const outPath = join(root, 'cycle-3.md');
    mkdirSync(outPath);

    expect(() => writeReport(outPath, 'new\n')).toThrow();

    expect(readdirSync(root)).toEqual(['cycle-3.md']);
    expect(existsSync(outPath)).toBe(true);
  });
});

describe('runReport claim-status reads', () => {
  const spies: ReturnType<typeof vi.spyOn>[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function fakeClient(root: string | null) {
    const calls = { hasClaimed: 0 };
    const client = {
      getTokenDecimals: async () => 7,
      getCycleInfo: async (cycleId: number) =>
        root === null
          ? null
          : {
              cycleId,
              root,
              totalAmount: 100_000_000n,
              postedAt: 1_700_000_000n,
              claimsStarted: false,
              replaced: false,
              claimsOpenAt: 1_700_086_400n,
            },
      hasClaimed: async () => {
        calls.hasClaimed += 1;
        return false;
      },
    };
    return { client: client as never, calls };
  }

  function flags(manifest: string) {
    return {
      cycle: '7',
      manifest,
      stdout: true,
      rpcUrl: 'https://soroban-testnet.stellar.org',
      networkPassphrase: Networks.TESTNET,
      vault: VAULT_ID,
      token: TOKEN_ID,
    };
  }

  it('makes no hasClaimed calls when the cycle has no posted root', async () => {
    spies.push(vi.spyOn(process.stdout, 'write').mockImplementation(() => true));
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, calls } = fakeClient(null);

    const result = await runReport(flags(manifest), { client });

    expect(calls.hasClaimed).toBe(0);
    expect(result.content).toContain('has no root posted on-chain');
    expect(result.content).toContain('Claimed so far:** 0 tokens (0/3 contributors)');
  });

  it('still reads claim status when the root is posted', async () => {
    spies.push(vi.spyOn(process.stdout, 'write').mockImplementation(() => true));
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, calls } = fakeClient(fixtureRoot());

    await runReport(flags(manifest), { client });

    expect(calls.hasClaimed).toBe(3);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('mapWithConcurrency', () => {
  it('preserves input order however the work interleaves', async () => {
    const results = await mapWithConcurrency([5, 1, 4, 2, 3], 2, async (value) => {
      await new Promise((resolve) => setTimeout(resolve, value));
      return value * 2;
    });
    expect(results).toEqual([10, 2, 8, 4, 6]);
  });

  it('never exceeds the concurrency limit and handles an empty input', async () => {
    let inFlight = 0;
    let peak = 0;
    await mapWithConcurrency(Array.from({ length: 12 }, (_, index) => index), 3, async (value) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return value;
    });
    expect(peak).toBeLessThanOrEqual(3);
    await expect(mapWithConcurrency([], 4, async () => 1)).resolves.toEqual([]);
  });

  it('enforces max in-flight count and preserves order with deferred promises', async () => {
    const deferreds = Array.from({ length: 5 }, () => createDeferred<string>());
    const started: number[] = [];
    let inFlight = 0;
    let peak = 0;

    const run = mapWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await deferreds[item]!.promise;
      } finally {
        inFlight -= 1;
      }
    });

    await flushMicrotasks();
    expect(started).toEqual([0, 1]);
    expect(inFlight).toBe(2);

    // Resolve item 1 before item 0 to verify out-of-order completion preserves result order.
    deferreds[1]!.resolve('one');
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2]);
    expect(inFlight).toBe(2);

    deferreds[2]!.resolve('two');
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2, 3]);

    deferreds[0]!.resolve('zero');
    deferreds[3]!.resolve('three');
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2, 3, 4]);

    deferreds[4]!.resolve('four');
    await expect(run).resolves.toEqual(['zero', 'one', 'two', 'three', 'four']);
    expect(peak).toBe(2);
  });

  it.each([0, -3])('coerces non-positive limit %i to sequential execution', async (limit) => {
    const deferreds = Array.from({ length: 3 }, () => createDeferred<number>());
    const started: number[] = [];
    let inFlight = 0;
    let peak = 0;

    const run = mapWithConcurrency([0, 1, 2], limit, async (item) => {
      started.push(item);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await deferreds[item]!.promise;
      } finally {
        inFlight -= 1;
      }
    });

    await flushMicrotasks();
    expect(started).toEqual([0]);
    expect(inFlight).toBe(1);

    deferreds[0]!.resolve(10);
    await flushMicrotasks();
    expect(started).toEqual([0, 1]);

    deferreds[1]!.resolve(20);
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2]);

    deferreds[2]!.resolve(30);
    await expect(run).resolves.toEqual([10, 20, 30]);
    expect(peak).toBe(1);
  });

  it('propagates rejection and stops scheduling new work', async () => {
    const deferreds = Array.from({ length: 5 }, () => createDeferred<number>());
    const started: number[] = [];
    const failure = new Error('boom at index 0');

    const run = mapWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      return await deferreds[item]!.promise;
    });

    await flushMicrotasks();
    expect(started).toEqual([0, 1]);

    deferreds[0]!.reject(failure);
    await expect(run).rejects.toThrow(failure);

    // Even after the other in-flight task settles, items 2..4 must not be scheduled.
    deferreds[1]!.resolve(1);
    await flushMicrotasks();
    expect(started).toEqual([0, 1]);
  });
});

describe('runReport', () => {
  const spies: ReturnType<typeof vi.spyOn>[] = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function fakeReportClient(overrides: Record<string, unknown> = {}): SplitStreamClient {
    return {
      getTokenDecimals: async () => 7,
      getTokenSymbol: async () => 'USDC',
      getCycleInfo: async (cycleId: number) => ({
        cycleId,
        root: fixtureRoot(),
        totalAmount: 100_000_000n,
        postedAt: 1_700_000_000n,
        claimsStarted: false,
        replaced: false,
        claimsOpenAt: 1_700_086_400n,
      }),
      hasClaimed: async (_cycleId: number, address: string) => address === ADDRESS_A,
      ...overrides,
    } as unknown as SplitStreamClient;
  }

  it('threads the token symbol from getTokenSymbol into the rendered report', async () => {
    spies.push(vi.spyOn(process.stdout, 'write').mockReturnValue(true));
    const manifestPath = writeManifestFile({ cycleId: 3 });

    const result = await runReport(
      {
        cycle: '3',
        manifest: manifestPath,
        stdout: true,
        rpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: Networks.TESTNET,
        vault: VAULT_ID,
        token: TOKEN_ID,
      },
      { client: fakeReportClient() },
    );

    expect(result.path).toBeNull();
    expect(result.content).toContain('- **Pool funded:** 10 USDC');
    expect(result.content).toContain('- **Allocated:** 10 USDC');
    expect(result.content).toContain('- **Claimed so far:** 5 USDC (1/3 contributors)');
  });

  it('falls back to "tokens" when getTokenSymbol fails', async () => {
    spies.push(vi.spyOn(process.stdout, 'write').mockReturnValue(true));
    const manifestPath = writeManifestFile({ cycleId: 3 });

    const result = await runReport(
      {
        cycle: '3',
        manifest: manifestPath,
        stdout: true,
        rpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: Networks.TESTNET,
        vault: VAULT_ID,
        token: TOKEN_ID,
      },
      {
        client: fakeReportClient({
          getTokenSymbol: async () => {
            throw new Error('symbol not implemented');
          },
        }),
      },
    );

    expect(result.content).toContain('- **Pool funded:** 10 tokens');
    expect(result.content).toContain('- **Allocated:** 10 tokens');
  });
});
