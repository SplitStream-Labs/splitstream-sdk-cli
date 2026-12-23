import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SplitStreamClient, type CycleId, type CycleInfo } from '@splitstream/sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  collectStatus,
  cycleStatusText,
  resolveCycleIds,
  serializeStatus,
  type StatusFlags,
} from '../src/commands/status.js';
import {
  ADDRESS_A,
  ADDRESS_STRANGER,
  TOKEN_ID,
  VAULT_ID,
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

  it('treats a missing manifest as "no extra context" rather than an error', async () => {
    const result = await collectStatus(
      fakeClient(),
      { cycle: '3', repo: manifestDirectory([]) },
      META,
    );
    expect(result.manifest).toBeNull();
    expect(result.manifestError).toBeNull();
  });

  it('surfaces a malformed manifest instead of pretending it is missing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-bad-manifest-'));
    const path = join(directory, 'cycle-3.json');
    writeFileSync(path, '{"cycleId": 3, "entries": "not-an-array"}', 'utf8');

    const result = await collectStatus(fakeClient(), { cycle: '3', manifest: path }, META);

    expect(result.manifest).toBeNull();
    expect(result.manifestError).toMatch(/entries must be an array/);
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
