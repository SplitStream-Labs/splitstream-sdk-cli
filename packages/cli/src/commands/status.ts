import {
  SplitStreamClient,
  computeManifestRoot,
  formatTokenAmount,
  formatTokenAmountWithSeparators,
  isValidStellarAddress,
  truncateAddress,
  type CycleId,
  type CycleInfo,
  type Manifest,
  type VestingInfo,
} from '@splitstream/sdk';
import type { Command } from 'commander';

import {
  isClaimWindowOpenWithClock,
  localClaimWindowClock,
  resolveClaimWindowClock,
  type ClaimWindowClock,
} from '../claimClock.js';
import { mapWithConcurrency } from '../concurrency.js';
import { loadConfig, networkLabel, requireChainConfig } from '../config.js';
import { cycleIdFromBigInt, cycleIdToJson, parseCycleIdArg } from '../cycleId.js';
import {
  ManifestNotFoundError,
  discoverManifestCycleIds,
  loadManifest,
  type FetchTextLike,
  type ManifestNotFoundSource,
} from '../manifest.js';
import { heading, label, note, renderTable, warn } from '../output.js';
import { parseStrictIntFlag } from '../parse.js';

export interface StatusDependencies {
  manifestFetchImpl?: FetchTextLike;
}

/**
 * `splitstream status` - reads the chain and renders an operator view.
 *
 * With `--contributor` it shows that account's claimable amount, vesting
 * schedule and per-cycle claim status. Without one it shows the maintainer
 * aggregate: the vault reserve, the recent cycle roots, and (when a manifest is
 * available locally) the last cycle's distribution summary.
 *
 * It deliberately never enumerates contributors from the chain: the contract
 * does not expose a contributor list, so doing so would be a lie.
 */

export interface StatusFlags {
  contributor?: string;
  cycle?: string;
  cycles?: string;
  concurrency?: string;
  manifest?: string;
  repo?: string;
  ref?: string;
  json?: boolean;
  skipNetworkCheck?: boolean;
  verbose?: boolean;
}

const DEFAULT_STATUS_CONCURRENCY = 5;
const MAX_STATUS_CONCURRENCY = 20;

function parseConcurrency(value: string | undefined): number {
  const concurrency =
    value === undefined ? DEFAULT_STATUS_CONCURRENCY : Number.parseInt(value, 10);
  if (!Number.isInteger(concurrency) || concurrency <= 0 || concurrency > MAX_STATUS_CONCURRENCY) {
    throw new Error(
      `--concurrency must be an integer between 1 and ${MAX_STATUS_CONCURRENCY}, received "${value}"`,
    );
  }
  return concurrency;
}

export interface CycleStatus {
  readonly cycleId: CycleId;
  /** Posted cycle record, or null when no root has been posted. */
  readonly info: CycleInfo | null;
  /** Whether the queried contributor has claimed, or null without one. */
  readonly hasClaimed: boolean | null;
}

export interface ContributorStatus {
  readonly address: string;
  /** Amount sitting in the vault, claimed but not yet withdrawn. */
  readonly balance: bigint;
  readonly vesting: VestingInfo | null;
  readonly claimedCycles: readonly CycleId[];
  /** Posted, unclaimed cycles whose challenge window has elapsed. */
  readonly pendingCycles: readonly CycleId[];
  /** Posted cycles still inside the 24h challenge window. */
  readonly challengeCycles: readonly CycleId[];
}

/**
 * Overall verdict of a manifest root check.
 *
 * - `match`: the rows hash to the published root and the vault stores that root
 * - `mismatch`: the rows, the published root and the vault disagree somewhere
 * - `unposted`: the manifest's cycle is displayed but has no root on-chain
 * - `unchecked`: the manifest's cycle is not among the displayed cycles
 */
export type ManifestRootStatus = 'match' | 'mismatch' | 'unposted' | 'unchecked';

export interface ManifestRootCheck {
  readonly status: ManifestRootStatus;
  /** Root published in the manifest (`merkleRoot`). */
  readonly manifestRoot: string;
  /** Root recomputed from the manifest's rows, or null when they cannot be hashed. */
  readonly recomputedRoot: string | null;
  /** Root stored by the vault, or null when unposted or not checked. */
  readonly onChainRoot: string | null;
  /** Whether the manifest's cycle was read from the chain by this run. */
  readonly onChainChecked: boolean;
}

export interface ManifestSummary {
  readonly source: string;
  readonly cycleId: CycleId;
  readonly poolAmount: bigint;
  readonly totalIssuesClosed: number;
  readonly contributorCount: number;
  readonly dustRemainder: bigint;
  readonly rootCheck: ManifestRootCheck;
  readonly manifest: Manifest;
}

/**
 * Result of checking the vault reserve invariant:
 *
 *   reserveBalance = totalCredited + vestingReserved + availableFunds
 *
 * The four amounts come from separate RPC reads, so a mismatch can also mean
 * the ledger moved between reads - the check flags it for a human (and a
 * re-run) rather than treating it as proof the vault is broken.
 */
export interface ReserveInvariantCheck {
  /** True when the four reserve amounts reconcile exactly. */
  readonly ok: boolean;
  /** `reserveBalance - totalCredited - vestingReserved`. */
  readonly expectedAvailableFunds: bigint;
  /** `availableFunds - expectedAvailableFunds`; 0n when they reconcile. */
  readonly discrepancy: bigint;
  /** True when `reserveBalance < totalCredited + vestingReserved`. */
  readonly balanceBelowLiabilities: boolean;
}

export interface StatusResult {
  readonly network: string;
  readonly rpcUrl: string;
  readonly vaultContractId: string;
  readonly tokenContractId: string;
  readonly tokenDecimals: number;
  /** Payout token symbol read from the token contract, or null when unavailable. */
  readonly tokenSymbol: string | null;
  /** Total token balance held by the vault, including liabilities. */
  readonly reserveBalance: bigint;
  /** Tokens above credited balances and vesting liability. */
  readonly availableFunds: bigint;
  readonly totalCredited: bigint;
  readonly vestingReserved: bigint;
  /**
   * Whether the four reserve amounts above reconcile. Computed by
   * `collectStatus`; `printStatus`/`serializeStatus` recompute it when a
   * hand-built result does not carry one.
   */
  readonly reserveInvariant?: ReserveInvariantCheck;
  readonly cycles: readonly CycleStatus[];
  readonly contributor: ContributorStatus | null;
  /** Clock used to classify cycles against the challenge window. */
  readonly claimClock: ClaimWindowClock;
  readonly manifest: ManifestSummary | null;
  /**
   * A malformed manifest is reported, never mistaken for a missing one.
   * Likewise, a manifest the user explicitly asked for (via `--manifest`,
   * a remote `--repo`, or a local `--repo` directory) that could not be
   * loaded is reported here with its underlying reason. Only an ordinary
   * local-discovery miss leaves this null.
   */
  readonly manifestError: string | null;
  /**
   * Which lookup produced `manifestError` when it was a not-found failure,
   * or null for a parse failure / no surfaced failure. Lets `printStatus`
   * say "the remote fetch failed" instead of "no local manifest found".
   */
  readonly manifestNotFoundSource?: ManifestNotFoundSource | null;
}

/**
 * Chooses which cycles to query.
 *
 * The vault does not expose a cycle counter through the SDK surface, so the
 * anchor comes from the local `manifests/` directory when there is one, and
 * falls back to counting up from cycle 1. `--cycle` pins it exactly.
 */
export function resolveCycleIds(flags: StatusFlags, cwd: string = process.cwd()): CycleId[] {
  if (flags.cycle !== undefined) {
    return [parseCycleIdArg(flags.cycle)];
  }

  const count = parseStrictIntFlag(flags.cycles, { flag: '--cycles', min: 1, max: 200 }) ?? 5;

  const known = discoverManifestCycleIds(cwd);
  // When manifests exist, anchor to the most recent cycle id.
  // When none exist, anchor at count - 1 so that --cycles N returns 0..N-1
  // (cycle ids are zero-based).
  const anchor = known.length > 0 ? (known[known.length - 1] as CycleId) : count - 1;
  const anchorBig = BigInt(anchor);

  const ids: CycleId[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const id = anchorBig - BigInt(offset);
    if (id >= 0n) ids.push(cycleIdFromBigInt(id));
  }
  return ids;
}

function recomputeRoot(manifest: Manifest): string | null {
  try {
    return computeManifestRoot(manifest);
  } catch {
    // A manifest with no rows (or rows the leaf encoder rejects) has no tree to
    // compare; the caller reports that as a mismatch rather than crashing.
    return null;
  }
}

/**
 * Compares a manifest's published root with the tree recomputed from its rows
 * and, when the manifest's cycle is among `cycles`, with the vault's root.
 *
 * Only the cycles already read for display are consulted, so this never makes
 * an extra RPC call. A disagreement anywhere wins over "unposted" and
 * "unchecked": a manifest whose rows do not hash to its own root is wrong no
 * matter what the chain says.
 */
export function checkManifestRoot(
  manifest: Manifest,
  cycles: readonly CycleStatus[],
): ManifestRootCheck {
  const manifestRoot = manifest.merkleRoot;
  const recomputedRoot = recomputeRoot(manifest);
  // Cycle ids are `number | bigint`; compare values, not representations.
  const manifestCycle = BigInt(manifest.cycleId);
  const displayed = cycles.find((cycle) => BigInt(cycle.cycleId) === manifestCycle);
  const onChainRoot = displayed?.info?.root ?? null;

  let status: ManifestRootStatus;
  if (recomputedRoot !== manifestRoot) {
    status = 'mismatch';
  } else if (displayed === undefined) {
    status = 'unchecked';
  } else if (onChainRoot === null) {
    status = 'unposted';
  } else {
    status = onChainRoot === manifestRoot ? 'match' : 'mismatch';
  }

  return { status, manifestRoot, recomputedRoot, onChainRoot, onChainChecked: displayed !== undefined };
}

/**
 * Checks the reserve invariant over the four amounts `status` prints:
 * `availableFunds` must equal `reserveBalance - totalCredited -
 * vestingReserved`, and the balance must cover both liabilities. Pure, so
 * tests can feed it synthetic inconsistent amounts.
 */
export function checkReserveInvariant(input: {
  readonly reserveBalance: bigint;
  readonly totalCredited: bigint;
  readonly vestingReserved: bigint;
  readonly availableFunds: bigint;
}): ReserveInvariantCheck {
  const expectedAvailableFunds = input.reserveBalance - input.totalCredited - input.vestingReserved;
  const discrepancy = input.availableFunds - expectedAvailableFunds;
  const balanceBelowLiabilities = input.reserveBalance < input.totalCredited + input.vestingReserved;
  return {
    ok: discrepancy === 0n && !balanceBelowLiabilities,
    expectedAvailableFunds,
    discrepancy,
    balanceBelowLiabilities,
  };
}

/** Reads everything `status` prints. Separated from printing so it is testable. */
export async function collectStatus(
  client: SplitStreamClient,
  flags: StatusFlags,
  meta: { network: string; rpcUrl: string; vaultContractId: string; tokenContractId: string },
  cwd: string = process.cwd(),
  githubTokenOrDeps?: string | StatusDependencies,
): Promise<StatusResult> {
  const githubToken =
    typeof githubTokenOrDeps === 'string' ? githubTokenOrDeps : undefined;
  const deps =
    typeof githubTokenOrDeps === 'object' ? githubTokenOrDeps : {};
  if (flags.contributor !== undefined && !isValidStellarAddress(flags.contributor)) {
    throw new Error(`Invalid Stellar address for --contributor: "${flags.contributor}"`);
  }

  const [
    tokenDecimals,
    tokenSymbol,
    reserveBalance,
    availableFunds,
    totalCredited,
    vestingReserved,
  ] = await Promise.all([
    client.getTokenDecimals(),
    typeof client.getTokenSymbol === 'function'
      ? client.getTokenSymbol().catch(() => null)
      : Promise.resolve(null),
    client.getReserveBalance(),
    client.getAvailableFunds(),
    client.getTotalCredited(),
    client.getVestingReserved(),
  ]);
  const cycleIds = resolveCycleIds(flags, cwd);
  const concurrency = parseConcurrency(flags.concurrency);
  const claimClock = await resolveClaimWindowClock(client);

  const cycles: CycleStatus[] = await mapWithConcurrency(
    cycleIds,
    concurrency,
    async (cycleId) => {
      // Cycle ids are u64 on-chain; the SDK encodes them as u64.
      const info = await client.getCycleInfo(cycleId);
      const hasClaimed =
        info !== null && flags.contributor
          ? await client.hasClaimed(cycleId, flags.contributor)
          : null;
      return { cycleId, info, hasClaimed };
    },
  );

  let contributor: ContributorStatus | null = null;
  if (flags.contributor) {
    const [balance, vesting] = await Promise.all([
      client.getBalance(flags.contributor),
      client.getVesting(flags.contributor),
    ]);
    contributor = {
      address: flags.contributor,
      balance,
      vesting,
      claimedCycles: cycles.filter((entry) => entry.hasClaimed === true).map((entry) => entry.cycleId),
      pendingCycles: cycles
        .filter(
          (entry) =>
            entry.info !== null &&
            entry.hasClaimed === false &&
            isClaimWindowOpenWithClock(entry.info, claimClock),
        )
        .map((entry) => entry.cycleId),
      challengeCycles: cycles
        .filter(
          (entry) =>
            entry.info !== null &&
            entry.hasClaimed === false &&
            !isClaimWindowOpenWithClock(entry.info, claimClock),
        )
        .map((entry) => entry.cycleId),
    };
  }

  let manifest: ManifestSummary | null = null;
  let manifestError: string | null = null;
  let manifestNotFoundSource: ManifestNotFoundSource | null = null;
  try {
    const anchoredCycle = cycles[cycles.length - 1]?.cycleId ?? 0;
    const loaded = await loadManifest({
      cycleId: anchoredCycle,
      ...(flags.manifest ? { manifestPath: flags.manifest } : {}),
      ...(flags.repo ? { repo: flags.repo } : {}),
      ...(flags.ref ? { gitRef: flags.ref } : {}),
      ...(githubToken ? { githubToken } : {}),
      ...(deps.manifestFetchImpl ? { fetchImpl: deps.manifestFetchImpl } : {}),
    });
    manifest = {
      source: loaded.source,
      cycleId: loaded.manifest.cycleId,
      poolAmount: loaded.manifest.poolAmount,
      totalIssuesClosed: loaded.manifest.totalIssuesClosed,
      contributorCount: loaded.manifest.entries.length,
      dustRemainder: loaded.manifest.dustRemainder,
      rootCheck: checkManifestRoot(loaded.manifest, cycles),
      manifest: loaded.manifest,
    };
  } catch (error) {
    // A missing manifest found by ordinary local discovery is optional
    // context. A manifest that exists but does not parse is a real signal
    // (tampering, bad generation) and must surface - and so must a manifest
    // the user explicitly asked for (an `--manifest` path, a local `--repo`
    // checkout, or a remote `--repo` fetch) that could not be loaded: its
    // reason (404, network failure, unreadable path, ...) is actionable in a
    // way "no local manifest found" is not.
    if (error instanceof ManifestNotFoundError) {
      if (error.source !== 'local-discovery') {
        manifestError = error.message;
        manifestNotFoundSource = error.source;
      }
    } else {
      manifestError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    ...meta,
    tokenDecimals,
    tokenSymbol,
    reserveBalance,
    availableFunds,
    totalCredited,
    vestingReserved,
    reserveInvariant: checkReserveInvariant({
      reserveBalance,
      totalCredited,
      vestingReserved,
      availableFunds,
    }),
    cycles,
    contributor,
    claimClock,
    manifest,
    manifestError,
    manifestNotFoundSource,
  };
}

function shortRoot(root: string | null): string {
  return root === null ? '-' : `${root.slice(0, 10)}...${root.slice(-8)}`;
}

/** One-word state of a posted cycle, including the challenge window. */
export function cycleStatusText(
  cycle: CycleStatus,
  clock: ClaimWindowClock = localClaimWindowClock(),
): string {
  if (cycle.info === null) return 'not posted';
  const replaced = cycle.info.replaced ? 'replaced; ' : '';
  if (cycle.info.claimsStarted) return `${replaced}claims started`;
  if (isClaimWindowOpenWithClock(cycle.info, clock)) return `${replaced}claims open`;
  const opensAt = new Date(Number(cycle.info.claimsOpenAt) * 1000).toISOString();
  return `${replaced}challenge window (opens ${opensAt})`;
}

/** Short form of a root check for the summary table. */
export function rootCheckText(check: ManifestRootCheck): string {
  switch (check.status) {
    case 'match':
      return 'matches the on-chain root';
    case 'mismatch':
      return 'MISMATCH';
    case 'unposted':
      return 'no root posted on-chain';
    case 'unchecked':
      return 'not checked against the chain';
  }
}

/**
 * Explains every problem a root check found, one sentence each, so a stale or
 * tampered manifest is never presented as the last known cycle without comment.
 */
export function rootCheckWarnings(check: ManifestRootCheck, cycleId: CycleId): string[] {
  const warnings: string[] = [];

  if (check.recomputedRoot === null) {
    warnings.push(
      `the cycle ${cycleId} manifest rows could not be hashed into a Merkle tree, so its published ` +
        `root (${check.manifestRoot}) cannot be verified.`,
    );
  } else if (check.recomputedRoot !== check.manifestRoot) {
    warnings.push(
      `the cycle ${cycleId} manifest root (${check.manifestRoot}) does not match the tree recomputed ` +
        `from its own rows (${check.recomputedRoot}). The manifest has been edited or was generated ` +
        'by a diverged scheme; do not rely on these numbers.',
    );
  }

  if (check.onChainChecked && check.onChainRoot === null) {
    warnings.push(
      `cycle ${cycleId} has no root posted on-chain. The summary comes from the manifest only and ` +
        'nothing in it is claimable until the root is relayed.',
    );
  } else if (check.onChainRoot !== null && check.onChainRoot !== check.manifestRoot) {
    warnings.push(
      `the cycle ${cycleId} on-chain root (${check.onChainRoot}) does not match the manifest root ` +
        `(${check.manifestRoot}). The manifest is stale or the root was challenged and replaced; ` +
        'claims built from it would fail with InvalidProof.',
    );
  }

  return warnings;
}

export function printStatus(result: StatusResult): void {
  const decimals = result.tokenDecimals;
  const unitSuffix = result.tokenSymbol ? ` ${result.tokenSymbol}` : '';

  process.stdout.write(`\n${heading(`SplitStream status - ${result.network}`)}\n`);
  process.stdout.write(`${label('rpc:')} ${result.rpcUrl}\n`);
  process.stdout.write(`${label('vault:')} ${result.vaultContractId}\n`);
  process.stdout.write(
    `${label('token:')} ${result.tokenContractId}${result.tokenSymbol ? ` (${result.tokenSymbol})` : ''}\n\n`,
  );

  const reserveInvariant = result.reserveInvariant ?? checkReserveInvariant(result);
  const fmt = (value: bigint): string => formatTokenAmountWithSeparators(value, decimals);

  process.stdout.write(
    `${heading('Vault reserve')}\n${renderTable(
      ['metric', 'value'],
      [
        ['token balance (on hand)', `${formatTokenAmountWithSeparators(result.reserveBalance, decimals)}${unitSuffix}`],
        ['credited to contributors', `${formatTokenAmountWithSeparators(result.totalCredited, decimals)}${unitSuffix}`],
        ['vesting liability', `${formatTokenAmountWithSeparators(result.vestingReserved, decimals)}${unitSuffix}`],
        ['available funds (sweepable)', `${formatTokenAmountWithSeparators(result.availableFunds, decimals)}${unitSuffix}`],
        [
          'reserve invariant',
          reserveInvariant.ok
            ? 'ok (balance = credited + vesting + available)'
            : 'INCONSISTENT - see warning below',
        ],
        ['token decimals', String(decimals)],
      ],
    )}\n`,
  );
  if (!reserveInvariant.ok) {
    // These four amounts are separate RPC reads, not one snapshot: a ledger
    // change between reads can also produce a mismatch, so say that instead
    // of declaring the vault broken.
    if (reserveInvariant.balanceBelowLiabilities) {
      process.stdout.write(
        warn(
          `vault reserve invariant violated: token balance on hand (${fmt(result.reserveBalance)}) is less than ` +
            `credited + vesting liabilities (${fmt(result.totalCredited + result.vestingReserved)}). ` +
            'The vault appears underfunded against what it owes.\n',
        ),
      );
    }
    if (reserveInvariant.discrepancy !== 0n) {
      process.stdout.write(
        warn(
          `vault reserve invariant does not reconcile: available funds (${fmt(result.availableFunds)}) != ` +
            `token balance (${fmt(result.reserveBalance)}) - credited (${fmt(result.totalCredited)}) - ` +
            `vesting (${fmt(result.vestingReserved)}) = ${fmt(reserveInvariant.expectedAvailableFunds)} ` +
            `(difference ${fmt(reserveInvariant.discrepancy)}). ` +
            'These values are read in separate RPC calls, so a state change between reads can also explain ' +
            'this; re-run status to confirm before trusting the sweepable amount.\n',
        ),
      );
    }
  }
  process.stdout.write('\n');

  process.stdout.write(`${heading('Cycle distributions')}\n`);
  if (result.cycles.length === 0) {
    process.stdout.write(note('no cycles to show\n\n'));
  } else {
    process.stdout.write(
      `${renderTable(
        ['cycle', 'status', 'root', ...(result.contributor ? ['claimed'] : [])],
        result.cycles.map((cycle) => [
          String(cycle.cycleId),
          cycleStatusText(cycle, result.claimClock),
          shortRoot(cycle.info?.root ?? null),
          ...(result.contributor
            ? [cycle.hasClaimed === null ? '-' : cycle.hasClaimed ? 'yes' : 'no']
            : []),
        ]),
      )}\n`,
    );
    process.stdout.write(
      note(
        'A posted root is not claimable until its 24-hour challenge window elapses; ' +
          'the contract enforces this and rejects early claims with ClaimsNotYetOpen.\n\n',
      ),
    );
  }

  if (result.contributor) {
    const vesting = result.contributor.vesting;
    const vestingText =
      vesting === null
        ? 'none'
        : `${formatTokenAmount(vesting.total - vesting.claimed, decimals)}${unitSuffix} unvested of ` +
          `${formatTokenAmount(vesting.total, decimals)}${unitSuffix} (starts at ledger ${vesting.startLedger}, ` +
          `${vesting.durationLedgers} ledgers)`;

    process.stdout.write(
      `${heading(`Contributor ${truncateAddress(result.contributor.address)}`)}\n${renderTable(
        ['metric', 'value'],
        [
          ['claimable in vault', `${formatTokenAmountWithSeparators(result.contributor.balance, decimals)}${unitSuffix}`],
          ['vesting', vestingText],
          [
            'pending claimable cycles',
            result.contributor.pendingCycles.length === 0
              ? 'none'
              : result.contributor.pendingCycles.join(', '),
          ],
          [
            'cycles in challenge window',
            result.contributor.challengeCycles.length === 0
              ? 'none'
              : result.contributor.challengeCycles.join(', '),
          ],
          [
            'already claimed cycles',
            result.contributor.claimedCycles.length === 0
              ? 'none'
              : result.contributor.claimedCycles.join(', '),
          ],
        ],
      )}\n\n`,
    );
  }

  if (result.manifest) {
    const { rootCheck } = result.manifest;
    process.stdout.write(
      `${heading(`Last known cycle ${result.manifest.cycleId}`)}\n${renderTable(
        ['metric', 'value'],
        [
          ['manifest', result.manifest.source],
          ['pool funded', `${formatTokenAmountWithSeparators(result.manifest.poolAmount, decimals)}${unitSuffix}`],
          ['contributors', String(result.manifest.contributorCount)],
          ['issues closed', String(result.manifest.totalIssuesClosed)],
          ['dust', `${formatTokenAmountWithSeparators(result.manifest.dustRemainder, decimals)}${unitSuffix}`],
          ['root check', rootCheckText(rootCheck)],
        ],
      )}\n`,
    );
    for (const message of rootCheckWarnings(rootCheck, result.manifest.cycleId)) {
      process.stdout.write(`${warn(message)}\n`);
    }
    if (!rootCheck.onChainChecked) {
      process.stdout.write(
        note(
          `Cycle ${result.manifest.cycleId} is outside the cycles shown above, so its root was not ` +
            `compared with the vault. Run \`splitstream status --cycle ${result.manifest.cycleId}\` to check it.\n`,
        ),
      );
    }
    process.stdout.write(
      note(
        `Run \`splitstream report --cycle ${result.manifest.cycleId} --manifest <path>\` for the per-contributor breakdown.\n\n`,
      ),
    );
  } else if (result.manifestError !== null) {
    let message: string;
    switch (result.manifestNotFoundSource) {
      case 'remote-repo':
        message = `the manifest could not be fetched from the remote repository (--repo): ${result.manifestError}`;
        break;
      case 'explicit-manifest':
        message = `the requested --manifest path could not be read: ${result.manifestError}`;
        break;
      case 'local-repo':
        message = `no manifest was found in the requested --repo directory: ${result.manifestError}`;
        break;
      default:
        message = `the manifest could not be read or parsed, so only chain state is shown: ${result.manifestError}`;
        break;
    }
    process.stdout.write(warn(message) + '\n');
  } else {
    process.stdout.write(
      warn(
        'no local manifest found, so only chain state is shown. Contributor-level breakdowns come from ' +
          'the manifest, not the contract (the contract does not expose a contributor list).',
      ) + '\n',
    );
  }
}

/** JSON-safe projection of a status result. */
export function serializeStatus(result: StatusResult): string {
  const { claimClock, ...serializable } = result;
  void claimClock;
  return JSON.stringify(
    {
      ...serializable,
      reserveBalance: result.reserveBalance.toString(),
      availableFunds: result.availableFunds.toString(),
      totalCredited: result.totalCredited.toString(),
      vestingReserved: result.vestingReserved.toString(),
      reserveInvariant: (() => {
        const check = result.reserveInvariant ?? checkReserveInvariant(result);
        return {
          ok: check.ok,
          expectedAvailableFunds: check.expectedAvailableFunds.toString(),
          discrepancy: check.discrepancy.toString(),
          balanceBelowLiabilities: check.balanceBelowLiabilities,
        };
      })(),
      manifestNotFoundSource: result.manifestNotFoundSource ?? null,
      cycles: result.cycles.map((cycle) => ({
        cycleId: cycleIdToJson(cycle.cycleId),
        hasClaimed: cycle.hasClaimed,
        info: cycle.info
          ? {
              root: cycle.info.root,
              totalAmount: cycle.info.totalAmount.toString(),
              postedAt: cycle.info.postedAt.toString(),
              claimsOpenAt: cycle.info.claimsOpenAt.toString(),
              claimsStarted: cycle.info.claimsStarted,
              replaced: cycle.info.replaced,
            }
          : null,
      })),
      manifest: result.manifest
        ? {
            source: result.manifest.source,
            cycleId: cycleIdToJson(result.manifest.cycleId),
            poolAmount: result.manifest.poolAmount.toString(),
            totalIssuesClosed: result.manifest.totalIssuesClosed,
            contributorCount: result.manifest.contributorCount,
            dustRemainder: result.manifest.dustRemainder.toString(),
            rootCheck: result.manifest.rootCheck,
          }
        : null,
      contributor: result.contributor
        ? {
            ...result.contributor,
            claimedCycles: result.contributor.claimedCycles.map(cycleIdToJson),
            pendingCycles: result.contributor.pendingCycles.map(cycleIdToJson),
            challengeCycles: result.contributor.challengeCycles.map(cycleIdToJson),
            balance: result.contributor.balance.toString(),
            vesting: result.contributor.vesting
              ? {
                  total: result.contributor.vesting.total.toString(),
                  claimed: result.contributor.vesting.claimed.toString(),
                  startLedger: result.contributor.vesting.startLedger,
                  durationLedgers: result.contributor.vesting.durationLedgers,
                }
              : null,
          }
        : null,
    },
    null,
    2,
  );
}

/** Registers `splitstream status`. */
export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('show vault reserve, recent cycle distributions and a contributor position')
    .option('--contributor <G...>', 'contributor address to report on')
    .option('--cycle <id>', 'show a single cycle instead of a range')
    .option('--cycles <n>', 'how many recent cycles to show', '5')
    .option('--concurrency <n>', 'parallel contract reads', String(DEFAULT_STATUS_CONCURRENCY))
    .option('--manifest <path>', 'manifest supplying the last cycle summary')
    .option('--repo <owner/name>', 'repository to fetch the manifest from')
    .option('--ref <ref>', 'git ref to read manifests from', 'main')
    .option('--json', 'print the result as JSON instead of tables')
    .option('--rpc-url <url>', 'override SPLITSTREAM_RPC_URL')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .option('--skip-network-check', 'skip verifying SPLITSTREAM_NETWORK_PASSPHRASE against RPC getNetwork()')
    .action(async (options: StatusFlags & Record<string, string | boolean | undefined>, command: Command) => {
      const globals = command.optsWithGlobals<{ config?: string; verbose?: boolean }>();
      const rpcUrlOverride =
        typeof options.rpcUrl === 'string'
          ? options.rpcUrl
          : typeof options['rpc-url'] === 'string'
            ? options['rpc-url']
            : undefined;
      const passphraseOverride =
        typeof options.networkPassphrase === 'string'
          ? options.networkPassphrase
          : typeof options['network-passphrase'] === 'string'
            ? options['network-passphrase']
            : undefined;
      const vaultOverride = typeof options.vault === 'string' ? options.vault : undefined;
      const tokenOverride = typeof options.token === 'string' ? options.token : undefined;
      const config = loadConfig({
        verbose: globals.verbose === true || options.verbose === true,
        ...(globals.config ? { configPath: globals.config } : {}),
        ...(rpcUrlOverride ? { rpcUrl: rpcUrlOverride } : {}),
        ...(passphraseOverride ? { networkPassphrase: passphraseOverride } : {}),
        ...(vaultOverride ? { vaultContractId: vaultOverride } : {}),
        ...(tokenOverride ? { tokenContractId: tokenOverride } : {}),
        ...(options.skipNetworkCheck === true ? { skipNetworkCheck: true } : {}),
      });
      const chain = requireChainConfig(config);
      const client = new SplitStreamClient({
        ...chain,
        verifyNetwork: !config.skipNetworkCheck,
      });

      const result = await collectStatus(client, options, {
        network: networkLabel(chain.networkPassphrase),
        rpcUrl: chain.rpcUrl,
        vaultContractId: chain.vaultContractId,
        tokenContractId: chain.tokenContractId,
      }, process.cwd(), config.githubToken);

      if (options.json) {
        process.stdout.write(`${serializeStatus(result)}\n`);
        return;
      }
      printStatus(result);
    });
}
