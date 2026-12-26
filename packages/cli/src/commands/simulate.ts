import { readFileSync } from 'node:fs';

import {
  formatTokenAmountWithSeparators,
  isValidStellarAddress,
  parseTokenAmount,
  truncateAddress,
  type CycleId,
} from '@splitstream/sdk';
import type { Command } from 'commander';
import chalk from 'chalk';

import { loadConfig } from '../config.js';
import {
  countIssuesByContributor,
  estimateAllocations,
  estimatePostCycleRootCost,
  extractClosingIssueRefs,
  fetchMergedPullRequests,
  inferRepoSlug,
  normalizeGithubHandle,
  parseRepoSlug,
  type CostEstimate,
  type EstimatedAllocation,
  type MergedPullRequest,
} from '../contributions.js';
import { cycleIdFromBigInt, cycleIdToJson, parseCycleIdArg } from '../cycleId.js';
import { ManifestNotFoundError, loadManifest } from '../manifest.js';
import { heading, label, note, renderTable, warn } from '../output.js';

/**
 * `splitstream simulate` - a dry run that never touches the chain.
 *
 * It reads merged pull requests, counts the distinct issues each contributor
 * closed (the same count-based rule the deployed `splitstream-actions` action
 * uses), and estimates the resulting pro-rata payout plus the cost of the
 * eventual `post_cycle_root` call. No RPC endpoint, no contract ids, no signing.
 *
 * A qualifying issue is any issue closed via a merged PR containing a
 * recognized closing keyword (`Closes #N` / `Fixes #N` / `Resolves #N`,
 * case-insensitive). No label of any kind is read, and every qualifying issue
 * counts equally.
 */

export interface SimulateFlags {
  cycle?: string;
  manifest?: string;
  /** Repeatable: `--repo a/b --repo c/d` (or `--repo a/b c/d`). */
  repo?: string[];
  ref?: string;
  since?: string;
  pool?: string;
  decimals?: string;
  map?: string;
  maxPrs?: string;
  json?: boolean;
  explain?: boolean;
  verbose?: boolean;
  configPath?: string;
}

export interface PullRequestProvenance {
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly author: string;
  readonly closingIssues: readonly { number: number; url: string }[];
}

export interface ContributorProvenance {
  readonly github: string;
  readonly repos: readonly string[];
  readonly pullRequests: readonly PullRequestProvenance[];
}

/** The full result of a dry run, independent of any I/O. */
export interface SimulationResult {
  readonly repos: readonly string[];
  readonly cycleId: CycleId | null;
  readonly poolAmount: bigint;
  readonly tokenDecimals: number;
  readonly totalIssuesClosed: number;
  readonly allocations: readonly EstimatedAllocation[];
  readonly dustRemainder: bigint;
  readonly cost: CostEstimate;
  readonly unmappedContributors: readonly string[];
  readonly mergedPullRequests: number;
  /** Lower bound on `merged_at`, when a window was applied. */
  readonly since: string | null;
  /** Present only when requested with `--explain`. */
  readonly provenance?: readonly ContributorProvenance[];
}

/** Computes everything `simulate` prints. Pure: takes the PRs as input. */
export function buildSimulation(input: {
  repos: readonly string[];
  pullRequests: readonly MergedPullRequest[];
  poolAmount: bigint;
  tokenDecimals: number;
  cycleId: CycleId | null;
  since?: string;
  addressByHandle?: Readonly<Record<string, string>>;
  recordsPerContributor?: boolean;
  explain?: boolean;
}): SimulationResult {
  const contributors = countIssuesByContributor(input.pullRequests);
  const { allocations, dustRemainder, totalIssuesClosed } = estimateAllocations(
    contributors,
    input.poolAmount,
    input.addressByHandle ?? {},
  );

  return {
    repos: input.repos,
    cycleId: input.cycleId,
    poolAmount: input.poolAmount,
    tokenDecimals: input.tokenDecimals,
    totalIssuesClosed,
    allocations,
    dustRemainder,
    cost: estimatePostCycleRootCost(
      contributors.length,
      input.recordsPerContributor === undefined
        ? {}
        : { recordsPerContributor: input.recordsPerContributor },
    ),
    unmappedContributors: allocations.filter((entry) => entry.address === null).map((e) => e.github),
    mergedPullRequests: input.pullRequests.length,
    since: input.since ?? null,
    ...(input.explain
      ? {
          provenance: contributors.map((contributor) => ({
            github: contributor.github,
            repos: contributor.repos,
            pullRequests: contributor.pullRequests.map((pr) => {
              if (!pr.author) {
                throw new Error(
                  `cannot explain pull request ${pr.repo}#${pr.number} without an author`,
                );
              }
              return {
                repo: pr.repo,
                number: pr.number,
                url: pr.url,
                author: pr.author,
                closingIssues: extractClosingIssueRefs(pr.body).map((number) => ({
                  number,
                  url: `https://github.com/${pr.repo}/issues/${number}`,
                })),
              };
            }),
          })),
        }
      : {}),
  };
}

/** Reads a `{ "handle": "G..." }` address map, when one is supplied. */
export function readAddressMap(path: string | undefined): Record<string, string> {
  if (!path) return {};

  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read address map at ${path}: ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`the address map at ${path} is not valid JSON: ${message}`);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`the address map at ${path} must be a JSON object of handle -> Stellar address`);
  }

  const map: Record<string, string> = {};
  const seen = new Map<string, { handle: string; address: string }>();
  for (const [handle, address] of Object.entries(parsed as Record<string, unknown>)) {
    const normalized = normalizeGithubHandle(handle);
    if (normalized === '') {
      throw new Error(`the address map at ${path} has an empty GitHub handle for "${handle}"`);
    }
    if (typeof address !== 'string') {
      throw new Error(`the address map at ${path} has a non-string address for "${handle}"`);
    }
    const trimmed = address.trim();
    if (!isValidStellarAddress(trimmed)) {
      throw new Error(`the address map at ${path} has an invalid Stellar address for "${handle}": "${address}"`);
    }
    const previous = seen.get(normalized);
    if (previous !== undefined && previous.address !== trimmed) {
      throw new Error(
        `the address map at ${path} has conflicting entries for "${normalized}": ` +
          `"${previous.handle}" maps to "${previous.address}" but "${handle}" maps to "${trimmed}"`,
      );
    }
    if (previous === undefined) seen.set(normalized, { handle, address: trimmed });
    map[normalized] = trimmed;
    map[`@${normalized}`] = trimmed;
  }
  return map;
}

function parsePositiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, received "${value}"`);
  }
  return parsed;
}

function parseDecimals(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 38) {
    throw new Error(`--decimals must be an integer between 0 and 38, received "${value}"`);
  }
  return parsed;
}

function requestedRepos(flags: SimulateFlags): string[] {
  const raw = flags.repo ?? [];
  if (raw.length > 0) {
    return raw.map((entry) => {
      const slug = parseRepoSlug(entry);
      if (!slug) throw new Error(`--repo must look like "owner/name", received "${entry}"`);
      return slug;
    });
  }
  const inferred = inferRepoSlug();
  if (!inferred) {
    throw new Error(
      'could not determine the repository. Pass --repo owner/name (no network calls are made by simulate).',
    );
  }
  return [inferred];
}

/**
 * The cycle window's lower bound.
 *
 * An explicit `--since` wins. Otherwise, for cycle *N* the boundary is the
 * `generatedAt` of cycle *N-1*'s manifest - the same source of truth
 * splitstream-actions uses. When that manifest is missing, no window is
 * applied and every merged PR is considered. Other manifest errors are fatal.
 */
export async function resolveSince(
  flags: SimulateFlags,
  cycleId: CycleId | null,
  repos: readonly string[],
  githubToken?: string,
): Promise<string | undefined> {
  if (flags.since !== undefined) {
    if (Number.isNaN(Date.parse(flags.since))) {
      throw new Error(`--since must be a valid ISO 8601 timestamp, received "${flags.since}"`);
    }
    return flags.since;
  }
  if (cycleId === null || BigInt(cycleId) <= 0n) return undefined;
  try {
    const previous = await loadManifest({
      cycleId: cycleIdFromBigInt(BigInt(cycleId) - 1n),
      ...(repos[0] ? { repo: repos[0] } : {}),
      ...(flags.ref ? { gitRef: flags.ref } : {}),
      ...(githubToken ? { githubToken } : {}),
    });
    return previous.manifest.generatedAt === '' ? undefined : previous.manifest.generatedAt;
  } catch (error) {
    if (error instanceof ManifestNotFoundError) return undefined;
    throw error;
  }
  if (previous.manifest.generatedAt === '') {
    process.stderr.write(
      note(
        `The cycle ${previousCycleId} manifest at ${previous.source} has no generatedAt; considering ` +
          'every merged PR. Pass --since <iso> to set the cycle window explicitly.\n',
      ),
    );
    return undefined;
  }
  return previous.manifest.generatedAt;
}

/**
 * Looks for a cycle's manifest in each repo, in the order they were passed.
 *
 * In a multi-repo simulation the manifests usually live in just one of them, so
 * a repo without the file is skipped. A file that exists but does not parse is
 * not skipped: falling through would quietly pick a window from somewhere else
 * (or none at all), so it stops the run the same way a bad `--manifest` does.
 *
 * @returns the first manifest found, or null when no repo has one
 */
async function loadPreviousManifest(
  cycleId: number,
  repos: readonly string[],
  gitRef: string | undefined,
): Promise<LoadedManifest | null> {
  for (const repo of repos) {
    try {
      return await loadManifest({ cycleId, repo, ...(gitRef ? { gitRef } : {}) });
    } catch (error) {
      if (error instanceof ManifestNotFoundError) continue;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `the cycle ${cycleId} manifest in ${repo} could not be read, so the cycle window cannot be ` +
          `resolved: ${reason}. Fix the manifest or pass --since <iso>.`,
      );
    }
  }
  return null;
}

/**
 * Rejects an explicit `--manifest` that belongs to a different cycle than
 * `--cycle`. Without this, the manifest's id would silently replace the one the
 * user asked for, and both the output and the window lookup would describe the
 * wrong cycle.
 *
 * @param requestedCycleId - the parsed `--cycle`, or null when it was not given
 */
export function assertManifestMatchesCycle(
  requestedCycleId: number | null,
  manifestCycleId: number,
  source: string,
): void {
  if (requestedCycleId === null || requestedCycleId === manifestCycleId) return;
  throw new Error(
    `--cycle ${requestedCycleId} does not match the manifest at ${source}, which is for cycle ` +
      `${manifestCycleId}. Pass the cycle ${requestedCycleId} manifest, or drop --cycle to simulate ` +
      `cycle ${manifestCycleId}.`,
  );
}

export async function runSimulate(flags: SimulateFlags): Promise<SimulationResult> {
  const config = loadConfig({
    verbose: flags.verbose === true,
    ...(flags.configPath ? { configPath: flags.configPath } : {}),
  });
  const repos = requestedRepos(flags);

  let cycleId: CycleId | null = null;
  let poolAmount: bigint | null = null;

  if (flags.cycle !== undefined) {
    cycleId = parseCycleIdArg(flags.cycle);
  }

  // A manifest supplies the cycle id and pool. It never supplies token
  // decimals: those belong to the token contract, which simulate never reads.
  if (flags.manifest || cycleId !== null) {
    try {
      const loaded = await loadManifest({
        cycleId: cycleId ?? 0,
        ...(flags.manifest ? { manifestPath: flags.manifest } : {}),
        ...(repos[0] ? { repo: repos[0] } : {}),
        ...(flags.ref ? { gitRef: flags.ref } : {}),
        ...(config.githubToken ? { githubToken: config.githubToken } : {}),
      });
      if (flags.manifest) {
        assertManifestMatchesCycle(cycleId, loaded.manifest.cycleId, loaded.source);
      }
      cycleId = loaded.manifest.cycleId;
      poolAmount = loaded.manifest.poolAmount;
      process.stderr.write(
        note(`Using manifest ${loaded.source} (cycle ${loaded.manifest.cycleId}).\n`),
      );
    } catch (error) {
      if (flags.manifest || !(error instanceof ManifestNotFoundError)) throw error;
    }
  }

  const tokenDecimals = parseDecimals(flags.decimals) ?? 7;

  if (flags.pool !== undefined) {
    poolAmount = parseTokenAmount(flags.pool, tokenDecimals);
  }

  if (poolAmount === null) {
    throw new Error(
      'no pool amount known. Pass --pool <amount> (whole tokens) or --manifest <path> to read it from a cycle manifest.',
    );
  }

  const since = await resolveSince(flags, cycleId, repos, config.githubToken);
  const maxPrs = parsePositiveInt(flags.maxPrs, '--max-prs') ?? 300;

  const pullRequests = await fetchMergedPullRequests({
    repos,
    ...(since ? { since } : {}),
    ...(config.githubToken ? { token: config.githubToken } : {}),
    maxPrs,
    onProgress: (message) => process.stderr.write(note(`${message}\n`)),
  });

  const addressByHandle = readAddressMap(flags.map);

  return buildSimulation({
    repos,
    pullRequests,
    poolAmount,
    tokenDecimals,
    cycleId,
    ...(since ? { since } : {}),
    ...(Object.keys(addressByHandle).length > 0 ? { addressByHandle } : {}),
    ...(flags.explain === true ? { explain: true } : {}),
  });
}

/**
 * Prints a simulation as tables.
 *
 * The dust remainder and cost estimate are printed even when nobody
 * qualified: the whole pool is dust then, and the baseline cost of posting a
 * cycle root is still worth knowing.
 */
export function printSimulation(result: SimulationResult): void {
  const decimals = result.tokenDecimals;
  process.stdout.write(`\n${heading(`Simulation - ${result.repos.join(', ')}`)}\n`);
  process.stdout.write(
    `${label('cycle:')} ${result.cycleId ?? 'unreleased'}   ` +
      `${label('pool:')} ${formatTokenAmountWithSeparators(result.poolAmount, decimals)}\n`,
  );
  process.stdout.write(
    `${label('window since:')} ${result.since ?? 'all merged PRs'}   ` +
      `${label('merged PRs:')} ${result.mergedPullRequests}\n`,
  );
  process.stdout.write(`${label('issues closed:')} ${result.totalIssuesClosed}\n\n`);

  const nobodyQualified = result.allocations.length === 0;

  if (nobodyQualified) {
    process.stdout.write(
      warn(
        'no merged pull request closed an issue with a closing keyword, so no contributor qualifies ' +
          'and nothing would be allocated.\n',
      ),
    );
  } else {
    const rows = result.allocations.map((entry, index) => [
      String(index + 1),
      `@${entry.github}`,
      entry.address ? truncateAddress(entry.address) : chalk.yellow('unmapped'),
      String(entry.issuesClosed),
      `${entry.sharePercent}%`,
      formatTokenAmountWithSeparators(entry.amount, decimals),
    ]);

    process.stdout.write(
      `${renderTable(
        ['#', 'contributor', 'stellar address', 'issues closed', 'share', 'est. amount'],
        rows,
      )}\n`,
    );
  }

  process.stdout.write(
    `\n${label('dust remainder:')} ${formatTokenAmountWithSeparators(result.dustRemainder, decimals)}` +
      `${nobodyQualified ? ' (the entire pool stays in the vault)' : ''}\n`,
  );

  if (result.unmappedContributors.length > 0) {
    process.stdout.write(
      warn(
        `${result.unmappedContributors.length} contributor(s) have no Stellar address: ` +
          `${result.unmappedContributors.map((handle) => `@${handle}`).join(', ')}. ` +
          'Pass --map handles.json to resolve them before the cycle is posted.',
      ) + '\n',
    );
  }

  process.stdout.write(`\n${heading('Estimated post_cycle_root cost')}\n`);
  process.stdout.write(
    renderTable(
      ['metric', 'estimate'],
      [
        ['instructions', result.cost.instructions.toLocaleString('en-US')],
        ['ledger-entry reads', String(result.cost.readEntries)],
        ['ledger-entry writes', String(result.cost.writeEntries)],
        ['classic fee', `${result.cost.classicFeeStroops.toString()} stroops`],
        ['resource fee', `${result.cost.resourceFeeStroops.toString()} stroops`],
        ['total', `${result.cost.totalStroops.toString()} stroops (${result.cost.totalXlm} XLM)`],
      ],
    ) + '\n',
  );
  if (nobodyQualified) {
    process.stdout.write(
      note('No contributors qualified, so this is the fixed baseline cost of the call alone.\n'),
    );
  }
  process.stdout.write(note('Assumptions:\n'));
  for (const assumption of result.cost.assumptions) {
    process.stdout.write(note(`  - ${assumption}\n`));
  }
  process.stdout.write(
    note('\nThis is an estimate to plan with; the authoritative fee comes from simulating the real transaction.\n'),
  );
}

/** Registers `splitstream simulate`. */
export function registerSimulateCommand(program: Command): void {
  program
    .command('simulate')
    .description('dry-run payout calculations against merged PRs (never touches the chain)')
    .option('--cycle <id>', 'cycle id to simulate')
    .option('--manifest <path>', 'read cycle id and pool from a manifest file')
    .option(
      '--repo <owner/name...>',
      'repository to read merged pull requests from (repeatable; defaults to origin)',
    )
    .option('--ref <ref>', 'git ref to read manifests from when --repo is remote', 'main')
    .option('--since <iso>', 'cycle window lower bound (ISO 8601); defaults to the previous cycle manifest')
    .option('--pool <amount>', 'pool size in whole tokens (overrides the manifest)')
    .option('--decimals <n>', 'token decimals for display and --pool parsing', '7')
    .option('--map <path>', 'JSON map of github handle -> Stellar address')
    .option('--max-prs <n>', 'maximum number of merged pull requests to consider', '300')
    .option('--json', 'print the result as JSON instead of a table')
    .option('--explain', 'print JSON with contributor and pull request provenance')
    .action(async (options: SimulateFlags, command: Command) => {
      const globals = command.optsWithGlobals<{ config?: string; verbose?: boolean }>();
      const result = await runSimulate({
        ...options,
        ...(globals.config ? { configPath: globals.config } : {}),
        ...(globals.verbose === true ? { verbose: true } : {}),
      });
      if (options.json || options.explain) {
        process.stdout.write(`${serializeSimulation(result)}\n`);
        return;
      }
      printSimulation(result);
    });
}

/** JSON-safe projection of a simulation result (bigints become strings). */
export function serializeSimulation(result: SimulationResult): string {
  return JSON.stringify(
    {
      repos: result.repos,
      cycleId: result.cycleId === null ? null : cycleIdToJson(result.cycleId),
      poolAmount: result.poolAmount.toString(),
      tokenDecimals: result.tokenDecimals,
      totalIssuesClosed: result.totalIssuesClosed,
      dustRemainder: result.dustRemainder.toString(),
      mergedPullRequests: result.mergedPullRequests,
      since: result.since,
      allocations: result.allocations.map((entry) => ({
        github: entry.github,
        address: entry.address,
        issuesClosed: entry.issuesClosed,
        sharePercent: entry.sharePercent,
        amount: entry.amount.toString(),
      })),
      unmappedContributors: result.unmappedContributors,
      ...(result.provenance ? { provenance: result.provenance } : {}),
      cost: {
        ...result.cost,
        classicFeeStroops: result.cost.classicFeeStroops.toString(),
        resourceFeeStroops: result.cost.resourceFeeStroops.toString(),
        totalStroops: result.cost.totalStroops.toString(),
      },
    },
    null,
    2,
  );
}
