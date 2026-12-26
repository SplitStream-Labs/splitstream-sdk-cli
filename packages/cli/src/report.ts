import {
  computeManifestRoot,
  formatTokenAmount,
  truncateAddress,
  type CycleInfo,
  type Manifest,
} from '@splitstream/sdk';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

/**
 * Transparency report generation.
 *
 * The output is plain markdown with no embedded HTML, so it renders correctly
 * in GitHub release notes, PR descriptions, and issue comments.
 */

/** Filename written when the caller does not pass `--out`. */
export const DEFAULT_REPORT_PATH = 'SPLITSTREAM_REPORT.md';

/** One contributor's row in the report. */
export interface ReportEntry {
  readonly github: string;
  readonly address: string;
  /** Distinct issues closed by this contributor's merged PRs this cycle. */
  readonly issuesClosed: number;
  /** Amount in base units. */
  readonly amount: bigint;
  readonly claimed: boolean;
}

/** Everything the report needs. */
export interface ReportInput {
  readonly manifest: Manifest;
  readonly entries: readonly ReportEntry[];
  /**
   * Token decimals, read from the token contract at runtime - the manifest
   * does not carry them.
   */
  readonly tokenDecimals: number;
  /** Address the payouts come from, for verification. */
  readonly vaultContractId: string;
  /** Human-readable network name, e.g. `testnet`. */
  readonly network: string;
  /** Payout token symbol, when known. */
  readonly tokenSymbol?: string;
  /** Timestamp to stamp on the report; defaults to now. */
  readonly generatedAt?: Date;
  /** stellar.expert account link for the vault, when the network is known. */
  readonly accountExplorerUrl?: string | null;
  /**
   * The cycle as stored by the vault, when it could be read. Used to check the
   * manifest against the chain instead of trusting the manifest alone.
   */
  readonly cycleInfo?: CycleInfo | null;
  /** Why {@link cycleInfo} is unavailable, when the read failed. */
  readonly cycleInfoError?: string;
  /** Where the manifest was loaded from, for auditing. */
  readonly manifestSource?: string;
  /** When the manifest was generated; defaults to `manifest.generatedAt`. */
  readonly manifestGeneratedAt?: string;
}

/** Machine-readable outcome of the root check. */
export type RootStatusKind = 'match' | 'mismatch' | 'unposted' | 'unchecked' | 'error';

/** Human-readable root check details, with a stable kind for summaries. */
export interface RootStatus {
  readonly kind: RootStatusKind;
  readonly summary: string;
  readonly warning: string | null;
}

/** Structured result of a report run, without parsing the generated markdown. */
export interface ReportSummary {
  readonly claimed: number;
  readonly total: number;
  readonly rootStatus: RootStatusKind;
  readonly path: string | null;
}

/** Builds the summary from the structured entries, never from markdown. */
export function summarizeReport(options: {
  entries: readonly ReportEntry[];
  rootStatus: RootStatusKind;
  path: string | null;
}): ReportSummary {
  return {
    claimed: options.entries.filter((entry) => entry.claimed).length,
    total: options.entries.length,
    rootStatus: options.rootStatus,
    path: options.path,
  };
}

const TRUNCATION_LEADING = 6;
const TRUNCATION_TRAILING = 6;

/** Escapes the characters that would break a markdown table cell. */
function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function normalizeHandle(value: string): string {
  return value.trim().replace(/^@/, '').trim();
}

/** Renders the report as a markdown string. */
export function generateReport(input: ReportInput): string {
  const { manifest } = input;
  const decimals = input.tokenDecimals;
  const unit = input.tokenSymbol ?? 'tokens';
  const generatedAt = (input.generatedAt ?? new Date()).toISOString();

  const sorted = input.entries
    .map((entry) => ({ ...entry, github: normalizeHandle(entry.github) }))
    .sort(
      (a, b) => b.issuesClosed - a.issuesClosed ||
        a.github.localeCompare(b.github, 'en') || a.address.localeCompare(b.address, 'en'),
    );

  const totalPaid = sorted.filter((entry) => entry.claimed).reduce((sum, entry) => sum + entry.amount, 0n);
  const totalAllocated = sorted.reduce((sum, entry) => sum + entry.amount, 0n);
  const claimedCount = sorted.filter((entry) => entry.claimed).length;

  const rootStatus = describeRootStatus(input);
  const manifestGeneratedAt = input.manifestGeneratedAt ?? manifest.generatedAt;

  const lines: string[] = [];

  lines.push(`# SplitStream payout report - cycle ${manifest.cycleId}`);
  lines.push('');
  lines.push(`Generated ${generatedAt} from manifest root \`${manifest.merkleRoot}\`.`);
  lines.push('');
  lines.push('## Cycle summary');
  lines.push('');
  lines.push(`- **Network:** ${input.network}`);
  lines.push(`- **Vault contract:** \`${input.vaultContractId}\``);
  lines.push(`- **Manifest generated:** ${manifestGeneratedAt === '' ? 'unknown' : manifestGeneratedAt}`);
  if (input.manifestSource !== undefined && input.manifestSource !== '') {
    lines.push(`- **Manifest source:** \`${input.manifestSource}\``);
  }
  lines.push(`- **Pool funded:** ${formatTokenAmount(manifest.poolAmount, decimals)} ${unit}`);
  lines.push(`- **Contributors:** ${sorted.length}`);
  lines.push(`- **Issues closed:** ${manifest.totalIssuesClosed}`);
  lines.push(`- **Allocated:** ${formatTokenAmount(totalAllocated, decimals)} ${unit}`);
  lines.push(
    `- **Claimed so far:** ${formatTokenAmount(totalPaid, decimals)} ${unit} (${claimedCount}/${sorted.length} contributors)`,
  );
  lines.push(
    `- **Dust remainder:** ${formatTokenAmount(manifest.dustRemainder, decimals)} ${unit}`,
  );
  lines.push(`- **Root check:** ${rootStatus.summary}`);
  lines.push('');

  if (rootStatus.warning !== null) {
    lines.push(`> **Warning:** ${rootStatus.warning}`);
    lines.push('');
  }

  lines.push('## Allocations');
  lines.push('');
  lines.push('| GitHub | Stellar address | Issues closed | Amount | Claimed |');
  lines.push('| --- | --- | ---: | ---: | :---: |');
  for (const entry of sorted) {
    lines.push(
      `| @${cell(entry.github)} | \`${truncateAddress(entry.address, TRUNCATION_LEADING, TRUNCATION_TRAILING)}\` | ` +
        `${entry.issuesClosed} | ${formatTokenAmount(entry.amount, decimals)} | ${entry.claimed ? 'yes' : 'no'} |`,
    );
  }
  lines.push('');

  if (manifest.dustRemainder > 0n) {
    lines.push(
      `> ${formatTokenAmount(manifest.dustRemainder, decimals)} ${unit} of dust remains in the vault because the pool ` +
        'does not divide evenly across the issues closed. It stays available for the next cycle.',
    );
    lines.push('');
  }

  lines.push('## Verify this report');
  lines.push('');
  lines.push(
    'Every row is derived from the cycle manifest and the vault contract, so anyone can reproduce it:',
  );
  lines.push('');
  lines.push('```bash');
  lines.push(`splitstream status --cycle ${manifest.cycleId} --manifest <path-to-manifest.json>`);
  lines.push('```');
  lines.push('');
  if (input.accountExplorerUrl) {
    lines.push(`Vault: ${input.accountExplorerUrl}`);
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Compares the manifest root with the root the vault actually stores.
 *
 * A report is only evidence if its rows hash to the posted root, so a mismatch
 * (or an unposted cycle) is called out in the report rather than silently
 * printed as if the numbers were final.
 */
export function describeRootStatus(
  input: Pick<ReportInput, 'manifest' | 'cycleInfo' | 'cycleInfoError'>,
): RootStatus {
  // The manifest's published root is only a claim about its rows. Recompute it
  // from the rows so a hand-edited entry cannot hide behind an unchanged root.
  const tamper = describeRowsVersusRoot(input.manifest);
  if (tamper !== null) return tamper;

  if (input.cycleInfoError !== undefined) {
    return {
      kind: 'error',
      summary: 'not checked (the on-chain read failed)',
      warning: `the vault could not be read, so the root was not verified: ${input.cycleInfoError}`,
    };
  }
  if (input.cycleInfo === undefined) {
    return { kind: 'unchecked', summary: 'not checked (no on-chain read requested)', warning: null };
  }
  if (input.cycleInfo === null) {
    return {
      kind: 'unposted',
      summary: 'MISMATCH - cycle has no posted root on-chain',
      warning:
        `cycle ${input.manifest.cycleId} has no root posted on-chain. The allocations below come from ` +
        'the manifest only and cannot be claimed until the root is relayed.',
    };
  }
  const replacedNote = input.cycleInfo.replaced
    ? ' The cycle root was challenged and replaced on-chain.'
    : '';
  if (input.cycleInfo.root !== input.manifest.merkleRoot) {
    return {
      kind: 'mismatch',
      summary:
        'MISMATCH - manifest root differs from the on-chain root' +
        (input.cycleInfo.replaced ? ' (root was replaced)' : ''),
      warning:
        `the on-chain root is \`${input.cycleInfo.root}\` but the manifest says ` +
        `\`${input.manifest.merkleRoot}\`. Claims built from this manifest would fail with InvalidProof. ` +
        `Fetch the current manifest (the root may have been challenged and replaced) before relying on ` +
        `this report.${replacedNote}`,
    };
  }
  const challenge = input.cycleInfo.claimsStarted
    ? 'root is final'
    : `challenge window closes ${new Date(Number(input.cycleInfo.claimsOpenAt) * 1000).toISOString()}`;
  const replacedSuffix = input.cycleInfo.replaced ? ', root was challenged and replaced' : '';
  return {
    kind: 'match',
    summary: `matches the on-chain root (\`${input.cycleInfo.root}\`, ${challenge}${replacedSuffix})`,
    warning: input.cycleInfo.replaced
      ? 'the cycle root was challenged and replaced on-chain; this manifest matches the replacement root.'
      : null,
  };
}

/**
 * Recomputes the Merkle root from `manifest.entries` and compares it with the
 * root the manifest publishes. Returns `null` when they agree (or when the
 * manifest has no rows to hash, which has no meaningful root).
 */
function describeRowsVersusRoot(manifest: Manifest): RootStatus | null {
  if (manifest.entries.length === 0) return null;
  const recomputed = computeManifestRoot(manifest);
  if (recomputed === manifest.merkleRoot) return null;
  return {
    kind: 'mismatch',
    summary: 'MISMATCH - manifest rows do not hash to the manifest root',
    warning:
      `the rows in this manifest hash to \`${recomputed}\` but it publishes root ` +
      `\`${manifest.merkleRoot}\`. The entries or amounts were changed after the root was computed, ` +
      'so claims built from these rows would fail with InvalidProof. Do not rely on the table below; ' +
      'fetch the original manifest.',
  };
}

/**
 * Writes the report to disk atomically.
 *
 * Missing parent directories are created. The content goes to a temporary file
 * in the destination directory (so the final rename never crosses a filesystem)
 * and is then renamed over the target, so an interrupted write can never leave
 * a truncated report behind: readers see either the old file or the new one.
 */
export function writeReport(path: string, content: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });

  const temporaryPath = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(temporaryPath, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}
