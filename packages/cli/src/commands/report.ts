import { SplitStreamClient, type CycleId } from '@splitstream/sdk';
import type { Command } from 'commander';

import { mapWithConcurrency } from '../concurrency.js';
import { explorerContractUrl, loadConfig, networkLabel, requireChainConfig } from '../config.js';
import { parseCycleIdArg } from '../cycleId.js';
import { loadManifest } from '../manifest.js';
import { heading, note, warn } from '../output.js';
import {
  DEFAULT_REPORT_PATH,
  describeRootStatus,
  generateReport,
  summarizeReport,
  writeReport,
  type ReportEntry,
  type ReportSummary,
  writeReport,
  type ReportEntry,
} from '../report.js';

/** `splitstream report` - generates the per-cycle transparency report. */

export interface ReportFlags {
  cycle?: string;
  manifest?: string;
  repo?: string;
  ref?: string;
  out?: string;
  concurrency?: string;
  stdout?: boolean;
  verbose?: boolean;
  rpcUrl?: string;
  networkPassphrase?: string;
  vault?: string;
  token?: string;
  skipNetworkCheck?: boolean;
  configPath?: string;
}

/** Injectable pieces of the report flow, so the command is testable end to end. */
export interface ReportDependencies {
  /**
   * Test seam: an already-constructed client, so the flow can be exercised
   * without dialing Soroban RPC. Production callers leave this unset.
   */
  client?: SplitStreamClient;
}

async function readTokenSymbolOptional(client: SplitStreamClient): Promise<string | undefined> {
  try {
    return await client.getTokenSymbol();
  } catch {
    return undefined;
  }
}

export { mapWithConcurrency } from '../concurrency.js';

function parseCycleId(value: string | undefined): CycleId {
  if (value === undefined) {
    throw new Error('--cycle <id> is required to generate a report');
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--cycle must be a non-negative integer, received "${value}"`);
  }
  return parsed;
}

export async function runReport(
  flags: ReportFlags,
): Promise<{ path: string | null; content: string; summary: ReportSummary }> {
/** Test seam: an already-constructed client, so no Soroban RPC is dialled. */
export interface ReportDependencies {
  client?: SplitStreamClient;
  return parseCycleIdArg(value);
}

export async function runReport(
  flags: ReportFlags,
  deps: ReportDependencies = {},
): Promise<{ path: string | null; content: string }> {
  const config = loadConfig({
    verbose: flags.verbose === true,
    ...(flags.configPath ? { configPath: flags.configPath } : {}),
    ...(flags.rpcUrl ? { rpcUrl: flags.rpcUrl } : {}),
    ...(flags.networkPassphrase ? { networkPassphrase: flags.networkPassphrase } : {}),
    ...(flags.vault ? { vaultContractId: flags.vault } : {}),
    ...(flags.token ? { tokenContractId: flags.token } : {}),
    ...(flags.skipNetworkCheck === true ? { skipNetworkCheck: true } : {}),
  });
  const chain = requireChainConfig(config);
  const cycleId = parseCycleId(flags.cycle);

  const loaded = await loadManifest({
    cycleId,
    ...(flags.manifest ? { manifestPath: flags.manifest } : {}),
    ...(flags.repo ? { repo: flags.repo } : {}),
    ...(flags.ref ? { gitRef: flags.ref } : {}),
    ...(config.githubToken ? { githubToken: config.githubToken } : {}),
  });

  const client =
    deps.client ??
    new SplitStreamClient({
      ...chain,
      verifyNetwork: !config.skipNetworkCheck,
    });
  const concurrency = flags.concurrency === undefined ? 5 : Number.parseInt(flags.concurrency, 10);
  if (!Number.isInteger(concurrency) || concurrency <= 0 || concurrency > 20) {
    throw new Error(`--concurrency must be an integer between 1 and 20, received "${flags.concurrency}"`);
  }

  // Token decimals are a property of the token contract, never the manifest.
  // Token symbol is best-effort: non-standard tokens fall back to "tokens".
  const [tokenDecimals, tokenSymbol] = await Promise.all([
    client.getTokenDecimals(),
    readTokenSymbolOptional(client),
  ]);

  // Compare the manifest with the chain. A report built from a stale manifest
  // looks authoritative but describes allocations that cannot be claimed.
  let cycleInfo: Awaited<ReturnType<SplitStreamClient['getCycleInfo']>> = null;
  let cycleInfoError: string | undefined;
  try {
    cycleInfo = await client.getCycleInfo(cycleId);
  } catch (error) {
    cycleInfoError = error instanceof Error ? error.message : String(error);
  }
  const rootStatus = describeRootStatus({
    manifest: loaded.manifest,
    cycleInfo,
    ...(cycleInfoError === undefined ? {} : { cycleInfoError }),
  });
  process.stdout.write(note(`Root check: ${rootStatus.summary}.\n`));
  if (rootStatus.kind === 'mismatch' || rootStatus.kind === 'unposted') {
  if (rootStatus.summary.startsWith('MISMATCH')) {
    process.stdout.write(
      warn(
        'the manifest does not match the vault; the report records this mismatch and the numbers ' +
          'are not claimable until it is resolved.\n',
      ),
    );
  }

  // With no root posted nothing can have been claimed, so per-contributor
  // reads would only be slow and could bury the "no root posted" warning under
  // unrelated RPC errors. Report every entry as unclaimed without calling out.
  const cycleUnposted = cycleInfoError === undefined && cycleInfo === null;
  if (cycleUnposted) {
    process.stdout.write(
      note('No root is posted for this cycle; skipping claim-status reads (all entries shown as unclaimed).\n'),
    );
  } else {
    process.stdout.write(
      note(
        `Reading claim status for ${loaded.manifest.entries.length} contributors ` +
          `(${concurrency} at a time)...\n`,
      ),
    );
  }

  const entries: ReportEntry[] = await mapWithConcurrency(
    loaded.manifest.entries,
    concurrency,
    async (entry) => ({
      github: entry.github,
      address: entry.stellar,
      issuesClosed: entry.issuesClosed,
      amount: entry.amount,
      claimed: cycleUnposted ? false : await client.hasClaimed(loaded.manifest.cycleId, entry.stellar),
    }),
  );

  const content = generateReport({
    manifest: loaded.manifest,
    entries,
    tokenDecimals,
    ...(tokenSymbol === undefined ? {} : { tokenSymbol }),
    vaultContractId: chain.vaultContractId,
    network: networkLabel(chain.networkPassphrase),
    generatedAt: new Date(),
    accountExplorerUrl: explorerContractUrl(chain.networkPassphrase, chain.vaultContractId),
    cycleInfo,
    ...(cycleInfoError === undefined ? {} : { cycleInfoError }),
    manifestSource: loaded.source,
    manifestGeneratedAt: loaded.manifest.generatedAt,
  });

  const path = flags.stdout === true ? null : (flags.out ?? DEFAULT_REPORT_PATH);
  const summary = summarizeReport({ entries, rootStatus: rootStatus.kind, path });
  if (path !== null) {
    writeReport(path, content);
  }
  return { path, content, summary };
}

/** Registers `splitstream report`. */
export function registerReportCommand(program: Command): void {
  program
    .command('report')
    .description('generate SPLITSTREAM_REPORT.md for a cycle (markdown transparency report)')
    .requiredOption('--cycle <id>', 'cycle to report on')
    .option('--manifest <path>', 'manifest file for the cycle')
    .option('--repo <owner/name>', 'repository to fetch the manifest from')
    .option('--ref <ref>', 'git ref to read manifests from', 'main')
    .option('--out <path>', 'output path', DEFAULT_REPORT_PATH)
    .option('--concurrency <n>', 'parallel contract reads', '5')
    .option('--stdout', 'print the report instead of writing it to disk')
    .option('--rpc-url <url>', 'override SPLITSTREAM_RPC_URL')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .option('--skip-network-check', 'skip verifying SPLITSTREAM_NETWORK_PASSPHRASE against RPC getNetwork()')
    .action(async (options: ReportFlags, command: Command) => {
      const globals = command.optsWithGlobals<{ config?: string; verbose?: boolean }>();
      const result = await runReport({
        ...options,
        ...(globals.config ? { configPath: globals.config } : {}),
        ...(globals.verbose === true ? { verbose: true } : {}),
      });
      if (result.path === null) {
        process.stdout.write(result.content);
        return;
      }
      process.stdout.write(`\n${heading('Report written')}\n`);
      process.stdout.write(`  path: ${result.summary.path}\n`);
      process.stdout.write(`  contributors: ${result.summary.total}\n`);
      process.stdout.write(`  contributors marked claimed: ${result.summary.claimed}\n`);
      process.stdout.write(`  root status: ${result.summary.rootStatus}\n`);
    });
}
