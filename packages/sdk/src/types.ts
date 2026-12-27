import { StrKey } from '@stellar/stellar-sdk';

import { SplitStreamError } from './errors.js';

/** Largest value a Soroban `u64` can hold. */
export const U64_MAX = 0xffff_ffff_ffff_ffffn;

/**
 * A cycle id. Cycle ids are `u64` on-chain. A JS `number` is accepted for
 * convenience but must be a safe integer, so ids above
 * `Number.MAX_SAFE_INTEGER` must be passed as a `bigint`.
 */
export type CycleId = number | bigint;

/**
 * Validates a cycle id (or any `u64`) and returns it as a `bigint`.
 *
 * Rejecting unsafe numbers is the point: `Number` silently rounds above
 * `2^53 - 1`, which would encode a different cycle than the caller asked for.
 *
 * @param value - cycle id as a number or bigint
 * @param what - field name used in error messages
 */
export function normalizeCycleId(value: unknown, what = 'cycleId'): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n || value > U64_MAX) {
      throw new SplitStreamError(`expected ${what} to be an unsigned 64-bit integer, received ${value.toString()}`);
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new SplitStreamError(
        `expected ${what} to be a safe integer or a bigint; ${String(value)} is outside the safe integer range. ` +
          'Pass the value as a bigint when it exceeds Number.MAX_SAFE_INTEGER.',
      );
    }
    if (value < 0) {
      throw new SplitStreamError(`expected ${what} to be an unsigned 64-bit integer, received ${value}`);
    }
    return BigInt(value);
  }
  throw new SplitStreamError(`expected ${what} to be a number or bigint, received ${typeof value}`);
}

/**
 * Shared data shapes.
 *
 * The `Manifest` shape is the contract between `splitstream-actions` (which
 * writes it) and this SDK/CLI (which consumes it). Token amounts cross the JSON
 * boundary as decimal strings and are converted to `bigint` at parse time -
 * JSON numbers are never used for token amounts anywhere in this codebase.
 */

/**
 * One payout row, exactly as `splitstream-actions` writes it.
 *
 * The field names mirror the writer verbatim: `stellar` (not `address`) and
 * `issuesClosed` (not `points`). The payout rule counts distinct issues closed
 * by a contributor's merged PRs; there are no points.
 */
export interface RawManifestEntry {
  github: string;
  stellar: string;
  issuesClosed: number | string;
  amount: string;
}

/**
 * The on-disk manifest, as `splitstream-actions` writes it.
 *
 * The authoritative field names are `entries`, `totalIssuesClosed`,
 * `dustRemainder` and `merkleRoot`. There is deliberately no `version` field
 * and no `tokenDecimals`: token decimals are a property of the SEP-41 token
 * contract, read at runtime with `SplitStreamClient.getTokenDecimals`, not
 * something a manifest should invent. `root` is accepted only as a
 * read-compatibility alias for `merkleRoot`; the canonical field written by
 * `splitstream-actions` is `merkleRoot`.
 */
export interface RawManifest {
  cycleId?: number | string;
  generatedAt?: string;
  poolAmount?: string | number;
  totalIssuesClosed?: number | string;
  entries?: readonly RawManifestEntry[];
  dustRemainder?: string | number;
  merkleRoot?: string;
  /** Read-compatibility alias for `merkleRoot` only. */
  root?: string;
}

/** A single payout entry with amounts already parsed to bigint. */
export interface ManifestEntry {
  /** GitHub handle, without the leading `@`. */
  readonly github: string;
  /** Contributor's Stellar account (`G...`). */
  readonly stellar: string;
  /** Distinct issues closed by this contributor's merged PRs this cycle. */
  readonly issuesClosed: number;
  /** Payout amount in the token's base units. */
  readonly amount: bigint;
}

/** A parsed, validated cycle manifest. */
export interface Manifest {
  readonly cycleId: CycleId;
  readonly generatedAt: string;
  /** Total amount funded into the cycle pool, in base units. */
  readonly poolAmount: bigint;
  /** Payout denominator: the sum of `entries[].issuesClosed`. */
  readonly totalIssuesClosed: number;
  readonly entries: readonly ManifestEntry[];
  /** Pool remainder that did not divide evenly; left in the vault. */
  readonly dustRemainder: bigint;
  /** Merkle root, lowercase hex (no `0x`), exactly as actions wrote it. */
  readonly merkleRoot: string;
}

/** Challenge window before a posted cycle root becomes claimable, in seconds. */
export const CLAIM_CHALLENGE_WINDOW_SECS = 86_400n;

/**
 * The vault's `CycleInfo` record, decoded from `get_cycle_info`.
 *
 * Mirrors `splitstream-core`'s `CycleInfo` exactly: a posted root is not
 * claimable until `CLAIM_CHALLENGE_WINDOW_SECS` have elapsed since `postedAt`,
 * and the first successful claim sets `claimsStarted`, which finalizes it.
 */
export interface CycleInfo {
  /** Cycle id the record was read for, in the representation it was requested. */
  readonly cycleId: CycleId;
  /** Merkle root for the cycle, lowercase hex. */
  readonly root: string;
  /** Total amount the manifest allocates for this cycle, in base units. */
  readonly totalAmount: bigint;
  /** Unix timestamp (seconds) the root was posted. */
  readonly postedAt: bigint;
  /** True after the first successful `credit_claim`; locks out replacement. */
  readonly claimsStarted: boolean;
  /** True once the root has been challenged and replaced (one replacement max). */
  readonly replaced: boolean;
  /** Unix timestamp (seconds) at which claims open: `postedAt + 86_400`. */
  readonly claimsOpenAt: bigint;
}

/**
 * Default margin, in seconds, for callers that fall back to the local clock.
 *
 * The window is treated as open only after this margin has elapsed past
 * `claimsOpenAt`, so a fast local clock cannot submit before the contract's
 * challenge window closes. Prefer the latest ledger close time from Soroban
 * RPC (`SplitStreamClient.getLedgerCloseTimeSeconds`) when it is available.
 */
export const CLAIM_CLOCK_SKEW_TOLERANCE_SECS = 30n;

/**
 * True once the challenge window has elapsed (or a claim has already started).
 *
 * @param nowSeconds - current Unix time; defaults to the local clock. Prefer
 *   the latest ledger close time from Soroban RPC when available.
 * @param skewToleranceSeconds - extra margin that must elapse past
 *   `claimsOpenAt` before the window counts as open. Defaults to `0n`; local
 *   clock fallbacks should pass {@link CLAIM_CLOCK_SKEW_TOLERANCE_SECS}. The
 *   contract remains the authority and returns `ClaimsNotYetOpen` before the
 *   window closes.
 */
export function isClaimWindowOpen(
  info: CycleInfo,
  nowSeconds: bigint = BigInt(Math.floor(Date.now() / 1000)),
  skewToleranceSeconds: bigint = 0n,
): boolean {
  if (skewToleranceSeconds < 0n) {
    throw new SplitStreamError(
      `skewToleranceSeconds must be non-negative, received ${skewToleranceSeconds.toString()}`,
    );
  }
  return info.claimsStarted || nowSeconds - skewToleranceSeconds >= info.claimsOpenAt;
}

/**
 * Decodes the `Option<CycleInfo>` returned by `get_cycle_info`.
 *
 * Accepts the map/struct form Soroban decodes contract types into (snake_case
 * or camelCase keys), and returns `null` for a cycle that has not been posted.
 */
export function parseCycleInfo(value: unknown, cycleId: CycleId): CycleInfo | null {
  normalizeCycleId(cycleId);
  if (value === null || value === undefined) return null;

  if (value instanceof Map) {
    return parseCycleInfo(Object.fromEntries(value), cycleId);
  }

  const record = asRecord(value, 'get_cycle_info result');
  const root = pick(record, ['root']);
  const total = pick(record, ['totalAmount', 'total_amount', 'total']);
  const postedAt = pick(record, ['postedAt', 'posted_at']);

  if (root === undefined) {
    throw new ManifestParseError('get_cycle_info result is missing required field "root"');
  }
  if (total === undefined) {
    throw new ManifestParseError('get_cycle_info result is missing required field "total_amount"');
  }
  if (postedAt === undefined) {
    throw new ManifestParseError('get_cycle_info result is missing required field "posted_at"');
  }

  const rootHex =
    root instanceof Uint8Array
      ? Array.from(root, (byte) => byte.toString(16).padStart(2, '0')).join('')
      : typeof root === 'string'
        ? root.toLowerCase().replace(/^0x/, '')
        : '';
  if (!/^[0-9a-f]{64}$/.test(rootHex)) {
    throw new ManifestParseError('get_cycle_info returned a root that is not 32 bytes of hex');
  }

  const totalAmount = asBigIntAmount(total, 'cycle.totalAmount');
  if (totalAmount < 0n) {
    throw new ManifestParseError('get_cycle_info returned a negative totalAmount');
  }

  const postedAtValue = asBigIntAmount(postedAt, 'cycle.postedAt');
  if (postedAtValue < 0n) {
    throw new ManifestParseError('get_cycle_info returned a negative postedAt');
  }

  const claimsStarted = asOptionalBoolean(
    pickPresent(record, ['claimsStarted', 'claims_started']),
    'cycle.claimsStarted',
  );
  const replaced = asOptionalBoolean(pickPresent(record, ['replaced']), 'cycle.replaced');

  return {
    cycleId,
    root: rootHex,
    totalAmount,
    postedAt: postedAtValue,
    claimsStarted,
    replaced,
    claimsOpenAt: postedAtValue + CLAIM_CHALLENGE_WINDOW_SECS,
  };
}

/** Vesting schedule as returned by the vault's `get_vesting`. */
export interface VestingInfo {
  readonly total: bigint;
  readonly claimed: bigint;
  readonly startLedger: number;
  readonly durationLedgers: number;
}

/** Raised when a manifest cannot be parsed. Never swallows the offending field. */
export class ManifestParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestParseError';
  }
}

/** True when `value` is a valid `G...` Stellar account address. */
export function isValidStellarAddress(value: string): boolean {
  return typeof value === 'string' && StrKey.isValidEd25519PublicKey(value);
}

/** True when `value` is a valid `C...` Soroban contract id. */
export function isValidContractId(value: string): boolean {
  return typeof value === 'string' && StrKey.isValidContract(value);
}

/** True when `value` is an absolute `http://` or `https://` URL. */
export function isValidRpcUrl(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ManifestParseError(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function pick(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function pickPresent(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return record[key];
    }
  }
  return undefined;
}

function asOptionalBoolean(value: unknown, what: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new ManifestParseError(`${what} must be a boolean`);
  }
  return value;
}

function asInteger(value: unknown, what: string): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new ManifestParseError(`${what} must be an integer, received ${String(value)}`);
    }
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isSafeInteger(parsed)) {
      throw new ManifestParseError(`${what} is out of range: ${value}`);
    }
    return parsed;
  }
  throw new ManifestParseError(`${what} must be an integer, received ${JSON.stringify(value)}`);
}

/**
 * Parses a cycle id without losing precision. Safe values come back as a
 * `number` (the historical shape); larger `u64`s come back as a `bigint`.
 */
function asCycleId(value: unknown, what: string): CycleId {
  if (typeof value === 'bigint') {
    if (value < 0n || value > U64_MAX) {
      throw new ManifestParseError(`${what} must be a u64, received ${value.toString()}`);
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new ManifestParseError(
        `${what} must be encoded as a string or bigint; the number ${String(value)} exceeds the safe integer range`,
      );
    }
    if (value < 0) {
      throw new ManifestParseError(`${what} must not be negative`);
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ManifestParseError(
        `${what} must be a non-negative integer, received ${JSON.stringify(value)}`,
      );
    }
    const parsed = BigInt(trimmed);
    if (parsed > U64_MAX) {
      throw new ManifestParseError(`${what} must be a u64, received ${value}`);
    }
    return parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : parsed;
  }
  throw new ManifestParseError(`${what} must be an integer, received ${JSON.stringify(value)}`);
}

function asBigIntAmount(value: unknown, what: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new ManifestParseError(
        `${what} must be an integer string of base units, received ${JSON.stringify(value)}`,
      );
    }
    return BigInt(trimmed);
  }
  if (typeof value === 'number') {
    // Only safe integers are accepted: anything larger has already lost
    // precision by the time JSON.parse hands it to us.
    if (!Number.isSafeInteger(value)) {
      throw new ManifestParseError(
        `${what} must be encoded as a string; the number ${String(value)} exceeds the safe integer range`,
      );
    }
    return BigInt(value);
  }
  throw new ManifestParseError(`${what} is missing or is not an integer amount`);
}

function asNonEmptyString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ManifestParseError(`${what} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Validates and normalizes a raw manifest.
 *
 * @param raw - parsed JSON (or an already-parsed object) from splitstream-actions
 * @throws {ManifestParseError} when a required field is missing or malformed
 */
export function parseManifest(raw: unknown): Manifest {
  const record = asRecord(raw, 'manifest');

  const cycleValue = pick(record, ['cycleId', 'cycle']);
  const poolValue = pick(record, ['poolAmount', 'pool_amount', 'pool']);
  const totalIssuesValue = pick(record, ['totalIssuesClosed', 'total_issues_closed']);
  const rootValue = pick(record, ['merkleRoot', 'merkle_root', 'root']);
  const entriesValue = pick(record, ['entries']);
  const dustValue = pick(record, ['dustRemainder', 'dust_remainder']);
  const generatedAtValue = pick(record, ['generatedAt', 'generated_at']);

  if (entriesValue === undefined) {
    throw new ManifestParseError(
      'manifest.entries is required: splitstream-actions writes the payout rows under "entries"',
    );
  }
  if (!Array.isArray(entriesValue)) {
    throw new ManifestParseError('manifest.entries must be an array');
  }

  const entries: ManifestEntry[] = entriesValue.map((entry, index) => {
    const row = asRecord(entry, `manifest.entries[${index}]`);
    const github = asNonEmptyString(pick(row, ['github', 'handle']), `entries[${index}].github`);
    const stellar = asNonEmptyString(pick(row, ['stellar', 'stellarAddress']), `entries[${index}].stellar`);
    if (!isValidStellarAddress(stellar)) {
      throw new ManifestParseError(
        `entries[${index}].stellar is not a valid Stellar account: ${stellar}`,
      );
    }
    const issuesClosed = asInteger(pick(row, ['issuesClosed']), `entries[${index}].issuesClosed`);
    if (issuesClosed < 0) {
      throw new ManifestParseError(`entries[${index}].issuesClosed must not be negative`);
    }
    const amount = asBigIntAmount(pick(row, ['amount', 'claimable']), `entries[${index}].amount`);
    if (amount < 0n) {
      throw new ManifestParseError(`entries[${index}].amount must not be negative`);
    }
    return { github, stellar, issuesClosed, amount };
  });

  const duplicates = findDuplicateAddresses(entries);
  if (duplicates.length > 0) {
    throw new ManifestParseError(
      `manifest contains duplicate contributor addresses: ${duplicates.join(', ')}`,
    );
  }

  const totalIssuesClosed =
    totalIssuesValue === undefined
      ? entries.reduce((sum, entry) => sum + entry.issuesClosed, 0)
      : asInteger(totalIssuesValue, 'manifest.totalIssuesClosed');
  if (totalIssuesClosed < 0) {
    throw new ManifestParseError('manifest.totalIssuesClosed must not be negative');
  }

  const dustRemainder =
    dustValue === undefined ? 0n : asBigIntAmount(dustValue, 'manifest.dustRemainder');

  return {
    cycleId: asCycleId(cycleValue, 'manifest.cycleId'),
    generatedAt: generatedAtValue === undefined ? '' : String(generatedAtValue),
    poolAmount: asBigIntAmount(poolValue, 'manifest.poolAmount'),
    totalIssuesClosed,
    entries,
    dustRemainder,
    merkleRoot: asNonEmptyString(rootValue, 'manifest.merkleRoot').toLowerCase().replace(/^0x/, ''),
  };
}

function findDuplicateAddresses(entries: readonly ManifestEntry[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.stellar)) duplicates.add(entry.stellar);
    seen.add(entry.stellar);
  }
  return [...duplicates];
}

function validateVesting(info: VestingInfo): VestingInfo {
  if (info.total < 0n) {
    throw new ManifestParseError('vesting.total must be non-negative');
  }
  if (info.claimed < 0n) {
    throw new ManifestParseError('vesting.claimed must be non-negative');
  }
  if (info.startLedger < 0) {
    throw new ManifestParseError('vesting.startLedger must be non-negative');
  }
  if (info.durationLedgers < 0) {
    throw new ManifestParseError('vesting.durationLedgers must be non-negative');
  }
  if (info.claimed > info.total) {
    throw new ManifestParseError('vesting.claimed cannot exceed vesting.total');
  }
  return info;
}

/**
 * Normalizes the value returned by the vault's `get_vesting`.
 *
 * Accepts `null`/`void` (no schedule), a struct-shaped object (the Soroban
 * wire form, with either snake_case or camelCase keys), or a 4-element
 * positional tuple.
 */
export function parseVesting(value: unknown): VestingInfo | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'string') {
    return null;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    if (value.length !== 4) {
      throw new ManifestParseError(
        `get_vesting returned a ${value.length}-element tuple; expected 4 elements`,
      );
    }
    return validateVesting({
      total: asBigIntAmount(value[0], 'vesting.total'),
      claimed: asBigIntAmount(value[1], 'vesting.claimed'),
      startLedger: asInteger(value[2], 'vesting.startLedger'),
      durationLedgers: asInteger(value[3], 'vesting.durationLedgers'),
    });
  }

  if (value instanceof Map) {
    return parseVesting(Object.fromEntries(value));
  }

  const record = asRecord(value, 'get_vesting result');
  const total = pick(record, ['total', 'totalAmount', 'total_amount']);
  const claimed = pick(record, ['claimed', 'claimedAmount', 'claimed_amount']);
  const startLedger = pick(record, ['startLedger', 'start_ledger', 'start']);
  const duration = pick(record, ['durationLedgers', 'duration_ledgers', 'duration']);
  if (
    total === undefined &&
    claimed === undefined &&
    startLedger === undefined &&
    duration === undefined
  ) {
    return null;
  }

  const parsedTotal = total === undefined ? undefined : asBigIntAmount(total, 'vesting.total');
  const parsedClaimed =
    claimed === undefined ? undefined : asBigIntAmount(claimed, 'vesting.claimed');
  const parsedStartLedger =
    startLedger === undefined ? undefined : asInteger(startLedger, 'vesting.startLedger');
  const parsedDuration =
    duration === undefined ? undefined : asInteger(duration, 'vesting.durationLedgers');

  if (
    parsedTotal === undefined ||
    parsedClaimed === undefined ||
    parsedStartLedger === undefined ||
    parsedDuration === undefined
  ) {
    const missing: string[] = [];
    if (parsedTotal === undefined) missing.push('total');
    if (parsedClaimed === undefined) missing.push('claimed');
    if (parsedStartLedger === undefined) missing.push('startLedger');
    if (parsedDuration === undefined) missing.push('durationLedgers');
    throw new ManifestParseError(
      `get_vesting returned a partial schedule missing ${missing.join(', ')}`,
    );
  }

  return validateVesting({
    total: parsedTotal,
    claimed: parsedClaimed,
    startLedger: parsedStartLedger,
    durationLedgers: parsedDuration,
  });
}

/** Finds a contributor entry by Stellar address, or by GitHub handle as a fallback. */
export function findManifestEntry(
  manifest: Manifest,
  identifier: string,
): ManifestEntry | undefined {
  const normalized = identifier.trim();
  if (normalized === '') return undefined;
  const byAddress = manifest.entries.find((entry) => entry.stellar === normalized);
  if (byAddress) return byAddress;
  const handle = normalized.replace(/^@/, '').toLowerCase();
  if (handle === '') return undefined;
  return manifest.entries.find((entry) => entry.github.toLowerCase() === handle);
}
