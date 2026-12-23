import { Account, Asset, BASE_FEE, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runClaimVested, type ClaimVestedFlags } from '../src/commands/claimVested.js';
import { ADDRESS_A, SECRET_A, TOKEN_ID, VAULT_ID, writeManifestFile } from './fixtures.js';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const HASH = 'ab'.repeat(32);

/** A real, unsigned transaction: the local signer signs it for real. */
function dummyTransaction(source: string) {
  return new TransactionBuilder(new Account(source, '1'), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: source, asset: Asset.native(), amount: '1' }))
    .setTimeout(30)
    .build();
}

interface FakeClientOptions {
  /** Vesting schedule the fake vault returns; null means no schedule. */
  vesting: { total: bigint; claimed: bigint; startLedger: number; durationLedgers: number } | null;
  /** Address the fake client pretends to serve. */
  contributor?: string;
}

function fakeClient(options: FakeClientOptions) {
  const built: string[] = [];
  const submitted: string[] = [];

  const client = {
    getTokenDecimals: async () => 7,
    getVesting: async () => options.vesting,
    buildClaimVestedTx: async (address: string) => {
      built.push('claim_vested');
      return dummyTransaction(address);
    },
    submitSigned: async (signedXdr: string) => {
      submitted.push(signedXdr);
      return { hash: HASH, status: 'SUCCESS' as const };
    },
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { client: client as never, built, submitted };
}

function baseFlags(extra: Partial<ClaimVestedFlags> = {}): ClaimVestedFlags {
  return {
    wallet: 'local',
    yes: true,
    rpcUrl: RPC_URL,
    networkPassphrase: Networks.TESTNET,
    vault: VAULT_ID,
    token: TOKEN_ID,
    ...extra,
  };
}

function captureStdout(): () => string {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  spies.push(spy);
  return () => chunks.join('');
}

const spies: ReturnType<typeof vi.spyOn>[] = [];

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  vi.unstubAllEnvs();
});

describe('runClaimVested', () => {
  it('reads the vesting schedule, signs claim_vested and reports the explorer link', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    writeManifestFile({ cycleId: 7 });
    const { client, built, submitted } = fakeClient({
      vesting: { total: 10_000_000n, claimed: 3_000_000n, startLedger: 100, durationLedgers: 50 },
    });
    const output = captureStdout();

    await runClaimVested(baseFlags({ contributor: ADDRESS_A }), { client });

    expect(built).toEqual(['claim_vested']);
    expect(submitted).toHaveLength(1);
    const printed = output();
    expect(printed).toContain('Claim vested for');
    expect(printed).toContain('1 tokens'); // vested total (10_000_000 base units at 7 decimals)
    expect(printed).toContain('0.3 tokens'); // already claimed
    expect(printed).toContain('0.7 tokens'); // claimable now
    expect(printed).toContain('claim_vested');
    expect(printed).toContain(HASH);
    expect(printed).toContain(`https://stellar.expert/explorer/testnet/tx/${HASH}`);
  });

  it('refuses to submit when there is no vesting schedule', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient({ vesting: null });

    await expect(
      runClaimVested(baseFlags({ contributor: ADDRESS_A }), { client }),
    ).rejects.toThrow(/has no vesting schedule/);
    expect(built).toEqual([]);
  });

  it('refuses to submit when the full vesting schedule is already claimed', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient({
      vesting: { total: 10_000_000n, claimed: 10_000_000n, startLedger: 100, durationLedgers: 50 },
    });

    await expect(
      runClaimVested(baseFlags({ contributor: ADDRESS_A }), { client }),
    ).rejects.toThrow(/already claimed their full vesting schedule/);
    expect(built).toEqual([]);
  });

  it('does not submit anything when the user declines the confirmation', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    writeManifestFile({ cycleId: 7 });
    const { client, submitted } = fakeClient({
      vesting: { total: 10_000_000n, claimed: 3_000_000n, startLedger: 100, durationLedgers: 50 },
    });
    const output = captureStdout();

    await runClaimVested(baseFlags({ contributor: ADDRESS_A, yes: false }), {
      client,
      confirm: async () => false,
    });

    expect(submitted).toHaveLength(0);
    expect(output()).toContain('aborted before signing');
  });
});
