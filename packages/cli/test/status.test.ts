import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SplitStreamClient, type CycleId, type CycleInfo } from '@splitstream/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkManifestRoot,
  checkReserveInvariant,
  collectStatus,
  cycleStatusText,
  printStatus,
  resolveCycleIds,
  rootCheckWarnings,
  serializeStatus,
  type StatusFlags,
} from '../src/commands/status.js';
import type { FetchTextLike } from '../src/manifest.js';
import {
  ADDRESS_A,
  ADDRESS_STRANGER,
  TOKEN_ID,
  VAULT_ID,
  buildManifest,
  fixtureRoot,
  manifestDirectory,
  writeManifestFile,
} from './fixtures.js';

const ROOT_3 = 'ab'.repeat(32);

/** A posted cycle whose 24h challenge window has long elapsed. */
const INFO_3: CycleInfo = {
  cycleId: 3,
  root: ROOT_3,
  totalAmount: 100_000_000n,
  postedAt: 1_700_000_000n,
  claimsStarted: false,
  replaced: false,
  claimsOpenAt: 1_700_086_400n,
};

/**
 * Only the methods `status` calls are implemented, and the cast is deliberate:
 * the point of these tests is the command's decisions, not the RPC plumbing
 * (which `packages/sdk` already covers).
 */
function fakeClient(overrides: Record<string, unknown> = {}): SplitStreamClient {
  return {
    getTokenDecimals: async () => 7,
    getTokenSymbol: async () => 'SPLIT',
    getReserveBalance: async () => 5_000_000_000n,
    getTotalCredited: async () => 12_345_678n,
    getVestingReserved: async () => 9_000_000n,
    getAvailableFunds: async () => 4_978_654_322n,
    getCycleInfo: async (cycleId: number) => (cycleId === 3 ? INFO_3 : null),
    hasClaimed: async (cycleId: number, address: string) => cycleId === 3 && address === ADDRESS_A,
    getBalance: async () => 12_345_678n,
    getVesting: async () => ({
      total: 10_000_000n,
      claimed: 1_000_000n,
      startLedger: 100,
      durationLedgers: 50,
    }),
    ...overrides,
  } as unknown as SplitStreamClient;
}

const spies: ReturnType<typeof vi.spyOn>[] = [];

/** Captures everything `printStatus` writes, so output assertions are cheap. */
function captureStdout(): () => string {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  spies.push(spy);
  return () => chunks.join('');
}

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const META = {
  network: 'testnet',
  rpcUrl: 'https://soroban-testnet.stellar.org',
  vaultContractId: VAULT_ID,
  tokenContractId: TOKEN_ID,
};

describe('resolveCycleIds', () => {
  it('pins a single cycle with --cycle', () => {
    expect(resolveCycleIds({ cycle: '12' })).toEqual([12]);
  });

  it('counts back from the highest known manifest', () => {
    const cwd = manifestDirectory([3, 5]);
    expect(resolveCycleIds({ cycles: '3' }, cwd)).toEqual([3, 4, 5]);
  });

  it('never asks for a negative cycle id', () => {
    const cwd = manifestDirectory([1]);
    expect(resolveCycleIds({ cycles: '5' }, cwd)).toEqual([0, 1]);
  });

  it('rejects malformed ranges', () => {
    expect(() => resolveCycleIds({ cycle: '-1' })).toThrow(/non-negative/);
    expect(() => resolveCycleIds({ cycles: '0' })).toThrow(/between 1 and 200/);
    expect(() => resolveCycleIds({ cycles: '1000' })).toThrow(/between 1 and 200/);
  });

  it('preserves a cycle id above Number.MAX_SAFE_INTEGER', () => {
    expect(resolveCycleIds({ cycle: '18446744073709551615' })).toEqual([
      18_446_744_073_709_551_615n,
    ]);
    expect(() => resolveCycleIds({ cycle: '18446744073709551616' })).toThrow(/u64/);
  });
});

describe('cycleStatusText', () => {
  it('marks a replaced root inside the challenge window and keeps its opens timestamp', () => {
    const cycle = {
      cycleId: 3,
      info: { ...INFO_3, replaced: true, claimsOpenAt: 4_102_444_800n },
      hasClaimed: null,
    };
    expect(cycleStatusText(cycle)).toBe(
      'replaced; challenge window (opens 2100-01-01T00:00:00.000Z)',
    );
  });

  it('marks a replaced root after the challenge window', () => {
    const cycle = {
      cycleId: 3,
      info: { ...INFO_3, replaced: true },
      hasClaimed: null,
    };
    expect(cycleStatusText(cycle)).toBe('replaced; claims open');
    expect(cycleStatusText({ ...cycle, info: INFO_3 })).toBe('claims open');
  });
});

describe('collectStatus', () => {
  it('authenticates private manifests without including the token in status output', async () => {
    const token = 'status-private-token';
    const json = readFileSync(writeManifestFile({ cycleId: 3 }), 'utf8');
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => json }));
    vi.stubGlobal('fetch', fetch);
    try {
      const result = await collectStatus(fakeClient(), { cycle: '3', repo: 'owner/private' }, META, process.cwd(), token);
      expect(result.manifest?.cycleId).toBe(3);
      expect(fetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/owner/private/contents/manifests/cycle-3.json?ref=main',
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: `Bearer ${token}` }) }),
      );
      expect(serializeStatus(result)).not.toContain(token);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the maintainer aggregate, including the last manifest summary', async () => {
    const flags: StatusFlags = { cycles: '2', cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const result = await collectStatus(fakeClient(), flags, META);

    expect(result.network).toBe('testnet');
    expect(result.tokenDecimals).toBe(7);
    expect(result.tokenSymbol).toBe('SPLIT');
    expect(result.reserveBalance).toBe(5_000_000_000n);
    expect(result.availableFunds).toBe(4_978_654_322n);
    expect(result.totalCredited).toBe(12_345_678n);
    expect(result.vestingReserved).toBe(9_000_000n);
    expect(result.cycles).toEqual([{ cycleId: 3, info: INFO_3, hasClaimed: null }]);
    expect(result.contributor).toBeNull();
    expect(result.manifest?.contributorCount).toBe(3);
    expect(result.manifestError).toBeNull();
  });

  it('adds the contributor position and splits claimed from pending cycles', async () => {
    const flags: StatusFlags = { cycle: '3', contributor: ADDRESS_A };
    const result = await collectStatus(fakeClient(), flags, META);

    expect(result.cycles[0]?.hasClaimed).toBe(true);
    expect(result.contributor?.balance).toBe(12_345_678n);
    expect(result.contributor?.claimedCycles).toEqual([3]);
    expect(result.contributor?.pendingCycles).toEqual([]);
    expect(result.contributor?.challengeCycles).toEqual([]);
    expect(result.contributor?.vesting?.startLedger).toBe(100);
  });

  it('lists a posted, unclaimed cycle as pending', async () => {
    const client = fakeClient({ hasClaimed: async () => false });
    const result = await collectStatus(client, { cycle: '3', contributor: ADDRESS_STRANGER }, META);
    expect(result.contributor?.pendingCycles).toEqual([3]);
    expect(result.contributor?.claimedCycles).toEqual([]);
  });

  it('separates cycles still inside the 24h challenge window from claimable ones', async () => {
    const future = BigInt(Math.floor(Date.now() / 1000) + 3_600);
    const client = fakeClient({
      getCycleInfo: async (cycleId: number) =>
        cycleId === 3
          ? { ...INFO_3, postedAt: future, claimsOpenAt: future + 86_400n }
          : null,
      hasClaimed: async () => false,
    });
    const result = await collectStatus(client, { cycle: '3', contributor: ADDRESS_A }, META);
    expect(result.contributor?.pendingCycles).toEqual([]);
    expect(result.contributor?.challengeCycles).toEqual([3]);
  });

  it('does not query claim status for a contributor when no root is posted', async () => {
    let called = false;
    const client = fakeClient({
      hasClaimed: async () => {
        called = true;
        return false;
      },
    });
    const result = await collectStatus(client, { cycle: '9', contributor: ADDRESS_A }, META);
    expect(called).toBe(false);
    expect(result.cycles[0]?.hasClaimed).toBeNull();
    expect(result.cycles[0]?.info).toBeNull();
  });

  it('treats a missing manifest from local discovery as "no extra context" rather than an error', async () => {
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3' },
      META,
      manifestDirectory([]),
    );
    expect(result.manifest).toBeNull();
    expect(result.manifestError).toBeNull();
    expect(result.manifestNotFoundSource).toBeNull();
  });

  it('reports a missing manifest in an explicitly requested local --repo directory', async () => {
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3', repo: manifestDirectory([]) },
      META,
    );
    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/no cycle-3\.json found under/);
    expect(result.manifestNotFoundSource).toBe('local-repo');
  });

  it('distinguishes an unreadable explicit --manifest path from a missing local manifest', async () => {
    const missing = join(tmpdir(), 'splitstream-definitely-missing-manifest.json');
    const result = await collectStatus(fakeClient(), { cycle: '3', manifest: missing }, META);

    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/could not read the manifest at/);
    expect(result.manifestError).toContain(missing);
    expect(result.manifestNotFoundSource).toBe('explicit-manifest');
  });

  it('distinguishes a remote --repo 404 from "no local manifest found", keeping the HTTP reason', async () => {
    const fetchImpl: FetchTextLike = async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    });
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3', repo: 'owner/name' },
      META,
      process.cwd(),
      { manifestFetchImpl: fetchImpl },
    );

    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/HTTP 404/);
    expect(result.manifestError).toContain('raw.githubusercontent.com/owner/name/main/manifests/cycle-3.json');
    expect(result.manifestNotFoundSource).toBe('remote-repo');
  });

  it('distinguishes a remote --repo network failure, keeping the underlying error text', async () => {
    const fetchImpl: FetchTextLike = async () => {
      throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com');
    };
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3', repo: 'owner/name' },
      META,
      process.cwd(),
      { manifestFetchImpl: fetchImpl },
    );

    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/could not reach GitHub.*ENOTFOUND/s);
    expect(result.manifestNotFoundSource).toBe('remote-repo');
  });

  it('reports synthetic inconsistent reserve amounts instead of passing them through silently', async () => {
    const client = fakeClient({ getAvailableFunds: async () => 1n });
    const result = await collectStatus(client, { cycle: '3' }, META, manifestDirectory([]));

    expect(result.reserveInvariant?.ok).toBe(false);
    expect(result.reserveInvariant?.expectedAvailableFunds).toBe(4_978_654_322n);
    expect(result.reserveInvariant?.discrepancy).toBe(1n - 4_978_654_322n);
    expect(result.reserveInvariant?.balanceBelowLiabilities).toBe(false);
  });

  it('surfaces a malformed manifest instead of pretending it is missing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-bad-manifest-'));
    const path = join(directory, 'cycle-3.json');
    writeFileSync(path, '{"cycleId": 3, "entries": "not-an-array"}', 'utf8');

    const result = await collectStatus(fakeClient(), { cycle: '3', manifest: path }, META);

    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/entries must be an array/);
    expect(result.manifestNotFoundSource).toBeNull();
  });
});

describe('checkReserveInvariant', () => {
  const consistent = {
    reserveBalance: 5_000_000_000n,
    totalCredited: 12_345_678n,
    vestingReserved: 9_000_000n,
    availableFunds: 4_978_654_322n,
  };

  it('passes when balance = credited + vesting + available', () => {
    const check = checkReserveInvariant(consistent);
    expect(check.ok).toBe(true);
    expect(check.expectedAvailableFunds).toBe(4_978_654_322n);
    expect(check.discrepancy).toBe(0n);
    expect(check.balanceBelowLiabilities).toBe(false);
  });

  it('fails when available funds do not reconcile with the other three amounts', () => {
    const check = checkReserveInvariant({ ...consistent, availableFunds: 4_978_654_323n });
    expect(check.ok).toBe(false);
    expect(check.expectedAvailableFunds).toBe(4_978_654_322n);
    expect(check.discrepancy).toBe(1n);
    expect(check.balanceBelowLiabilities).toBe(false);
  });

  it('fails when the balance is below credited + vesting, even if available matches the subtraction', () => {
    const check = checkReserveInvariant({
      reserveBalance: 100n,
      totalCredited: 60n,
      vestingReserved: 50n,
      availableFunds: -10n,
    });
    expect(check.ok).toBe(false);
    expect(check.balanceBelowLiabilities).toBe(true);
    expect(check.discrepancy).toBe(0n);
  });

  it('flags both failures at once for a thoroughly inconsistent synthetic result', () => {
    const check = checkReserveInvariant({
      reserveBalance: 100n,
      totalCredited: 60n,
      vestingReserved: 50n,
      availableFunds: 999n,
    });
    expect(check.ok).toBe(false);
    expect(check.balanceBelowLiabilities).toBe(true);
    expect(check.expectedAvailableFunds).toBe(-10n);
    expect(check.discrepancy).toBe(1_009n);
  });
});

describe('printStatus', () => {
  it('shows a passing reserve check and no invariant warning when amounts reconcile', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const result = await collectStatus(fakeClient(), flags, META);
    const output = captureStdout();

    printStatus(result);

    const printed = output();
    expect(printed).toContain('ok (balance = credited + vesting + available)');
    expect(printed).not.toContain('INCONSISTENT');
    expect(printed).not.toContain('does not reconcile');
  });

  it('warns when available funds do not reconcile, naming the separate-RPC caveat', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const client = fakeClient({ getAvailableFunds: async () => 1n });
    const result = await collectStatus(client, flags, META);
    const output = captureStdout();

    printStatus(result);

    const printed = output();
    expect(printed).toContain('INCONSISTENT - see warning below');
    expect(printed).toContain('vault reserve invariant does not reconcile');
    expect(printed).toContain('separate RPC calls');
    expect(printed).toContain('re-run status to confirm');
  });

  it('warns when the token balance is below credited + vesting liabilities', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const client = fakeClient({ getReserveBalance: async () => 100n });
    const result = await collectStatus(client, flags, META);
    const output = captureStdout();

    printStatus(result);

    const printed = output();
    expect(printed).toContain('vault reserve invariant violated');
    expect(printed).toContain('less than');
    expect(printed).toContain('credited + vesting liabilities');
  });

  it('reports a remote --repo failure as a fetch failure, not "no local manifest found"', async () => {
    const fetchImpl: FetchTextLike = async () => ({
      ok: false,
      status: 404,
      text: async () => 'Not Found',
    });
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3', repo: 'owner/name' },
      META,
      process.cwd(),
      { manifestFetchImpl: fetchImpl },
    );
    const output = captureStdout();

    printStatus(result);

    const printed = output();
    expect(printed).toContain('could not be fetched from the remote repository (--repo)');
    expect(printed).toContain('HTTP 404');
    expect(printed).not.toContain('no local manifest found');
    expect(printed).not.toContain('could not be parsed');
  });

  it('reports an explicit --manifest failure with the requested-path wording', async () => {
    const missing = join(tmpdir(), 'splitstream-definitely-missing-manifest.json');
    const result = await collectStatus(fakeClient(), { cycle: '3', manifest: missing }, META);
    const output = captureStdout();

    printStatus(result);

    const printed = output();
    expect(printed).toContain('requested --manifest path could not be read');
    expect(printed).toContain(missing);
    expect(printed).not.toContain('no local manifest found');
  });

  it('keeps the "no local manifest found" wording for plain local discovery', async () => {
    const result = await collectStatus(fakeClient(), { cycle: '3' }, META, manifestDirectory([]));
    const output = captureStdout();

    printStatus(result);

    expect(output()).toContain('no local manifest found');
  });
  it('falls back to null tokenSymbol when getTokenSymbol fails', async () => {
    const client = fakeClient({
      getTokenSymbol: async () => {
        throw new Error('symbol not supported');
      },
    });
    const result = await collectStatus(client, { cycle: '3', repo: manifestDirectory([]) }, META);
    expect(result.tokenSymbol).toBeNull();
  });

  it('rejects an invalid --contributor address before making any RPC calls', async () => {
    const spy = vi.fn();
    const client = {
      getTokenDecimals: spy,
      getTokenSymbol: spy,
      getReserveBalance: spy,
      getTotalCredited: spy,
      getVestingReserved: spy,
      getAvailableFunds: spy,
      getCycleInfo: spy,
      hasClaimed: spy,
      getBalance: spy,
      getVesting: spy,
    } as unknown as SplitStreamClient;

    await expect(
      collectStatus(client, { cycle: '3', contributor: 'GABC' }, META),
    ).rejects.toThrow(/GABC/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('manifest root check', () => {
  /** A client whose cycle 3 stores exactly the root the fixture rows hash to. */
  const postedClient = () =>
    fakeClient({
      getCycleInfo: async (cycleId: number) =>
        cycleId === 3 ? { ...INFO_3, root: fixtureRoot() } : null,
    });

  it('reports a match when rows, manifest root and on-chain root agree', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const result = await collectStatus(postedClient(), flags, META);

    const check = result.manifest?.rootCheck;
    expect(check).toEqual({
      status: 'match',
      manifestRoot: fixtureRoot(),
      recomputedRoot: fixtureRoot(),
      onChainRoot: fixtureRoot(),
      onChainChecked: true,
    });
    expect(rootCheckWarnings(check!, 3)).toEqual([]);
  });

  it('flags a stale manifest whose root differs from the on-chain root', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const result = await collectStatus(fakeClient(), flags, META);

    const check = result.manifest!.rootCheck;
    expect(check.status).toBe('mismatch');
    expect(check.recomputedRoot).toBe(check.manifestRoot);
    expect(check.onChainRoot).toBe(ROOT_3);

    const warnings = rootCheckWarnings(check, 3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/on-chain root .* does not match the manifest root/);
  });

  it('flags a tampered manifest even when its published root matches the chain', async () => {
    const tampered = 'cd'.repeat(32);
    const client = fakeClient({
      getCycleInfo: async (cycleId: number) => (cycleId === 3 ? { ...INFO_3, root: tampered } : null),
    });
    const flags: StatusFlags = {
      cycle: '3',
      manifest: writeManifestFile({ cycleId: 3, merkleRoot: tampered }),
    };
    const result = await collectStatus(client, flags, META);

    const check = result.manifest!.rootCheck;
    expect(check.status).toBe('mismatch');
    expect(check.recomputedRoot).toBe(fixtureRoot());
    expect(check.onChainRoot).toBe(tampered);

    const warnings = rootCheckWarnings(check, 3);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/does not match the tree recomputed from its own rows/);
  });

  it('warns when the manifest cycle has no root posted on-chain', async () => {
    const flags: StatusFlags = { cycle: '9', manifest: writeManifestFile({ cycleId: 9 }) };
    const result = await collectStatus(fakeClient(), flags, META);

    const check = result.manifest!.rootCheck;
    expect(check.status).toBe('unposted');
    expect(check.onChainRoot).toBeNull();
    expect(check.onChainChecked).toBe(true);
    expect(rootCheckWarnings(check, 9)).toEqual([
      expect.stringMatching(/cycle 9 has no root posted on-chain/),
    ]);
  });

  it('does not compare against the chain when the manifest cycle is not displayed', () => {
    const check = checkManifestRoot(buildManifest({ cycleId: 7 }), [
      { cycleId: 3, info: INFO_3, hasClaimed: null },
    ]);

    expect(check.status).toBe('unchecked');
    expect(check.onChainChecked).toBe(false);
    expect(check.onChainRoot).toBeNull();
    expect(rootCheckWarnings(check, 7)).toEqual([]);
  });

  it('matches a displayed cycle by value whether its id is a number or a bigint', () => {
    const manifest = buildManifest({ cycleId: 3 });
    const check = checkManifestRoot(manifest, [
      { cycleId: 3n, info: { ...INFO_3, root: fixtureRoot() }, hasClaimed: null },
    ]);

    expect(check.status).toBe('match');
    expect(check.onChainChecked).toBe(true);
  });

  it('reports a --manifest for another cycle as a manifest error, not a root check', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 7 }) };
    const result = await collectStatus(fakeClient(), flags, META);

    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/cycleId is 7, expected 3/);
  });

  it('treats a manifest with no rows as unverifiable rather than throwing', () => {
    const manifest = { ...buildManifest({ cycleId: 3 }), entries: [] };
    const check = checkManifestRoot(manifest, [{ cycleId: 3, info: INFO_3, hasClaimed: null }]);

    expect(check.status).toBe('mismatch');
    expect(check.recomputedRoot).toBeNull();
    expect(rootCheckWarnings(check, 3)[0]).toMatch(/could not be hashed/);
  });

  it('includes the root check in the JSON output', async () => {
    const flags: StatusFlags = { cycle: '9', manifest: writeManifestFile({ cycleId: 9 }) };
    const result = await collectStatus(fakeClient(), flags, META);
    const parsed = JSON.parse(serializeStatus(result)) as { manifest: Record<string, unknown> };
    expect(parsed.manifest.rootCheck).toMatchObject({ status: 'unposted', onChainRoot: null });
  });
});

describe('printStatus', () => {
  const spies: ReturnType<typeof vi.spyOn>[] = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function captureStdout(): () => string {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    spies.push(spy);
    return () => chunks.join('');
  }

  it('prints a warning next to the summary when the manifest is stale', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const result = await collectStatus(fakeClient(), flags, META);

    const output = captureStdout();
    printStatus(result);

    expect(output()).toContain('Last known cycle 3');
    expect(output()).toContain('MISMATCH');
    expect(output()).toMatch(/WARNING.*on-chain root/);
  });

  it('prints no root warning when everything matches', async () => {
    const client = fakeClient({
      getCycleInfo: async (cycleId: number) =>
        cycleId === 3 ? { ...INFO_3, root: fixtureRoot() } : null,
    });
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const result = await collectStatus(client, flags, META);

    const output = captureStdout();
    printStatus(result);

    expect(output()).toContain('matches the on-chain root');
    expect(output()).not.toContain('WARNING');
  });

  it('tells the operator how to check a manifest outside the displayed cycles', async () => {
    const flags: StatusFlags = { cycle: '3', manifest: writeManifestFile({ cycleId: 3 }) };
    const collected = await collectStatus(fakeClient(), flags, META);
    // collectStatus only loads manifests for a displayed cycle, so build the
    // out-of-range case directly to cover the printer's hint.
    const result = {
      ...collected,
      manifest: {
        ...collected.manifest!,
        cycleId: 7,
        rootCheck: checkManifestRoot(buildManifest({ cycleId: 7 }), collected.cycles),
      },
    };

    const output = captureStdout();
    printStatus(result);

    expect(output()).toContain('not checked against the chain');
    expect(output()).toContain('splitstream status --cycle 7');
  });
});

describe('serializeStatus', () => {
  it('emits amounts as decimal strings', async () => {
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3', contributor: ADDRESS_A },
      META,
    );
    const parsed = JSON.parse(serializeStatus(result)) as Record<string, unknown>;
    expect(parsed.tokenSymbol).toBe('SPLIT');
    expect(parsed.reserveBalance).toBe('5000000000');
    expect(parsed.availableFunds).toBe('4978654322');
    expect(parsed.totalCredited).toBe('12345678');
    expect(parsed.vestingReserved).toBe('9000000');
    expect(parsed.reserveInvariant).toEqual({
      ok: true,
      expectedAvailableFunds: '4978654322',
      discrepancy: '0',
      balanceBelowLiabilities: false,
    });
    expect(parsed.manifestNotFoundSource).toBeNull();

    const cycles = parsed.cycles as Array<Record<string, unknown>>;
    const info = cycles[0]?.info as Record<string, unknown>;
    expect(info.totalAmount).toBe('100000000');
    expect(info.claimsOpenAt).toBe('1700086400');

    const contributor = parsed.contributor as Record<string, unknown>;
    expect(contributor.balance).toBe('12345678');
    const vesting = contributor.vesting as Record<string, unknown>;
    expect(vesting.total).toBe('10000000');
    expect(vesting.claimed).toBe('1000000');
  });

  it('serializes a bigint cycle id as a decimal string', async () => {
    const large = 18_446_744_073_709_551_615n;
    const client = fakeClient({
      getCycleInfo: async (cycleId: CycleId) =>
        cycleId === large ? { ...INFO_3, cycleId } : null,
      hasClaimed: async () => false,
    });

    const result = await collectStatus(
      client,
      { cycle: large.toString(), contributor: ADDRESS_A },
      META,
    );
    expect(result.cycles[0]?.cycleId).toBe(large);

    const parsed = JSON.parse(serializeStatus(result)) as {
      cycles: Array<{ cycleId: unknown }>;
      contributor: { pendingCycles: unknown[] };
    };
    expect(parsed.cycles[0]?.cycleId).toBe(large.toString());
    expect(parsed.contributor.pendingCycles).toEqual([large.toString()]);
  });
});
