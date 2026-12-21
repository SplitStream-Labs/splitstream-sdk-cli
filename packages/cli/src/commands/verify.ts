import { SplitStreamClient, computeManifestRoot, type CycleInfo, type Manifest } from '@splitstream/sdk';
import type { Command } from 'commander';

import { loadConfig, requireChainConfig } from '../config.js';
import { loadManifest } from '../manifest.js';
import { heading, renderTable } from '../output.js';

export interface VerifyFlags {
  manifest?: string;
  repo?: string;
  ref?: string;
  cycle?: string;
  rpcUrl?: string;
  networkPassphrase?: string;
  vault?: string;
  token?: string;
  verbose?: boolean;
}

export interface VerifyCheck {
  readonly name: string;
  readonly status: 'PASS' | 'FAIL' | 'SKIP';
  readonly details: string;
}

export interface VerifyResult {
  readonly source: string | null;
  readonly cycleId: number | null;
  readonly checks: readonly VerifyCheck[];
  readonly ok: boolean;
}

export interface VerifyDependencies {
  client?: Pick<SplitStreamClient, 'getCycleInfo'>;
}

function parseCycleId(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new Error(`--cycle must be a non-negative integer, received "${value}"`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`--cycle must be a safe non-negative integer, received "${value}"`);
  }
  return parsed;
}

function check(name: string, passed: boolean, details: string): VerifyCheck {
  return { name, status: passed ? 'PASS' : 'FAIL', details };
}

function skipped(name: string, details: string): VerifyCheck {
  return { name, status: 'SKIP', details };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkArithmetic(manifest: Manifest): VerifyCheck[] {
  const issueTotal = manifest.entries.reduce((sum, entry) => sum + BigInt(entry.issuesClosed), 0n);
  const allocationTotal = manifest.entries.reduce((sum, entry) => sum + entry.amount, 0n);

  const checks = [
    check(
      'Issue total',
      issueTotal === BigInt(manifest.totalIssuesClosed),
      `entries sum to ${issueTotal}; manifest declares ${manifest.totalIssuesClosed}`,
    ),
    check(
      'Pool arithmetic',
      manifest.dustRemainder >= 0n &&
        allocationTotal + manifest.dustRemainder === manifest.poolAmount,
      `allocations ${allocationTotal} + dust ${manifest.dustRemainder}; pool ${manifest.poolAmount}`,
    ),
  ];

  if (manifest.totalIssuesClosed === 0) {
    checks.push(
      check(
        'Allocation formula',
        manifest.entries.length === 0,
        manifest.entries.length === 0
          ? 'no issue-bearing entries'
          : 'cannot allocate entries when totalIssuesClosed is zero',
      ),
    );
    return checks;
  }

  const denominator = BigInt(manifest.totalIssuesClosed);
  const incorrect = manifest.entries.find(
    (entry) =>
      entry.amount !==
      (manifest.poolAmount * BigInt(entry.issuesClosed)) / denominator,
  );
  checks.push(
    check(
      'Allocation formula',
      incorrect === undefined,
      incorrect === undefined
        ? 'every entry matches floor(poolAmount × issuesClosed ÷ totalIssuesClosed)'
        : `${incorrect.github} has ${incorrect.amount}; expected ${
            (manifest.poolAmount * BigInt(incorrect.issuesClosed)) / denominator
          }`,
    ),
  );
  return checks;
}

export async function runVerify(
  flags: VerifyFlags,
  deps: VerifyDependencies = {},
): Promise<VerifyResult> {
  const expectedCycle = parseCycleId(flags.cycle);
  const checks: VerifyCheck[] = [];
  let manifest: Manifest | null = null;
  let source: string | null = null;

  try {
    if (!flags.manifest && !flags.repo) {
      throw new Error('pass --manifest <path> or --repo <owner/name|path>');
    }
    if (!flags.manifest && expectedCycle === undefined) {
      throw new Error('--cycle <id> is required when loading a manifest with --repo');
    }
    const loaded = await loadManifest({
      ...(expectedCycle === undefined ? {} : { cycleId: expectedCycle }),
      ...(flags.manifest ? { manifestPath: flags.manifest } : {}),
      ...(flags.repo ? { repo: flags.repo } : {}),
      ...(flags.ref ? { gitRef: flags.ref } : {}),
    });
    manifest = loaded.manifest;
    source = loaded.source;
    checks.push(check('Manifest syntax', true, 'JSON parsed and required fields are valid'));
  } catch (error) {
    checks.push(check('Manifest syntax', false, errorMessage(error)));
    checks.push(skipped('Cycle ID', 'manifest could not be parsed'));
    checks.push(skipped('Issue total', 'manifest could not be parsed'));
    checks.push(skipped('Pool arithmetic', 'manifest could not be parsed'));
    checks.push(skipped('Allocation formula', 'manifest could not be parsed'));
    checks.push(skipped('Recomputed root', 'manifest could not be parsed'));
    checks.push(skipped('On-chain root', 'manifest could not be parsed'));
    return { source, cycleId: null, checks, ok: false };
  }

  if (manifest === null) {
    throw new Error('manifest loading completed without a manifest');
  }

  checks.push(
    check(
      'Cycle ID',
      manifest.cycleId >= 0 &&
        (expectedCycle === undefined || manifest.cycleId === expectedCycle),
      expectedCycle === undefined
        ? `manifest cycle ${manifest.cycleId}`
        : `manifest cycle ${manifest.cycleId}; requested cycle ${expectedCycle}`,
    ),
  );
  checks.push(...checkArithmetic(manifest));

  try {
    const computedRoot = computeManifestRoot(manifest);
    checks.push(
      check(
        'Recomputed root',
        computedRoot === manifest.merkleRoot,
        `computed ${computedRoot}; manifest ${manifest.merkleRoot}`,
      ),
    );
  } catch (error) {
    checks.push(check('Recomputed root', false, errorMessage(error)));
  }

  if (flags.rpcUrl === undefined) {
    checks.push(skipped('On-chain root', 'not requested; pass --rpc-url to compare with the vault'));
  } else {
    try {
      const config = loadConfig({
        verbose: flags.verbose === true,
        rpcUrl: flags.rpcUrl,
        ...(flags.networkPassphrase ? { networkPassphrase: flags.networkPassphrase } : {}),
        ...(flags.vault ? { vaultContractId: flags.vault } : {}),
        ...(flags.token ? { tokenContractId: flags.token } : {}),
      });
      const chain = requireChainConfig(config);
      const client = deps.client ?? new SplitStreamClient(chain);
      const cycleInfo: CycleInfo | null = await client.getCycleInfo(manifest.cycleId);
      if (cycleInfo === null) {
        checks.push(check('On-chain root', false, `cycle ${manifest.cycleId} has no posted root`));
      } else {
        checks.push(
          check(
            'On-chain root',
            cycleInfo.root === manifest.merkleRoot,
            `vault ${cycleInfo.root}; manifest ${manifest.merkleRoot}`,
          ),
        );
      }
    } catch (error) {
      checks.push(check('On-chain root', false, errorMessage(error)));
    }
  }

  return {
    source,
    cycleId: manifest.cycleId,
    checks,
    ok: checks.every((item) => item.status !== 'FAIL'),
  };
}

function printResult(result: VerifyResult): void {
  process.stdout.write(`\n${heading(`Verify cycle ${result.cycleId ?? '—'}`)}\n`);
  if (result.source !== null) process.stdout.write(`  manifest: ${result.source}\n`);
  process.stdout.write(`${renderTable(['check', 'status', 'details'], result.checks.map((item) => [
    item.name,
    item.status,
    item.details,
  ]))}\n`);
}

/** Registers `splitstream verify`. */
export function registerVerifyCommand(program: Command): void {
  program
    .command('verify')
    .description('validate a manifest, its arithmetic and Merkle root; optionally compare with the vault')
    .option('--manifest <path>', 'manifest JSON file to validate')
    .option('--repo <owner/name|path>', 'load the cycle manifest from a remote repository or local checkout')
    .option('--ref <ref>', 'git ref to read manifests from', 'main')
    .option('--cycle <id>', 'expected cycle id; required when loading with --repo')
    .option('--rpc-url <url>', 'compare the manifest root with the vault via this RPC endpoint')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .action(async (options: VerifyFlags) => {
      const result = await runVerify(options);
      printResult(result);
      if (!result.ok) throw new Error('manifest verification failed; see failed checks above');
    });
}
