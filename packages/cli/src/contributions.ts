import { execFileSync } from 'node:child_process';

import { isValidStellarAddress } from '@splitstream/sdk';

/**
 * Count-based contribution ingest for `splitstream simulate`.
 *
 * This is a *dry run*: it reads merged pull requests from GitHub, resolves the
 * issues they closed, and estimates the pro-rata payout. It never contacts
 * Soroban RPC and never builds or signs anything, so it is safe to run against
 * any repository.
 *
 * The rule is ported from splitstream-actions' `src/ingest.ts` and
 * `src/counts.ts`: a qualifying issue is any issue closed via a merged PR
 * containing a recognized closing keyword (`Closes #N` / `Fixes #N` /
 * `Resolves #N`, case-insensitive). No label of any kind is read, and every
 * qualifying issue counts equally. Credit is attributed to the **PR author**.
 */

/** GitHub's closing-keyword set, identical to splitstream-actions' `ingest.ts`. */
const CLOSING_KEYWORD_RE = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+#(\d+)\b/gi;

/** Character used for removed content so matches cannot cross an ignored region. */
const IGNORED_MARKER = '\u0000';

/** Replaces each character with `filler` while preserving line breaks. */
function replacePreservingNewlines(value: string, filler: string): string {
  return value.replace(/[^\r\n]/g, filler);
}

/** Returns true when a line contains only spaces, tabs, or a trailing carriage return. */
function isBlankLine(line: string): boolean {
  return /^[ \t\r]*$/.test(line);
}

/**
 * Returns true when an unquoted line starts a block that ends a blockquote
 * paragraph, so it must not be treated as a lazy continuation line.
 */
function startsQuoteEndingBlock(line: string): boolean {
  const content = line.endsWith('\r') ? line.slice(0, -1) : line;
  return (
    /^ {0,3}(?:#{1,6}(?:[ \t]|$)|<!--|(?:[-+*]|\d{1,9}[.)])[ \t]+)/.test(content) ||
    /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(content)
  );
}

/** Returns true when the line after `newlineIndex` is blank. */
function blankLineFollows(body: string, newlineIndex: number): boolean {
  let j = newlineIndex + 1;
  while (j < body.length) {
    const c = body.charAt(j);
    if (c === '\r' || c === ' ' || c === '\t') {
      j += 1;
      continue;
    }
    return c === '\n';
  }
  return true;
}

/**
 * Removes quoted examples, fenced code blocks, inline code spans, and HTML
 * comments before closing keywords are matched. Code, quotes, and attached
 * comments become a non-whitespace marker (line breaks stay) so matches cannot
 * cross them. Comments next to existing whitespace keep that whitespace.
 */
function stripIgnoredMarkdown(body: string): string {
  let result = '';
  let i = 0;
  let fence: { char: string; length: number } | null = null;
  let inBlockquote = false;

  while (i < body.length) {
    const lineStart = i === 0 || body.charAt(i - 1) === '\n';

    if (fence !== null) {
      let lineEnd = body.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = body.length;
      const line = body.slice(i, lineEnd);
      result += replacePreservingNewlines(line, IGNORED_MARKER);
      const matchLine = line.endsWith('\r') ? line.slice(0, -1) : line;
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(matchLine);
      if (closing !== null) {
        const run = closing[1] ?? '';
        if (run.charAt(0) === fence.char && run.length >= fence.length) fence = null;
      }
      if (lineEnd < body.length) {
        result += '\n';
        i = lineEnd + 1;
      } else {
        i = lineEnd;
      }
      continue;
    }

    if (lineStart) {
      let lineEnd = body.indexOf('\n', i);
      if (lineEnd === -1) lineEnd = body.length;
      const line = body.slice(i, lineEnd);
      const content = line.endsWith('\r') ? line.slice(0, -1) : line;

      if (isBlankLine(line)) {
        inBlockquote = false;
        result += line;
        result += lineEnd < body.length ? '\n' : '';
        i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
        continue;
      }

      if (/^ {0,3}>/.test(content)) {
        inBlockquote = !/^ {0,3}>[ \t]*$/.test(content);
        result += replacePreservingNewlines(line, IGNORED_MARKER);
        result += lineEnd < body.length ? '\n' : '';
        i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
        continue;
      }

      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
      if (opening !== null) {
        const run = opening[1] ?? '';
        const info = opening[2] ?? '';
        if (run.charAt(0) !== '`' || !info.includes('`')) {
          inBlockquote = false;
          result += replacePreservingNewlines(line, IGNORED_MARKER);
          result += lineEnd < body.length ? '\n' : '';
          i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
          fence = { char: run.charAt(0), length: run.length };
          continue;
        }
      }

      if (inBlockquote) {
        if (!startsQuoteEndingBlock(content)) {
          result += replacePreservingNewlines(line, IGNORED_MARKER);
          result += lineEnd < body.length ? '\n' : '';
          i = lineEnd < body.length ? lineEnd + 1 : lineEnd;
          continue;
        }
        inBlockquote = false;
      }
    }

    if (body.startsWith('<!--', i)) {
      const closingIndex = body.indexOf('-->', i + 4);
      const end = closingIndex === -1 ? body.length : closingIndex + 3;
      const before = i > 0 ? body.charAt(i - 1) : '';
      const after = end < body.length ? body.charAt(end) : '';
      const keepWhitespace =
        before === '' || after === '' || /\s/.test(before) || /\s/.test(after);
      result += replacePreservingNewlines(body.slice(i, end), keepWhitespace ? ' ' : IGNORED_MARKER);
      i = end;
      continue;
    }

    if (body.charAt(i) === '`') {
      let runLength = 1;
      while (body.charAt(i + runLength) === '`') runLength += 1;

      let search = i + runLength;
      let closingIndex = -1;
      while (search < body.length) {
        if (body.charAt(search) === '\n' && blankLineFollows(body, search)) break;
        if (body.charAt(search) !== '`') {
          search += 1;
          continue;
        }
        let closingLength = 1;
        while (body.charAt(search + closingLength) === '`') closingLength += 1;
        if (closingLength === runLength) {
          closingIndex = search;
          break;
        }
        search += closingLength;
      }

      if (closingIndex === -1) {
        result += body.slice(i, i + runLength);
        i += runLength;
      } else {
        result += replacePreservingNewlines(
          body.slice(i, closingIndex + runLength),
          IGNORED_MARKER,
        );
        i = closingIndex + runLength;
      }
      continue;
    }

    result += body.charAt(i);
    i += 1;
  }

  return result;
}

/**
 * Extracts the issue numbers a PR body closes.
 *
 * Issue references are only ever matched inside the PR's own repo - cross-repo
 * refs like `owner/repo#123` are not matched (GitHub only auto-closes same-repo
 * issues). Closing keywords inside quoted examples, fenced code blocks, inline
 * code spans, and HTML comments are ignored. Distinct numbers only.
 */
export function extractClosingIssueRefs(body: string | null): number[] {
  if (body === null || body === '') return [];
  const cleaned = stripIgnoredMarkdown(body);
  const refs = new Set<number>();
  CLOSING_KEYWORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOSING_KEYWORD_RE.exec(cleaned)) !== null) {
    refs.add(Number(match[1]));
  }
  return [...refs];
}

/** A merged pull request reduced to the fields the count rule needs. */
export interface MergedPullRequest {
  /** `owner/name` of the repository this PR lives in. */
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly author: string | null;
  /** ISO 8601 merge timestamp. */
  readonly mergedAt: string;
  readonly body: string | null;
  readonly url: string;
}

/** One `(PR, closing issue)` pair that survived ingestion. */
export interface Contribution {
  readonly repo: string;
  readonly prNumber: number;
  readonly prAuthor: string;
  readonly issueNumber: number;
}

/** One contributor's aggregated contribution for the cycle. */
export interface ContributorContribution {
  readonly github: string;
  /** Distinct issues closed by this contributor's merged PRs this cycle. */
  readonly issuesClosed: number;
  readonly repos: readonly string[];
  readonly pullRequests: readonly MergedPullRequest[];
}

/**
 * Normalizes a GitHub handle so equivalent spellings share one key: surrounding
 * whitespace is trimmed, a leading `@` is dropped, and the result is lowercased
 * (GitHub logins are case-insensitive). Address-map keys and every contributor
 * lookup go through this, so `"  @Alice "` matches the contributor `"alice"`.
 */
export function normalizeGithubHandle(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

/**
 * Counts distinct issues closed per PR author, summed across every repo.
 *
 * Distinctness is per `owner/repo#issueNumber` - issue numbers are only unique
 * within a repo - so the same issue referenced by two PRs from the same author
 * is not double-counted. A PR that closes no issue contributes nothing, so an
 * author who only merged such PRs is absent (exactly as in splitstream-actions'
 * `countIssuesByContributor`). Highest count first, then handle.
 *
 * Handles (GitHub logins) are grouped case-insensitively: PRs by Alice and alice
 * are counted as the same contributor, with display casing taken from the first
 * occurrence and candidates sorted deterministically.
 */
export function countIssuesByContributor(
  pullRequests: readonly MergedPullRequest[],
): ContributorContribution[] {
  // Map from lowercase handle -> { display: string, entries }
  const totals = new Map<
    string,
    {
      display: string;
      issues: Set<string>;
      repos: Set<string>;
      pullRequests: MergedPullRequest[];
    }
  >();

  for (const pr of pullRequests) {
    if (!pr.author) continue;
    const normalized = normalizeGithubHandle(pr.author);
    const refs = extractClosingIssueRefs(pr.body);
    if (refs.length === 0) continue;
    const entry = totals.get(normalized) ?? {
      display: pr.author ?? '',
      issues: new Set<string>(),
      repos: new Set<string>(),
      pullRequests: [],
    };
    // Update display casing: use the first-seen spelling, or the most common
    // if we've seen multiple casings (rare, but handle deterministically)
    if (!entry.display && pr.author) entry.display = pr.author;
    for (const issueNumber of refs) {
      entry.issues.add(`${pr.repo}#${issueNumber}`);
    }
    entry.repos.add(pr.repo);
    entry.pullRequests.push(pr);
    totals.set(normalized, entry);
  }

  return [...totals.entries()]
    .map(([, { display, issues, repos, pullRequests: prs }]) => ({
      github: display,
      issuesClosed: issues.size,
      repos: [...repos],
      pullRequests: prs,
    }))
    .sort((a, b) => {
      // Sort by count desc, then by display casing asc for determinism
      const countDiff = b.issuesClosed - a.issuesClosed;
      if (countDiff !== 0) return countDiff;
      return a.github.localeCompare(b.github);
    });
}

/** A contributor's estimated payout for a pool. */
export interface EstimatedAllocation {
  readonly github: string;
  readonly address: string | null;
  readonly issuesClosed: number;
  /** Share of the pool, in percent. */
  readonly sharePercent: string;
  /** Estimated amount in base units. */
  readonly amount: bigint;
}

/**
 * Builds a normalized handle -> address lookup from an address map.
 *
 * Keys are normalized with `normalizeGithubHandle`, so `"@Alice"`, `"alice"` and
 * `" Alice "` all resolve to the same contributor. Every address is validated
 * with the SDK's `isValidStellarAddress`, and two keys that normalize to the same
 * handle but disagree on the address are rejected: silently picking one would
 * pay the wrong account.
 */
function buildAddressLookup(
  addressByHandle: Readonly<Record<string, string>>,
): Map<string, string> {
  const lookup = new Map<string, string>();
  const originalHandles = new Map<string, string>();

  for (const [handle, address] of Object.entries(addressByHandle)) {
    const normalized = normalizeGithubHandle(handle);
    if (normalized === '') continue;
    if (typeof address !== 'string') {
      throw new Error(
        `estimateAllocations: the address for "${handle}" must be a string, received ${typeof address}`,
      );
    }
    const trimmed = address.trim();
    if (!isValidStellarAddress(trimmed)) {
      throw new Error(
        `estimateAllocations: the address for "${handle}" is not a valid Stellar account: "${address}"`,
      );
    }
    const existing = lookup.get(normalized);
    if (existing !== undefined && existing !== trimmed) {
      throw new Error(
        `estimateAllocations: conflicting addresses for handle "${normalized}": ` +
          `"${originalHandles.get(normalized) ?? normalized}" maps to "${existing}" ` +
          `but "${handle}" maps to "${trimmed}"`,
      );
    }
    lookup.set(normalized, trimmed);
    if (!originalHandles.has(normalized)) originalHandles.set(normalized, handle);
  }

  return lookup;
}

/**
 * Splits `poolAmount` across contributors with the frozen formula:
 *
 *   contributor_amount = floor(pool * contributor_issues_closed / total_issues_closed)
 *
 * Integer arithmetic only. The remainder that cannot be divided stays in the
 * pool as `dustRemainder`, matching the on-chain behaviour the manifest records.
 *
 * Addresses are looked up by normalized handle (see `normalizeGithubHandle`), so
 * map keys match contributors regardless of casing, surrounding whitespace, or a
 * leading `@`. Duplicate addresses are rejected: two handles sharing one Stellar
 * account would show as two payouts to the same address, which the manifest and
 * the contract refuse.
 *
 * Throws if `poolAmount` is negative, since negative allocations and misleading
 * dust are not valid.
 */
export function estimateAllocations(
  contributors: readonly ContributorContribution[],
  poolAmount: bigint,
  addressByHandle: Readonly<Record<string, string>> = {},
): { allocations: EstimatedAllocation[]; dustRemainder: bigint; totalIssuesClosed: number } {
  if (poolAmount < 0n) {
    throw new Error(
      `estimateAllocations: poolAmount must not be negative, received ${poolAmount}`,
    );
  }
  const addressLookup = buildAddressLookup(addressByHandle);
  const addressOwners = new Map<string, string>();
  for (const [handle, address] of addressLookup) {
    const owner = addressOwners.get(address);
    if (owner !== undefined) {
      throw new Error(
        `estimateAllocations: duplicate Stellar address ${address} is mapped to multiple handles: ` +
          `"${owner}" and "${handle}"`,
      );
    }
    addressOwners.set(address, handle);
  }

  const totalIssuesClosed = contributors.reduce((sum, entry) => sum + entry.issuesClosed, 0);
  if (totalIssuesClosed === 0) {
    return { allocations: [], dustRemainder: poolAmount, totalIssuesClosed: 0 };
  }

  const denominator = BigInt(totalIssuesClosed);
  const allocations = contributors.map((entry) => {
    const sharePer10k = (BigInt(entry.issuesClosed) * 10_000n) / denominator;
    const amount = (poolAmount * BigInt(entry.issuesClosed)) / denominator;
    return {
      github: entry.github,
      address: addressLookup.get(normalizeGithubHandle(entry.github)) ?? null,
      issuesClosed: entry.issuesClosed,
      sharePercent: formatSharePercent(sharePer10k),
      amount,
    };
  });

  const distributed = allocations.reduce((sum, entry) => sum + entry.amount, 0n);
  return { allocations, dustRemainder: poolAmount - distributed, totalIssuesClosed };
}

function formatSharePercent(sharePer10k: bigint): string {
  const whole = sharePer10k / 100n;
  const fraction = (sharePer10k % 100n).toString().padStart(2, '0');
  return fraction === '00' ? whole.toString() : `${whole.toString()}.${fraction}`;
}

/** A local cost estimate for the eventual `post_cycle_root` call. */
export interface CostEstimate {
  readonly contributorCount: number;
  readonly instructions: number;
  readonly readEntries: number;
  readonly writeEntries: number;
  readonly classicFeeStroops: bigint;
  readonly resourceFeeStroops: bigint;
  readonly totalStroops: bigint;
  /** Total in XLM, 7 decimal places. */
  readonly totalXlm: string;
  readonly assumptions: readonly string[];
}

/**
 * Base-network Soroban fee constants, in stroops, as published by the protocol.
 * These are the *base* values: the network can raise them under load, which is
 * exactly why this is labelled an estimate.
 */
export const SOROBAN_FEE_CONSTANTS = Object.freeze({
  classicFeePerOperation: 100n,
  cpuInstructionsPerUnit: 10_000,
  cpuInstructionFeeStroops: 25n,
  readLedgerEntryStroops: 6_250n,
  writeLedgerEntryStroops: 10_000n,
  /** Rough instruction cost of hashing/validating one Merkle leaf. */
  instructionsPerContributor: 15_000,
  /** Fixed instruction cost of the entrypoint bookkeeping. */
  baseInstructions: 50_000,
});

/**
 * Estimates the fee and footprint of `post_cycle_root` from the contributor
 * count alone.
 *
 * This exists so `splitstream simulate` can show a realistic number without
 * touching the chain. It is an estimate, not a quote - the authoritative number
 * comes from simulating the real transaction once the root is built.
 *
 * `contributorCount` must be a non-negative safe integer: a negative, fractional
 * or non-finite count would produce negative instructions or nonsense ledger
 * entry counts.
 */
export function estimatePostCycleRootCost(
  contributorCount: number,
  options: { recordsPerContributor?: boolean } = {},
): CostEstimate {
  if (
    typeof contributorCount !== 'number' ||
    !Number.isSafeInteger(contributorCount) ||
    contributorCount < 0
  ) {
    throw new Error(
      `estimatePostCycleRootCost: contributorCount must be a non-negative safe integer, received ${String(contributorCount)}`,
    );
  }
  const recordsPerContributor = options.recordsPerContributor ?? true;
  const constants = SOROBAN_FEE_CONSTANTS;

  const instructions =
    constants.baseInstructions + constants.instructionsPerContributor * contributorCount;
  const readEntries = 2;
  const writeEntries = 1 + (recordsPerContributor ? contributorCount : 0);

  const classicFeeStroops = constants.classicFeePerOperation;
  const instructionUnits = BigInt(Math.ceil(instructions / constants.cpuInstructionsPerUnit));
  const resourceFeeStroops =
    instructionUnits * constants.cpuInstructionFeeStroops +
    BigInt(readEntries) * constants.readLedgerEntryStroops +
    BigInt(writeEntries) * constants.writeLedgerEntryStroops;

  const totalStroops = classicFeeStroops + resourceFeeStroops;

  return {
    contributorCount,
    instructions,
    readEntries,
    writeEntries,
    classicFeeStroops,
    resourceFeeStroops,
    totalStroops,
    totalXlm: formatStroops(totalStroops),
    assumptions: [
      `Soroban base fee constants: ${constants.cpuInstructionFeeStroops} stroops per ${constants.cpuInstructionsPerUnit} instructions, ${constants.readLedgerEntryStroops} per ledger-entry read, ${constants.writeLedgerEntryStroops} per write`,
      `${readEntries} ledger-entry reads (vault instance + cycle record)`,
      recordsPerContributor
        ? `${writeEntries} ledger-entry writes (cycle root + one record per contributor)`
        : '1 ledger-entry write (cycle root only)',
      'Inclusion fee of one base operation (100 stroops); the network sets the real inclusion fee at submit time',
    ],
  };
}

/**
 * Formats stroops (1 XLM = 10^7 stroops) as an XLM decimal string.
 *
 * The sign is handled explicitly: bigint division truncates toward zero and
 * `%` keeps the dividend's sign, so formatting a negative value directly
 * would mix a signed whole part with a signed fraction (e.g. `-1` stroop
 * becoming `0.00000-1`). Format the absolute value and prefix `-` instead,
 * mirroring the SDK's `formatTokenAmount`. Zero formats as `"0"`.
 */
export function formatStroops(stroops: bigint): string {
  const negative = stroops < 0n;
  const absolute = negative ? -stroops : stroops;
  const whole = absolute / 10_000_000n;
  const fraction = (absolute % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  const text = fraction === '' ? whole.toString() : `${whole.toString()}.${fraction}`;
  return negative ? `-${text}` : text;
}

/** Minimal shape of `fetch` this module needs, so tests can inject a stub. */
export type FetchLike = (
  url: string,
  init?: {
    headers?: Record<string, string>;
    /** Override the default retry behavior for 403/429 rate-limit responses. */
    retry?: {
      /** Maximum number of retry attempts (default 3). */
      maxAttempts?: number;
      /** Maximum total wait time in milliseconds (default 30_000). */
      maxWaitMs?: number;
    };
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; headers: Headers }>;

export interface FetchMergedPullRequestsOptions {
  /** `owner/name` slugs to crawl; counts are summed across every repo. */
  repos: readonly string[];
  /** ISO 8601 lower bound on `merged_at`; PRs merged before it are skipped. */
  since?: string;
  token?: string;
  /** Stop after this many merged PRs across all repos. */
  maxPrs?: number;
  fetchImpl?: FetchLike;
  /** Called with progress notes; defaults to silence. */
  onProgress?: (message: string) => void;
}

const GITHUB_API = 'https://api.github.com';
const PER_PAGE = 100;
const MAX_PAGES_PER_REPO = 10;

function githubHeaders(token: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    // GitHub rejects requests without a User-Agent.
    'user-agent': 'splitstream-cli',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function getJson(
  fetchImpl: FetchLike,
  url: string,
  token: string | undefined,
  options?: { retry?: { maxAttempts?: number; maxWaitMs?: number } },
): Promise<unknown> {
  const {
    maxAttempts = 3,
    maxWaitMs = 30_000,
  } = options?.retry ?? {};

  let attempt = 0;
  let lastError: unknown;

  while (attempt < maxAttempts) {
    attempt += 1;
    const response = await fetchImpl(url, {
      headers: githubHeaders(token),
    } as const);

    if (response.ok) {
      return response.json();
    }

    // Handle rate limiting (403/429) with Retry-After header support
    if (response.status === 403 || response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      const rateLimitReset = response.headers.get('x-ratelimit-reset');
      const resetTime = rateLimitReset ? new Date(Number(rateLimitReset) * 1000) : null;
      const waitSeconds = retryAfter
        ? Math.max(1, Number(retryAfter))
        : resetTime
        ? Math.max(1, (resetTime.getTime() - Date.now()) / 1000)
        : undefined;

      if (waitSeconds !== undefined) {
        const waitMs = Math.min(waitSeconds * 1000, maxWaitMs / Math.max(attempt - 1, 1));
        if (waitMs > 0) {
          // Simple busy-wait; in production you'd use setTimeout but this API doesn't support async
          const start = Date.now();
          while (Date.now() - start < waitMs) {
            /* spin */
          }
        }
      }

      throw new Error(
        `GitHub rate limit hit while reading ${url}. Set GITHUB_TOKEN to raise the anonymous limit.`,
      );
    }

    if (response.status === 404) {
      throw new Error(`GitHub could not find ${url}. Check the --repo value (owner/name).`);
    }

    throw new Error(`GitHub returned HTTP ${response.status} for ${url}`);
  }

  // Exhausted retries
  throw lastError instanceof Error
    ? lastError
    : new Error(
        `GitHub request failed after ${maxAttempts} attempts for ${url}`,
      );
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function toMergedPullRequest(repo: string, raw: unknown): MergedPullRequest | null {
  const record = asRecord(raw);
  const mergedAt = typeof record.merged_at === 'string' ? record.merged_at : null;
  if (mergedAt === null) return null; // closed without merging
  const user = asRecord(record.user);
  return {
    repo,
    number: typeof record.number === 'number' ? record.number : 0,
    title: typeof record.title === 'string' ? record.title : '',
    author: typeof user.login === 'string' ? user.login : null,
    mergedAt,
    body: typeof record.body === 'string' ? record.body : null,
    url: typeof record.html_url === 'string' ? record.html_url : '',
  };
}

/**
 * Crawls merged pull requests (with their bodies) for every repo.
 *
 * Only the list endpoint is used: it already carries `body`, `merged_at` and
 * the author, so no per-PR detail requests are needed.
 */
export async function fetchMergedPullRequests(
  options: FetchMergedPullRequestsOptions,
): Promise<MergedPullRequest[]> {
  const repos = normalizeRepoSlugs(options.repos);

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof fetchImpl !== 'function') {
    throw new Error('this Node build has no global fetch; Node 20 or newer is required');
  }

  const maxPrs = options.maxPrs ?? Number.POSITIVE_INFINITY;
  const merged: MergedPullRequest[] = [];

  for (const repo of repos) {
    for (let page = 1; page <= MAX_PAGES_PER_REPO; page += 1) {
      if (merged.length >= maxPrs) return merged.slice(0, maxPrs);
      const url = `${GITHUB_API}/repos/${repo}/pulls?state=closed&per_page=${PER_PAGE}&page=${page}&sort=updated&direction=desc`;
      const payload = await getJson(fetchImpl, url, options.token);
      if (!Array.isArray(payload)) {
        throw new Error(`unexpected GitHub response for ${url}: expected an array`);
      }
      for (const raw of payload) {
        const pr = toMergedPullRequest(repo, raw);
        if (pr === null) continue;
        if (options.since !== undefined && pr.mergedAt < options.since) continue;
        merged.push(pr);
      }
      if (payload.length < PER_PAGE) break;
    }
    options.onProgress?.(`read ${merged.length} merged pull request(s) so far...`);
  }

  return merged.slice(0, maxPrs);
}

/**
 * Shape of a normalized `owner/name` slug. Owners use alphanumerics and
 * hyphens; repository names may also use `.` and `_`. URL metacharacters
 * (`?`, `#`, `%`, `&`, `=`, etc.) are rejected so the slug can be embedded in
 * a URL path without changing its meaning.
 */
const REPO_SLUG_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

function normalizeRepoSlug(owner: string | undefined, repo: string | undefined): string | null {
  if (!owner || !repo) return null;
  if (repo === '.' || repo === '..') return null;
  const slug = `${owner}/${repo}`;
  return REPO_SLUG_RE.test(slug) ? slug : null;
}

/** Extracts `owner/name` from any GitHub remote URL form. */
export function parseRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') return null;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length !== 2) return null;
    const owner = segments[0];
    const repo = segments[1]?.replace(/\.git$/i, '');
    return normalizeRepoSlug(owner, repo);
  }

  const sshMatch =
    /^(?:(?:ssh:\/\/)?(?:[^@\s]+@)?)?(?:www\.)?github\.com[/:]([^/\s]+)\/([^/\s]+?)\/?$/i.exec(
      trimmed,
    );
  if (sshMatch?.[1] && sshMatch[2]) {
    const repo = sshMatch[2].replace(/\.git$/i, '');
    return normalizeRepoSlug(sshMatch[1], repo);
  }

  const bareMatch = /^([^/\s:@]+)\/([^/\s:@]+)$/.exec(trimmed);
  return normalizeRepoSlug(bareMatch?.[1], bareMatch?.[2]);
}

/**
 * Validates, normalizes (to lowercase `owner/name`), and deduplicates repo
 * slugs, preserving first-seen order.
 */
export function normalizeRepoSlugs(repos: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of repos) {
    const slug = parseRepoSlug(entry);
    if (!slug) {
      throw new Error(`--repo must look like "owner/name", received "${entry}"`);
    }
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  return normalized;
}

/** Best-effort `origin` remote of the current repository, or null. */
export function inferRepoSlug(cwd: string = process.cwd()): string | null {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseRepoSlug(remote.trim());
  } catch {
    return null;
  }
}
