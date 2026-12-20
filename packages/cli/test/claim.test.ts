import { Account, Asset, BASE_FEE, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runClaim, resolveClaimant, type ClaimFlags } from '../src/commands/claim.js';
import { buildClaimProof, bytesToHex, computeMerkleRoot, parseManifest } from '@splitstream/sdk';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADDRESS_A,
  ADDRESS_STRANGER,
  SECRET_A,
  TOKEN_ID,
  VAULT_ID,
  fixtureRoot,
  writeManifestFile,
} from './fixtures.js';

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
  alreadyClaimed?: boolean;
  /** Address the fake client pretends to serve. */
  contributor?: string;
  /** Root the fake vault has stored; defaults to the fixture manifest's root. */
  onChainRoot?: string | null;
  /** Unix time the fake cycle was posted; defaults to well outside the window. */
  postedAt?: bigint;
}

function fakeClient(options: FakeClientOptions = {}) {
  const built: string[] = [];
  const submitted: string[] = [];
  const checked: string[] = [];
  const contributor = options.contributor ?? ADDRESS_A;

  const onChainRoot = options.onChainRoot === undefined ? fixtureRoot() : options.onChainRoot;
  const postedAt = options.postedAt ?? 1_700_000_000n;

  const client = {
    getTokenDecimals: async () => 7,
    getCycleInfo: async (cycleId: number) =>
      onChainRoot === null
        ? null
        : {
            cycleId,
            root: onChainRoot,
            totalAmount: 100_000_000n,
            postedAt,
            claimsStarted: false,
            replaced: false,
            claimsOpenAt: postedAt + 86_400n,
          },
    hasClaimed: async (_cycleId: number, address: string) => {
      checked.push(address);
      return options.alreadyClaimed ?? false;
    },
    buildClaimTx: async () => {
      built.push('credit_claim');
      return dummyTransaction(contributor);
    },
    buildWithdrawTx: async () => {
      built.push('withdraw');
      return dummyTransaction(contributor);
    },
    submitSigned: async (signedXdr: string) => {
      submitted.push(signedXdr);
      return { hash: HASH, status: 'SUCCESS' as const };
    },
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { client: client as never, built, submitted, checked };
}

function baseFlags(manifest: string, extra: Partial<ClaimFlags> = {}): ClaimFlags {
  return {
    cycle: '7',
    manifest,
    wallet: 'local',
    yes: true,
    rpcUrl: RPC_URL,
    networkPassphrase: Networks.TESTNET,
    vault: VAULT_ID,
    token: TOKEN_ID,
    ...extra,
  };
}

/** Captures everything the command writes, so output assertions are cheap. */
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

describe('resolveClaimant', () => {
  it('prefers an explicit contributor and does not touch a wallet', async () => {
    await expect(
      resolveClaimant({ explicit: ADDRESS_STRANGER, networkPassphrase: Networks.TESTNET }),
    ).resolves.toBe(ADDRESS_STRANGER);
  });

  it('falls back to the local testnet key', async () => {
    await expect(
      resolveClaimant({
        devSecretKey: SECRET_A,
        networkPassphrase: Networks.TESTNET,
      }),
    ).resolves.toBe(ADDRESS_A);
  });
});

describe('runClaim', () => {
  it('validates the manifest, signs credit_claim and reports the explorer link', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built, submitted } = fakeClient();
    const output = captureStdout();

    await runClaim(baseFlags(manifest), { client, confirm: async () => false });

    expect(built).toEqual(['credit_claim']);
    expect(submitted).toHaveLength(1);
    const printed = output();
    expect(printed).toContain('Claim cycle 7');
    expect(printed).toContain('matches');
    expect(printed).toContain(fixtureRoot());
    expect(printed).toContain('credit_claim');
    expect(printed).toContain(HASH);
    expect(printed).toContain(`https://stellar.expert/explorer/testnet/tx/${HASH}`);
  });

  it('runs withdraw as a second, separately signed transaction when asked', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built, submitted } = fakeClient();
    const output = captureStdout();

    await runClaim(baseFlags(manifest), { client, confirm: async () => true });

    expect(built).toEqual(['credit_claim', 'withdraw']);
    expect(submitted).toHaveLength(2);
    expect(output()).toContain('Both steps are complete (2 transactions, 2 signatures)');
    expect(output()).toContain('withdraw');
  });

  it('accepts a single-leaf manifest claim path with an empty proof', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const singleRow = [{ github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount: 100_000_000n }] as const;
    const root = bytesToHex(computeMerkleRoot(singleRow.map((row) => ({ stellar: row.stellar, amount: row.amount }))));
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-cli-single-'));
    const manifest = join(directory, 'cycle-9.json');
    writeFileSync(
      manifest,
      JSON.stringify({
        cycleId: 9,
        generatedAt: '2026-09-01T00:00:00.000Z',
        poolAmount: '100000000',
        totalIssuesClosed: 1,
        entries: [{ github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount: '100000000' }],
        dustRemainder: '0',
        merkleRoot: root,
      }, null, 2),
      'utf8',
    );
    const proof = buildClaimProof(parseManifest(JSON.parse(readFileSync(manifest, 'utf8'))), ADDRESS_A);
    expect(proof.proof).toEqual([]);

    const built: string[] = [];
    const submitted: string[] = [];
    const client = {
      getTokenDecimals: async () => 7,
      getCycleInfo: async () => ({
        cycleId: 9,
        root,
        totalAmount: 100_000_000n,
        postedAt: 1_700_000_000n,
        claimsStarted: false,
        replaced: false,
        claimsOpenAt: 1_700_086_400n,
      }),
      hasClaimed: async () => false,
      buildClaimTx: async (_contributor: string, _cycleId: number, _amount: bigint, p: readonly string[]) => {
        expect(p).toEqual([]);
        built.push('credit_claim');
        return dummyTransaction(ADDRESS_A);
      },
      buildWithdrawTx: async () => {
        built.push('withdraw');
        return dummyTransaction(ADDRESS_A);
      },
      submitSigned: async (signedXdr: string) => {
        submitted.push(signedXdr);
        return { hash: HASH, status: 'SUCCESS' as const };
      },
    };

    const output = captureStdout();
    await runClaim(baseFlags(manifest, { cycle: '9' }), { client: client as never, confirm: async () => false });

    expect(built).toEqual(['credit_claim']);
    expect(submitted).toHaveLength(1);
    expect(output()).toContain('Claim cycle 9');
  });

  it('stops after credit_claim when --no-withdraw is passed', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient();
    const output = captureStdout();

    await runClaim(baseFlags(manifest, { withdraw: false }), { client, confirm: async () => true });

    expect(built).toEqual(['credit_claim']);
    expect(output()).toContain('Skipping withdraw');
  });

  it('prints the preflight plan and exits without touching a wallet or transaction in dry-run mode', async () => {
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built, submitted, checked } = fakeClient();
    const output = captureStdout();

    await runClaim(
      baseFlags(manifest, {
        contributor: ADDRESS_A,
        wallet: 'hardware',
        dryRun: true,
      }),
      {
        client,
        confirm: async () => {
          throw new Error('dry run must not prompt');
        },
      },
    );

    expect(checked).toEqual([ADDRESS_A]);
    expect(built).toEqual([]);
    expect(submitted).toHaveLength(0);
    const printed = output();
    expect(printed).toContain('proof length');
    expect(printed).toContain('1 nodes');
    expect(printed).toContain(fixtureRoot());
    expect(printed).toContain('claims open');
    expect(printed).toContain('Dry run complete');
  });

  it('uses the local key to identify the claimant for a dry run without an explicit contributor', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built, submitted, checked } = fakeClient();

    await runClaim(baseFlags(manifest, { dryRun: true }), { client });

    expect(checked).toEqual([ADDRESS_A]);
    expect(built).toEqual([]);
    expect(submitted).toHaveLength(0);
  });

  it('requires an explicit contributor or local key in dry-run mode instead of reading a Ledger', async () => {
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client } = fakeClient();

    await expect(
      runClaim(baseFlags(manifest, { dryRun: true, wallet: 'hardware' }), { client }),
    ).rejects.toThrow(/--dry-run needs --contributor .* or SPLITSTREAM_DEV_SECRET_KEY/);
  });

  it('refuses to submit a proof whose recomputed root disagrees with the manifest', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7, merkleRoot: 'ff'.repeat(32) });
    const { client, submitted } = fakeClient();

    await expect(
      runClaim(baseFlags(manifest), { client, confirm: async () => true }),
    ).rejects.toThrow(/does not match the tree recomputed/);
    expect(submitted).toHaveLength(0);
  });

  it('submits anyway when --force is passed, but says so', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7, merkleRoot: 'ff'.repeat(32) });
    const { client, submitted } = fakeClient();
    const output = captureStdout();

    await runClaim(baseFlags(manifest, { force: true }), { client, confirm: async () => false });

    expect(submitted).toHaveLength(1);
    expect(output()).toContain('MISMATCH');
    expect(output()).toContain('--force');
  });

  it('refuses to claim a cycle that has not been posted on-chain', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient({ onChainRoot: null });

    await expect(
      runClaim(baseFlags(manifest), { client, confirm: async () => true }),
    ).rejects.toThrow(/has no posted root on-chain/);
    expect(built).toEqual([]);
  });

  it('refuses a proof against a root the vault has replaced', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient({ onChainRoot: 'ff'.repeat(32) });

    await expect(
      runClaim(baseFlags(manifest), { client, confirm: async () => true }),
    ).rejects.toThrow(/on-chain root .* does not match the manifest root/);
    expect(built).toEqual([]);
  });

  it('refuses to pay a fee during the 24h challenge window', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient({
      postedAt: BigInt(Math.floor(Date.now() / 1000) + 3_600),
    });

    await expect(
      runClaim(baseFlags(manifest), { client, confirm: async () => true }),
    ).rejects.toThrow(/24-hour challenge window/);
    expect(built).toEqual([]);
  });

  it('exits before signing when the cycle was already claimed', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, built } = fakeClient({ alreadyClaimed: true });

    await expect(
      runClaim(baseFlags(manifest), { client, confirm: async () => true }),
    ).rejects.toThrow(/already claimed cycle 7/);
    expect(built).toEqual([]);
  });

  it('rejects a contributor that is not in the manifest', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client } = fakeClient();

    await expect(
      runClaim(baseFlags(manifest, { contributor: ADDRESS_STRANGER }), {
        client,
        confirm: async () => true,
      }),
    ).rejects.toThrow(/is not present in the cycle 7 manifest/);
  });

  it('requires --cycle, because there is no way to guess it', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client } = fakeClient();

    await expect(
      runClaim(baseFlags(manifest, { cycle: undefined }), { client }),
    ).rejects.toThrow(/--cycle <id> is required/);
  });

  it('rejects an unknown wallet kind', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client } = fakeClient();

    await expect(
      runClaim(baseFlags(manifest, { wallet: 'metamask' }), { client }),
    ).rejects.toThrow(/"local" or "hardware"/);
  });

  it('rejects an invalid Ledger derivation path', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client } = fakeClient();

    await expect(
      runClaim(baseFlags(manifest, { derivationPath: '44/148/0' }), { client }),
    ).rejects.toThrow(/apostrophe-hardened components/);
  });

  it('does not submit anything when the user declines the confirmation', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
    const manifest = writeManifestFile({ cycleId: 7 });
    const { client, submitted } = fakeClient();
    const output = captureStdout();

    await runClaim(baseFlags(manifest, { yes: false }), { client, confirm: async () => false });

    expect(submitted).toHaveLength(0);
    expect(output()).toContain('aborted before signing');
  });
});
