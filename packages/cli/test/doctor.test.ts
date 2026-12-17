import { afterEach, describe, expect, it, vi } from 'vitest';

import { runDoctor, serializeDoctor, type DoctorFlags } from '../src/commands/doctor.js';
import { TOKEN_ID, VAULT_ID } from './fixtures.js';

const RPC_URL = 'https://soroban-testnet.stellar.org';

/** A stubbed client that never dials Soroban RPC. */
function stubClient(overrides: Record<string, unknown> = {}) {
  return {
    server: { getLatestLedger: async () => ({} as never) },
    getTokenDecimals: async () => 7,
    getReserveBalance: async () => 5_000_000_000n,
    getTotalCredited: async () => 12_345_678n,
    getVestingReserved: async () => 9_000_000n,
    getAvailableFunds: async () => 4_978_654_322n,
    ...overrides,
  } as never;
}

function baseFlags(extra: Partial<DoctorFlags> = {}): DoctorFlags {
  return { rpcUrl: RPC_URL, networkPassphrase: 'Test SDF Network ; September 2015', ...extra };
}

const chainEnv = {
  RPC_URL,
  PASSPHRASE: 'Test SDF Network ; September 2015',
};

function stubChainEnv(): void {
  vi.stubEnv('SPLITSTREAM_RPC_URL', chainEnv.RPC_URL);
  vi.stubEnv('SPLITSTREAM_NETWORK_PASSPHRASE', chainEnv.PASSPHRASE);
  vi.stubEnv('SPLITSTREAM_VAULT_CONTRACT_ID', VAULT_ID);
  vi.stubEnv('SPLITSTREAM_TOKEN_CONTRACT_ID', TOKEN_ID);
}

function clearChainEnv(): void {
  for (const name of [
    'SPLITSTREAM_RPC_URL',
    'SPLITSTREAM_NETWORK_PASSPHRASE',
    'SPLITSTREAM_VAULT_CONTRACT_ID',
    'SPLITSTREAM_TOKEN_CONTRACT_ID',
  ]) {
    vi.stubEnv(name, '');
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('runDoctor', () => {
  it('passes every check when the chain is configured and reads succeed', async () => {
    stubChainEnv();
    const result = await runDoctor(baseFlags(), { client: stubClient() });

    expect(result.ok).toBe(true);
    expect(result.rpcUrl).toBe(RPC_URL);
    for (const check of result.checks) {
      expect(check.status).toBe('pass');
    }
  });

  it('fails the configured-field checks when chain config is missing', async () => {
    clearChainEnv();
    const result = await runDoctor(baseFlags({ rpcUrl: undefined }), { client: stubClient() });

    expect(result.ok).toBe(false);
    const byName = Object.fromEntries(result.checks.map((c) => [c.check, c]));
    expect(byName['RPC URL configured']!.status).toBe('fail');
    expect(byName['network passphrase configured']!.status).toBe('pass'); // flag still set
    expect(byName['vault contract id']!.status).toBe('fail');
    expect(byName['token contract id']!.status).toBe('fail');
    expect(byName['RPC reachable (latest ledger)']!.status).toBe('fail');
    expect(byName['RPC reachable (latest ledger)']!.detail).toContain('skipped');
  });

  it('fails a single check when a contract read throws, but keeps running', async () => {
    stubChainEnv();
    const failing = stubClient({
      getVestingReserved: async () => {
        throw new Error('contract read failed');
      },
    });
    const result = await runDoctor(baseFlags(), { client: failing });

    expect(result.ok).toBe(false);
    const byName = Object.fromEntries(result.checks.map((c) => [c.check, c]));
    expect(byName['vesting liability readable']!.status).toBe('fail');
    expect(byName['vesting liability readable']!.detail).toBe('contract read failed');
    expect(byName['token decimals readable']!.status).toBe('pass');
    expect(byName['RPC reachable (latest ledger)']!.status).toBe('pass');
  });

  it('reports invalid contract ids as failures without constructing a client', async () => {
    vi.stubEnv('SPLITSTREAM_RPC_URL', RPC_URL);
    vi.stubEnv('SPLITSTREAM_NETWORK_PASSPHRASE', chainEnv.PASSPHRASE);
    vi.stubEnv('SPLITSTREAM_VAULT_CONTRACT_ID', 'not-a-contract-id');
    vi.stubEnv('SPLITSTREAM_TOKEN_CONTRACT_ID', TOKEN_ID);

    const result = await runDoctor(baseFlags());

    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.check === 'vault contract id')?.status).toBe('fail');
  });

  it('serializes to JSON including every check and the overall flag', async () => {
    stubChainEnv();
    const result = await runDoctor({ json: true } as DoctorFlags, { client: stubClient() });
    const json = serializeDoctor(result);
    const parsed = JSON.parse(json);

    expect(parsed.ok).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(parsed.checks.length).toBeGreaterThan(0);
    expect(parsed.checks.every((check: { status: string }) => check.status === 'pass')).toBe(true);
  });
});
