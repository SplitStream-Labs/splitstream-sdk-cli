import { readFileSync, writeFileSync } from 'node:fs';

import { computeManifestRoot, parseManifest } from '@splitstream/sdk';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runVerify, registerVerifyCommand } from '../src/commands/verify.js';
import { TOKEN_ID, VAULT_ID, buildManifest, writeManifestFile } from './fixtures.js';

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

describe('runVerify', () => {
  it('passes syntax, arithmetic and root checks without chain configuration', async () => {
    const result = await runVerify({ manifest: writeManifestFile() });

    expect(result.ok).toBe(true);
    expect(result.checks.map(({ name, status }) => [name, status])).toEqual([
      ['Manifest syntax', 'PASS'],
      ['Cycle ID', 'PASS'],
      ['Issue total', 'PASS'],
      ['Pool arithmetic', 'PASS'],
      ['Allocation formula', 'PASS'],
      ['Recomputed root', 'PASS'],
      ['On-chain root', 'SKIP'],
    ]);
  });

  it('fails arithmetic when the declared issue total does not equal the rows', async () => {
    const path = writeManifestFile();
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    raw.totalIssuesClosed = 99;
    writeFileSync(path, JSON.stringify(raw), 'utf8');

    const result = await runVerify({ manifest: path });

    expect(result.ok).toBe(false);
    expect(result.checks.find(({ name }) => name === 'Issue total')?.status).toBe('FAIL');
    expect(result.checks.find(({ name }) => name === 'Recomputed root')?.status).toBe('PASS');
  });

  it('fails pool arithmetic when allocations and dust do not equal the pool', async () => {
    const path = writeManifestFile();
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    raw.dustRemainder = '1';
    writeFileSync(path, JSON.stringify(raw), 'utf8');

    const result = await runVerify({ manifest: path });

    expect(result.checks.find(({ name }) => name === 'Pool arithmetic')?.status).toBe('FAIL');
    expect(result.checks.find(({ name }) => name === 'Recomputed root')?.status).toBe('PASS');
  });

  it('checks individual payouts against the integer floor formula', async () => {
    const path = writeManifestFile();
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      entries: Array<{ github: string; stellar: string; issuesClosed: number; amount: string }>;
      [key: string]: unknown;
    };
    const first = raw.entries[0];
    if (!first) throw new Error('fixture must contain an entry');
    first.amount = (BigInt(first.amount) + 1n).toString();
    raw.merkleRoot = computeManifestRoot(parseManifest(raw));
    writeFileSync(path, JSON.stringify(raw), 'utf8');

    const result = await runVerify({ manifest: path });

    expect(result.checks.find(({ name }) => name === 'Allocation formula')?.status).toBe('FAIL');
    expect(result.checks.find(({ name }) => name === 'Recomputed root')?.status).toBe('PASS');
  });

  it('fails when the recomputed root differs from the published root', async () => {
    const result = await runVerify({ manifest: writeManifestFile({ merkleRoot: '0'.repeat(64) }) });

    expect(result.ok).toBe(false);
    expect(result.checks.find(({ name }) => name === 'Recomputed root')?.status).toBe('FAIL');
  });

  it('checks an explicitly requested cycle id', async () => {
    const result = await runVerify({ manifest: writeManifestFile(), cycle: '8' });

    expect(result.checks.find(({ name }) => name === 'Cycle ID')?.status).toBe('FAIL');
  });

  it('matches a cycle id above Number.MAX_SAFE_INTEGER exactly', async () => {
    const large = 18_446_744_073_709_551_615n;
    const result = await runVerify({
      manifest: writeManifestFile({ cycleId: large }),
      cycle: large.toString(),
    });

    expect(result.cycleId).toBe(large);
    expect(result.checks.find(({ name }) => name === 'Cycle ID')?.status).toBe('PASS');
  });

  it('compares the manifest root with the on-chain root when RPC is configured', async () => {
    const manifest = buildManifest();
    const result = await runVerify(
      {
        manifest: writeManifestFile(),
        rpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: 'Test SDF Network ; September 2015',
        vault: VAULT_ID,
        token: TOKEN_ID,
      },
      {
        client: {
          getCycleInfo: async (cycleId) => ({
            cycleId,
            root: manifest.merkleRoot,
            totalAmount: manifest.poolAmount,
            postedAt: 0n,
            claimsStarted: false,
            replaced: false,
            claimsOpenAt: 86_400n,
          }),
        },
      },
    );

    expect(result.checks.find(({ name }) => name === 'On-chain root')?.status).toBe('PASS');
  });

  it('prints the checks before the CLI action rejects a failed verification', async () => {
    const output = captureStdout();
    const program = new Command();
    registerVerifyCommand(program);
    const path = writeManifestFile({ merkleRoot: '0'.repeat(64) });

    await expect(
      program.parseAsync(['node', 'splitstream', 'verify', '--manifest', path]),
    ).rejects.toThrow('manifest verification failed');

    expect(output()).toContain('Recomputed root');
    expect(output()).toContain('FAIL');
  });
});
