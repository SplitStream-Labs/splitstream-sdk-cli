import {
  Account,
  BASE_FEE,
  Contract,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
  type FeeBumpTransaction,
} from '@stellar/stellar-sdk';

import { contractError, SplitStreamError, toSplitStreamError } from './errors.js';
import { merkleLeaf, verifyMerkleProof } from './merkleProof.js';
import {
  isValidRpcUrl,
  ManifestParseError,
  normalizeCycleId,
  parseCycleInfo,
  parseVesting,
  type CycleId,
  type CycleInfo,
  type VestingInfo,
} from './types.js';
import {
  addressToScVal,
  findContractErrorCode,
  i128ToScVal,
  isVoidScVal,
  proofToScVal,
  scValToBigInt,
  scValToBool,
  scValToNativeValue,
  scValToString,
  u64ToScVal,
  xdr,
} from './xdr.js';

/** Vault contract entrypoint names. Kept together so they are easy to audit. */
export const VAULT_METHODS = {
  getBalance: 'get_balance',
  getCycleInfo: 'get_cycle_info',
  hasClaimed: 'has_claimed',
  getVesting: 'get_vesting',
  getTotalCredited: 'get_total_credited',
  getVestingReserved: 'get_vesting_reserved',
  getAvailableFunds: 'get_available_funds',
  creditClaim: 'credit_claim',
  withdraw: 'withdraw',
  claimVested: 'claim_vested',
} as const;

/** SEP-41 token entrypoint names used by the status and report commands. */
export const TOKEN_METHODS = {
  balance: 'balance',
  decimals: 'decimals',
  symbol: 'symbol',
} as const;

/** Options for {@link SplitStreamClient}. Network identity is never defaulted. */
export interface SplitStreamClientOptions {
  /** Soroban RPC endpoint, e.g. `https://soroban-testnet.stellar.org`. */
  rpcUrl: string;
  /** Network passphrase. Must match {@link rpcUrl}'s network. */
  networkPassphrase: string;
  /** Deployed splitstream-core vault contract id (`C...`). */
  vaultContractId: string;
  /** Payout token contract id (`C...`). */
  tokenContractId: string;
  /**
   * Test seam: inject an already-constructed `rpc.Server`. Production callers
   * should leave this unset so the client builds its own from `rpcUrl`.
   */
  server?: rpc.Server;
  /** Options passed to `rpc.Server` when the client constructs its own server. */
  serverOptions?: rpc.Server.Options;
  /** Poll interval while waiting for a submitted transaction. Default 2000ms. */
  pollIntervalMs?: number;
  /** Give up waiting for a submitted transaction after this long. Default 60s. */
  pollTimeoutMs?: number;
  /**
   * Stellar account (`G...`) used as the source for read-only simulations.
   * Defaults to the all-zero account. `build*` transactions are unaffected.
   */
  simulationSource?: string;
  /** Transaction validity window in seconds for built transactions. Default 30s. */
  transactionTimeoutSecs?: number;
  /**
   * Verify `networkPassphrase` against the RPC server's `getNetwork()` before
   * the first chain call. Default `true`. Set to `false` for tests or custom
   * endpoints that do not expose `getNetwork()`.
   */
  verifyNetwork?: boolean;
  /** Submission attempts, including the first. Default 3. */
  submitRetryAttempts?: number;
  /** Base delay for the bounded exponential backoff between retries. Default 500ms. */
  submitRetryBaseDelayMs?: number;
  /** Upper bound on any single retry delay. Default 8000ms. */
  submitRetryMaxDelayMs?: number;
  /**
   * Test seam: replaces the timer used between submission retries. Production
   * callers should leave this unset.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Test seam: jitter source in `[0, 1]`. Production callers should leave this
   * unset so `Math.random` is used.
   */
  random?: () => number;
}

/** Result of {@link SplitStreamClient.submitSigned}. */
export interface SubmittedTransaction {
  readonly hash: string;
  readonly status: 'SUCCESS' | 'FAILED';
}

/**
 * Options for {@link SplitStreamClient.buildClaimTx}.
 *
 * `expectedRoot` is optional and backward-compatible. When supplied, the SDK
 * verifies the leaf/proof pair against the root *before* building the
 * transaction, throwing a clear `SplitStreamError` on mismatch. This prevents
 * fee-burning submissions that would fail on-chain with `InvalidProof`.
 */
export interface BuildClaimTxOptions {
  /**
   * Expected Merkle root, lowercase hex (no `0x`). When set, the SDK verifies
   * the leaf computed from `contributor`/`amount` and the given `proof` against
   * this root before assembling the transaction. A mismatch throws
   * `SplitStreamError` with a descriptive message rather than letting a bad
   * proof reach the chain.
   */
  expectedRoot?: string;
}

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_POLL_TIMEOUT_MS = 60_000;
const DEFAULT_TRANSACTION_TIMEOUT_SECS = 30;
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_SUBMIT_RETRY_ATTEMPTS = 3;
const DEFAULT_SUBMIT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_SUBMIT_RETRY_MAX_DELAY_MS = 8_000;
/** Jittered delays stay within 50%-100% of the exponential step. */
const RETRY_JITTER_FLOOR = 0.5;

const RETRYABLE_TRANSPORT_CODES = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const NON_RETRYABLE_TRANSPORT_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_URL',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const RETRYABLE_TRANSPORT_NAMES = new Set(['FetchError', 'NetworkError', 'TimeoutError']);

const RETRYABLE_TRANSPORT_PATTERN =
  /fetch failed|network (?:error|failure|request failed|is down)|socket hang up|connection (?:reset|refused|closed|terminated|error|failed)|econnreset|econnrefused|etimedout|eai_again|enotfound|epipe|timeout|timed out|temporar(?:il)?y unavailable|service unavailable|bad gateway|gateway time-?out|too many requests/i;

const NON_RETRYABLE_TRANSPORT_PATTERN =
  /decode|deserializ|malform|invalid|validation|unauthori[sz]ed|forbidden|not found|certificate|signature/i;

/** Converts malformed on-chain records into the SDK's public error type. */
function decodeOnChain<T>(context: string, decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (!(error instanceof ManifestParseError)) throw error;
    throw new SplitStreamError(`Failed to decode on-chain ${context}`, {
      details: error.message,
      cause: error,
    });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function readStringProperty(value: object, key: 'code' | 'name'): string | undefined {
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === 'string' ? candidate : undefined;
}

/**
 * Whether a thrown error is a transient transport failure worth retrying.
 *
 * Only explicitly recognised network failures are retryable. Decode,
 * validation, authentication and other permanent errors propagate immediately.
 */
function isRetryableTransportError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);

    if (current instanceof SplitStreamError) return false;

    const code = readStringProperty(current, 'code')?.toUpperCase();
    if (code !== undefined) {
      if (NON_RETRYABLE_TRANSPORT_CODES.has(code)) return false;
      if (RETRYABLE_TRANSPORT_CODES.has(code)) return true;
    }

    const name = readStringProperty(current, 'name');
    if (name !== undefined && RETRYABLE_TRANSPORT_NAMES.has(name)) return true;

    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }

  const message = error instanceof Error ? error.message : String(error);
  if (NON_RETRYABLE_TRANSPORT_PATTERN.test(message)) return false;
  return RETRYABLE_TRANSPORT_PATTERN.test(message);
}

function requireNonEmpty(value: string | undefined, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SplitStreamError(
      `SplitStreamClient requires ${name}; there is no default so the caller must be explicit about the network`,
    );
  }
  return value.trim();
}

function requireContractId(value: string | undefined, name: string): string {
  const trimmed = requireNonEmpty(value, name);
  if (!StrKey.isValidContract(trimmed)) {
    throw new SplitStreamError(`${name} must be a valid Soroban contract id (C...), received "${trimmed}"`);
  }
  return trimmed;
}

function requireRpcUrl(value: string | undefined): string {
  const trimmed = requireNonEmpty(value, 'rpcUrl');
  if (!isValidRpcUrl(trimmed)) {
    throw new SplitStreamError(
      `rpcUrl must be an absolute http or https URL, received "${trimmed}"`,
    );
  }
  return trimmed;
}

function requireSimulationSource(value: string | undefined): string {
  if (value === undefined) {
    return StrKey.encodeEd25519PublicKey(new Uint8Array(32));
  }
  if (typeof value !== 'string' || !StrKey.isValidEd25519PublicKey(value)) {
    throw new SplitStreamError(
      `simulationSource must be a valid Stellar account (G...), received "${String(value)}"`,
    );
  }
  return value;
}

function requirePollMs(value: unknown, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMER_MS
  ) {
    throw new SplitStreamError(
      `${name} must be a finite positive number of milliseconds no greater than ${MAX_TIMER_MS}, received ${String(value)}`,
    );
  }
  return value;
}

function requireTransactionTimeoutSecs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TRANSACTION_TIMEOUT_SECS;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new SplitStreamError(
      `transactionTimeoutSecs must be a positive integer, received ${String(value)}`,
    );
  }
  return value;
}

function requirePositiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new SplitStreamError(`${name} must be a positive integer, received ${String(value)}`);
  }
  return value;
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) return RETRY_JITTER_FLOOR;
  return Math.min(1, Math.max(0, value));
}
/**
 * Typed client for the deployed splitstream-core vault.
 *
 * The client never signs. Read methods return decoded values; `build*` methods
 * return an assembled but *unsigned* `Transaction` for the caller to sign (with
 * a wallet, a hardware device, or a locally stored testnet key) and hand back
 * to {@link SplitStreamClient.submitSigned}.
 */
export class SplitStreamClient {
  readonly rpcUrl: string;
  readonly networkPassphrase: string;
  readonly vaultContractId: string;
  readonly tokenContractId: string;
  readonly transactionTimeoutSecs: number;

  readonly server: rpc.Server;

  private readonly vault: Contract;
  private readonly token: Contract;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly shouldVerifyNetwork: boolean;
  private networkVerified: Promise<void> | null = null;
  private readonly submitRetryAttempts: number;
  private readonly submitRetryBaseDelayMs: number;
  private readonly submitRetryMaxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  /** Account used as the source for read-only simulations. */
  private readonly simulationSource: string;

  constructor(options: SplitStreamClientOptions) {
    this.rpcUrl = requireRpcUrl(options.rpcUrl);
    this.networkPassphrase = requireNonEmpty(options.networkPassphrase, 'networkPassphrase');
    this.vaultContractId = requireContractId(options.vaultContractId, 'vaultContractId');
    this.tokenContractId = requireContractId(options.tokenContractId, 'tokenContractId');
    this.server =
      options.server ??
      (options.serverOptions === undefined
        ? new rpc.Server(this.rpcUrl)
        : new rpc.Server(this.rpcUrl, options.serverOptions));
    if (options.serverOptions?.timeout !== undefined) {
      this.server.httpClient.defaults.timeout = options.serverOptions.timeout;
    }
    this.vault = new Contract(this.vaultContractId);
    this.token = new Contract(this.tokenContractId);
    this.pollIntervalMs = requirePollMs(
      options.pollIntervalMs,
      'pollIntervalMs',
      DEFAULT_POLL_INTERVAL_MS,
    );
    this.pollTimeoutMs = requirePollMs(
      options.pollTimeoutMs,
      'pollTimeoutMs',
      DEFAULT_POLL_TIMEOUT_MS,
    );
    if (this.pollTimeoutMs < this.pollIntervalMs) {
      throw new SplitStreamError(
        `pollTimeoutMs (${this.pollTimeoutMs}) must be greater than or equal to pollIntervalMs (${this.pollIntervalMs})`,
      );
    }
    this.transactionTimeoutSecs = requireTransactionTimeoutSecs(options.transactionTimeoutSecs);
    this.shouldVerifyNetwork = options.verifyNetwork ?? true;
    this.submitRetryAttempts = requirePositiveInteger(
      options.submitRetryAttempts,
      DEFAULT_SUBMIT_RETRY_ATTEMPTS,
      'submitRetryAttempts',
    );
    this.submitRetryBaseDelayMs = requirePollMs(
      options.submitRetryBaseDelayMs,
      'submitRetryBaseDelayMs',
      DEFAULT_SUBMIT_RETRY_BASE_DELAY_MS,
    );
    this.submitRetryMaxDelayMs = requirePollMs(
      options.submitRetryMaxDelayMs,
      'submitRetryMaxDelayMs',
      DEFAULT_SUBMIT_RETRY_MAX_DELAY_MS,
    );
    if (this.submitRetryMaxDelayMs < this.submitRetryBaseDelayMs) {
      throw new SplitStreamError(
        `submitRetryMaxDelayMs (${this.submitRetryMaxDelayMs}) must be greater than or equal to submitRetryBaseDelayMs (${this.submitRetryBaseDelayMs})`,
      );
    }
    this.sleep = options.sleep ?? delay;
    this.random = options.random ?? Math.random;
    this.simulationSource = requireSimulationSource(options.simulationSource);
  }

  // ------------------------------------------------------------- preflight

  /**
   * Queries `getNetwork()` on the configured RPC endpoint and asserts that its
   * network passphrase matches `this.networkPassphrase`.
   *
   * @throws {SplitStreamError} if the RPC call fails or the passphrases differ
   */
  async verifyNetwork(): Promise<void> {
    let network: rpc.Api.GetNetworkResponse;
    try {
      network = await this.server.getNetwork();
    } catch (error) {
      throw toSplitStreamError(error, `verifying RPC network passphrase at ${this.rpcUrl}`);
    }

    const remotePassphrase =
      typeof network?.passphrase === 'string' ? network.passphrase.trim() : '';
    if (remotePassphrase === '') {
      throw new SplitStreamError(
        `RPC endpoint ${this.rpcUrl} did not report a network passphrase from getNetwork()`,
      );
    }

    if (remotePassphrase !== this.networkPassphrase) {
      throw new SplitStreamError(
        `network passphrase mismatch: configured "${this.networkPassphrase}", ` +
          `but RPC endpoint ${this.rpcUrl} reported "${remotePassphrase}". ` +
          'Check SPLITSTREAM_NETWORK_PASSPHRASE and SPLITSTREAM_RPC_URL ' +
          '(or skip this check with verifyNetwork: false / --skip-network-check).',
      );
    }
  }

  private ensureNetworkVerified(): Promise<void> {
    if (!this.shouldVerifyNetwork) return Promise.resolve();
    if (!this.networkVerified) {
      const check = this.verifyNetwork().catch((error: unknown) => {
        if (this.networkVerified === check) {
          this.networkVerified = null;
        }
        throw error;
      });
      this.networkVerified = check;
    }
    return this.networkVerified;
  }

  // ---------------------------------------------------------------- reads

  /**
   * Runs a read-only simulation of `method` against `contract` and returns the
   * raw return value.
   */
  private async simulateRead(
    contract: Contract,
    method: string,
    params: readonly xdr.ScVal[],
    what: string,
  ): Promise<xdr.ScVal> {
    await this.ensureNetworkVerified();

    const source = new Account(this.simulationSource, '0');
    const raw = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call(method, ...params))
      .setTimeout(this.transactionTimeoutSecs)
      .build();

    let simulation: rpc.Api.SimulateTransactionResponse;
    try {
      simulation = await this.server.simulateTransaction(raw);
    } catch (error) {
      throw toSplitStreamError(error, `reading ${what}`);
    }

    if (rpc.Api.isSimulationError(simulation)) {
      throw toSplitStreamError(simulation.error, `reading ${what}`);
    }

    const retval = (simulation as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
    if (!retval) {
      throw new SplitStreamError(`contract method ${method} returned no value while reading ${what}`);
    }
    return retval;
  }

  /**
   * Latest ledger close time from Soroban RPC, in Unix seconds.
   *
   * Claim-window checks should use this instead of the local clock when it is
   * available, because the contract compares against ledger time.
   */
  async getLedgerCloseTimeSeconds(): Promise<bigint> {
    let latest: rpc.Api.GetLatestLedgerResponse;
    try {
      latest = await this.server.getLatestLedger();
    } catch (error) {
      throw toSplitStreamError(error, `reading latest ledger close time from ${this.rpcUrl}`);
    }
    const raw = latest?.closeTime;
    const text = typeof raw === 'string' ? raw.trim() : '';
    const seconds = /^\d+$/.test(text)
      ? Number.parseInt(text, 10)
      : text === ''
        ? Number.NaN
        : Math.floor(Date.parse(text) / 1000);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new SplitStreamError(
        `latest ledger close time is missing or invalid: ${String(raw ?? '')}`,
      );
    }
    return BigInt(seconds);
  }

  /** Claimable balance for `contributor`, in the token's base units. */
  async getBalance(contributor: string): Promise<bigint> {
    this.assertAddress(contributor, 'contributor');
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getBalance,
      [addressToScVal(contributor, 'contributor')],
      `balance of ${contributor}`,
    );
    return scValToBigInt(retval, 'get_balance');
  }

  /**
   * Challenge-window state for `cycleId`, or `null` if no root is posted.
   *
   * `splitstream-core` exposes `get_cycle_info(u64) -> Option<CycleInfo>`; the
   * old `get_cycle_root` entrypoint does not exist on the deployed vault.
   *
   * `cycleId` is validated once and encoded as `u64`. Ids above
   * `Number.MAX_SAFE_INTEGER` must be passed as a `bigint`; an unsafe `number`
   * is rejected rather than silently rounded.
   */
  async getCycleInfo(cycleId: CycleId): Promise<CycleInfo | null> {
    const id = normalizeCycleId(cycleId);
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getCycleInfo,
      [u64ToScVal(id)],
      `cycle ${id} info`,
    );
    if (isVoidScVal(retval)) return null;
    return decodeOnChain(`get_cycle_info response for cycle ${cycleId}`, () =>
      parseCycleInfo(scValToNativeValue(retval), cycleId),
    );
  }

  /** Published Merkle root for `cycleId`, lowercase hex, or `null` if unposted. */
  async getCycleRoot(cycleId: CycleId): Promise<string | null> {
    return (await this.getCycleInfo(cycleId))?.root ?? null;
  }

  /** Whether `contributor` has already pulled their `cycleId` allocation. */
  async hasClaimed(cycleId: CycleId, contributor: string): Promise<boolean> {
    this.assertAddress(contributor, 'contributor');
    const id = normalizeCycleId(cycleId);
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.hasClaimed,
      [u64ToScVal(id), addressToScVal(contributor, 'contributor')],
      `claim status of ${contributor} for cycle ${id}`,
    );
    return scValToBool(retval, 'has_claimed');
  }

  /** Vesting schedule for `contributor`, or `null` when none exists. */
  async getVesting(contributor: string): Promise<VestingInfo | null> {
    this.assertAddress(contributor, 'contributor');
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getVesting,
      [addressToScVal(contributor, 'contributor')],
      `vesting schedule of ${contributor}`,
    );
    if (isVoidScVal(retval)) return null;
    return decodeOnChain(`get_vesting response for ${contributor}`, () =>
      parseVesting(scValToNativeValue(retval)),
    );
  }

  /** Decimals of the payout token, read from the token contract. */
  async getTokenDecimals(): Promise<number> {
    const retval = await this.simulateRead(
      this.token,
      TOKEN_METHODS.decimals,
      [],
      'token decimals',
    );
    const decimals = scValToBigInt(retval, 'token.decimals');
    if (decimals < 0n || decimals > 38n) {
      throw new SplitStreamError(`token contract reported an out-of-range decimals value: ${decimals}`);
    }
    return Number(decimals);
  }

  /** Symbol of the payout token (e.g. `USDC`), read from the token contract. */
  async getTokenSymbol(): Promise<string> {
    const retval = await this.simulateRead(
      this.token,
      TOKEN_METHODS.symbol,
      [],
      'token symbol',
    );
    return scValToString(retval, 'token.symbol');
  }

  /**
   * The vault's own token balance. This is the total on hand, not free funds:
   * it includes balances already credited to contributors and unvested
   * schedules. Use {@link getAvailableFunds} for the unencumbered amount.
   */
  async getReserveBalance(): Promise<bigint> {
    const retval = await this.simulateRead(
      this.token,
      TOKEN_METHODS.balance,
      [addressToScVal(this.vaultContractId, 'vaultContractId')],
      'vault token balance',
    );
    return scValToBigInt(retval, 'token.balance(vault)');
  }

  /** Sum of every contributor's outstanding pull-payment balance. */
  async getTotalCredited(): Promise<bigint> {
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getTotalCredited,
      [],
      'total credited balance',
    );
    return scValToBigInt(retval, 'get_total_credited');
  }

  /** Amount still owed under vesting schedules (`sum(total - claimed)`). */
  async getVestingReserved(): Promise<bigint> {
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getVestingReserved,
      [],
      'vesting liability',
    );
    return scValToBigInt(retval, 'get_vesting_reserved');
  }

  /**
   * Tokens the vault controls above its liabilities - the most a sweep can
   * move. Read from the vault, which computes `balance - (credited + vesting)`
   * on-ledger rather than trusting a client-side subtraction.
   */
  async getAvailableFunds(): Promise<bigint> {
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getAvailableFunds,
      [],
      'available funds',
    );
    return scValToBigInt(retval, 'get_available_funds');
  }

  // ------------------------------------------------- unsigned transactions

  private async prepareInvocation(
    source: string,
    method: string,
    params: readonly xdr.ScVal[],
    what: string,
  ): Promise<Transaction> {
    await this.ensureNetworkVerified();

    let account: Account;
    try {
      account = await this.server.getAccount(source);
    } catch (error) {
      throw toSplitStreamError(
        error,
        `loading account ${source} (it must exist and be funded to pay the fee)`,
      );
    }

    const raw = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.vault.call(method, ...params))
      .setTimeout(this.transactionTimeoutSecs)
      .build();

    let simulation: rpc.Api.SimulateTransactionResponse;
    try {
      simulation = await this.server.simulateTransaction(raw);
    } catch (error) {
      throw toSplitStreamError(error, `simulating ${what}`);
    }
    if (rpc.Api.isSimulationError(simulation)) {
      throw toSplitStreamError(simulation.error, `simulating ${what}`);
    }

    return rpc.assembleTransaction(raw, simulation).build();
  }

  /**
   * Builds the unsigned `credit_claim` transaction.
   *
   * @param contributor - address claiming; also the transaction source
   * @param cycleId - cycle whose root the proof is for; validated and encoded
   *   as `u64`, so ids above `Number.MAX_SAFE_INTEGER` must be `bigint`
   * @param amount - amount committed to in the leaf, base units
   * @param proof - sibling hashes, lowercase hex, from `merkleProof.ts`
   * @param options - optional {@link BuildClaimTxOptions}; pass `expectedRoot`
   *   to verify the leaf/proof pair client-side before building the transaction.
   *   A mismatch throws `SplitStreamError` immediately, saving a fee-burning
   *   submission that would fail on-chain with `InvalidProof`.
   */
  async buildClaimTx(
    contributor: string,
    cycleId: CycleId,
    amount: bigint,
    proof: readonly string[],
    options: BuildClaimTxOptions = {},
  ): Promise<Transaction> {
    this.assertAddress(contributor, 'contributor');
    if (amount < 0n) {
      throw new SplitStreamError(`claim amount must not be negative, received ${amount.toString()}`);
    }
    if (options.expectedRoot !== undefined) {
      const root = options.expectedRoot.trim().toLowerCase().replace(/^0x/, '');
      if (!/^[0-9a-f]{64}$/.test(root)) {
        throw new SplitStreamError(
          `expectedRoot must be a 32-byte hex string (64 hex chars), received "${options.expectedRoot}"`,
        );
      }
      const leaf = merkleLeaf(contributor, amount);
      const leafHex = Array.from(leaf, (b) => b.toString(16).padStart(2, '0')).join('');
      const valid = verifyMerkleProof(proof, leafHex, root);
      if (!valid) {
        throw new SplitStreamError(
          `proof verification failed: the leaf/proof for ${contributor} does not match the expected root ${root}. ` +
            'The proof was not submitted — fix the manifest or proof before retrying.',
          { details: `contributor=${contributor} amount=${amount.toString()} root=${root}` },
        );
      }
    }
    const id = normalizeCycleId(cycleId);
    return this.prepareInvocation(
      contributor,
      VAULT_METHODS.creditClaim,
      [addressToScVal(contributor, 'contributor'), u64ToScVal(id), i128ToScVal(amount), proofToScVal(proof)],
      `credit_claim for cycle ${id}`,
    );
  }

  /** Builds the unsigned `withdraw` transaction (step two of the pull payment). */
  async buildWithdrawTx(contributor: string): Promise<Transaction> {
    this.assertAddress(contributor, 'contributor');
    return this.prepareInvocation(
      contributor,
      VAULT_METHODS.withdraw,
      [addressToScVal(contributor, 'contributor')],
      'withdraw',
    );
  }

  /** Builds the unsigned `claim_vested` transaction. */
  async buildClaimVestedTx(contributor: string): Promise<Transaction> {
    this.assertAddress(contributor, 'contributor');
    return this.prepareInvocation(
      contributor,
      VAULT_METHODS.claimVested,
      [addressToScVal(contributor, 'contributor')],
      'claim_vested',
    );
  }

  // --------------------------------------------------------------- submit

  /**
   * Submits a signed envelope and polls Soroban RPC until it is final.
   *
   * @throws {SplitStreamError} on rejection or failure, with the contract's
   * numeric error code decoded into its SplitStream name when available.
   */
  async submitSigned(signedXdr: string): Promise<SubmittedTransaction> {
    let transaction: Transaction | FeeBumpTransaction;
    try {
      transaction = TransactionBuilder.fromXDR(signedXdr, this.networkPassphrase);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SplitStreamError(`could not decode the signed transaction envelope: ${detail}`, {
        details: detail,
      });
    }

    await this.ensureNetworkVerified();

    const sent = await this.sendWithRetry(transaction);
    const hash = sent.hash;
    const deadline = Date.now() + this.pollTimeoutMs;

    for (;;) {
      let response: rpc.Api.GetTransactionResponse;
      try {
        response = await this.server.getTransaction(hash);
      } catch (error) {
        throw toSplitStreamError(error, `polling transaction ${hash}`);
      }

      if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { hash, status: 'SUCCESS' };
      }

      if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
        const code = findContractErrorCode(response.diagnosticEventsXdr, this.vaultContractId);
        if (code !== null) {
          throw contractError(code, `transaction ${hash}`, safeToXdr(response.resultXdr));
        }
        throw new SplitStreamError(`transaction ${hash} failed on-chain`, {
          details: safeToXdr(response.resultXdr),
        });
      }

      if (Date.now() >= deadline) {
        throw new SplitStreamError(
          `timed out after ${Math.round(this.pollTimeoutMs / 1000)}s waiting for transaction ${hash}; ` +
            'it may still land - check the explorer before retrying',
        );
      }

      await delay(this.pollIntervalMs);
    }
  }

  private async sendWithRetry(
    transaction: Transaction | FeeBumpTransaction,
  ): Promise<rpc.Api.SendTransactionResponse> {
    let lastResponse: rpc.Api.SendTransactionResponse | undefined;
    let lastTransportError: unknown;

    for (let attempt = 1; attempt <= this.submitRetryAttempts; attempt += 1) {
      let sent: rpc.Api.SendTransactionResponse | undefined;
      lastTransportError = undefined;

      try {
        sent = await this.server.sendTransaction(transaction);
      } catch (error) {
        if (!isRetryableTransportError(error)) {
          throw toSplitStreamError(error, 'submitting the signed transaction');
        }
        lastTransportError = error;
      }

      if (sent !== undefined) {
        if (sent.status === 'TRY_AGAIN_LATER') {
          lastResponse = sent;
        } else if (sent.status === 'ERROR') {
          const code = findContractErrorCode(sent.diagnosticEvents, this.vaultContractId);
          if (code !== null) {
            throw contractError(code, 'submission', safeToXdr(sent.errorResult));
          }
          throw new SplitStreamError(
            'the network rejected the transaction before inclusion',
            { details: sent.errorResult ? safeToXdr(sent.errorResult) : `status=${sent.status}` },
          );
        } else {
          return sent;
        }
      }

      if (attempt < this.submitRetryAttempts) {
        await this.sleep(this.retryDelayMs(attempt));
      }
    }

    if (lastTransportError !== undefined) {
      throw toSplitStreamError(lastTransportError, 'submitting the signed transaction');
    }

    throw new SplitStreamError(
      `the RPC node kept answering TRY_AGAIN_LATER after ${this.submitRetryAttempts} attempts; ` +
        'the network may be congested (or this transaction is not the next sequence number)',
      { details: lastResponse ? `hash=${lastResponse.hash}` : undefined },
    );
  }

  /** Bounded exponential backoff with jitter for the given failed attempt. */
  private retryDelayMs(failedAttempt: number): number {
    const exponential = Math.min(
      this.submitRetryMaxDelayMs,
      this.submitRetryBaseDelayMs * 2 ** (failedAttempt - 1),
    );
    const jitter = RETRY_JITTER_FLOOR + clampUnitInterval(this.random()) * (1 - RETRY_JITTER_FLOOR);
    return Math.min(this.submitRetryMaxDelayMs, Math.round(exponential * jitter));
  }

  private assertAddress(address: string, name: string): void {
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new SplitStreamError(`${name} must be a valid Stellar account (G...), received "${address}"`);
    }
  }
}

/** Best-effort XDR stringification for `--verbose` detail; never throws. */
function safeToXdr(value: { toXdr(format: 'base64'): string } | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return value.toXdr('base64');
  } catch {
    return undefined;
  }
}
