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

/** SEP-41 token entrypoint names used by the status command. */
export const TOKEN_METHODS = {
  balance: 'balance',
  decimals: 'decimals',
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
  /** Poll interval while waiting for a submitted transaction. Default 2000ms. */
  pollIntervalMs?: number;
  /** Give up waiting for a submitted transaction after this long. Default 60s. */
  pollTimeoutMs?: number;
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
const MAX_TIMER_MS = 2_147_483_647;
const SUBMIT_RETRY_ATTEMPTS = 3;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SplitStreamError(`rpcUrl must be an absolute http(s) URL, received "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SplitStreamError(`rpcUrl must use http or https, received "${trimmed}"`);
  }
  return trimmed;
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

  readonly server: rpc.Server;

  private readonly vault: Contract;
  private readonly token: Contract;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  /** All-zero account used as the source for read-only simulations. */
  private readonly simulationSource: string;

  constructor(options: SplitStreamClientOptions) {
    this.rpcUrl = requireRpcUrl(options.rpcUrl);
    this.networkPassphrase = requireNonEmpty(options.networkPassphrase, 'networkPassphrase');
    this.vaultContractId = requireContractId(options.vaultContractId, 'vaultContractId');
    this.tokenContractId = requireContractId(options.tokenContractId, 'tokenContractId');
    this.server = options.server ?? new rpc.Server(this.rpcUrl);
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
    this.simulationSource = StrKey.encodeEd25519PublicKey(new Uint8Array(32));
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
    const source = new Account(this.simulationSource, '0');
    const raw = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(contract.call(method, ...params))
      .setTimeout(30)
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

  /** Claimable balance for `contributor`, in the token's base units. */
  async getBalance(contributor: string): Promise<bigint> {
    this.assertAddress(contributor, 'contributor');
    const retval = await this.simulateRead(
      this.vault,
      VAULT_METHODS.getBalance,
      [addressToScVal(contributor)],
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
    return parseCycleInfo(scValToNativeValue(retval), cycleId);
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
      [u64ToScVal(id), addressToScVal(contributor)],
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
      [addressToScVal(contributor)],
      `vesting schedule of ${contributor}`,
    );
    if (isVoidScVal(retval)) return null;
    return parseVesting(scValToNativeValue(retval));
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

  /**
   * The vault's own token balance. This is the total on hand, not free funds:
   * it includes balances already credited to contributors and unvested
   * schedules. Use {@link getAvailableFunds} for the unencumbered amount.
   */
  async getReserveBalance(): Promise<bigint> {
    const retval = await this.simulateRead(
      this.token,
      TOKEN_METHODS.balance,
      [addressToScVal(this.vaultContractId)],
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
      .setTimeout(30)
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
      [addressToScVal(contributor), u64ToScVal(id), i128ToScVal(amount), proofToScVal(proof)],
      `credit_claim for cycle ${id}`,
    );
  }

  /** Builds the unsigned `withdraw` transaction (step two of the pull payment). */
  async buildWithdrawTx(contributor: string): Promise<Transaction> {
    this.assertAddress(contributor, 'contributor');
    return this.prepareInvocation(
      contributor,
      VAULT_METHODS.withdraw,
      [addressToScVal(contributor)],
      'withdraw',
    );
  }

  /** Builds the unsigned `claim_vested` transaction. */
  async buildClaimVestedTx(contributor: string): Promise<Transaction> {
    this.assertAddress(contributor, 'contributor');
    return this.prepareInvocation(
      contributor,
      VAULT_METHODS.claimVested,
      [addressToScVal(contributor)],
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
        const code = findContractErrorCode(response.diagnosticEventsXdr);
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
    let last: rpc.Api.SendTransactionResponse | undefined;

    for (let attempt = 1; attempt <= SUBMIT_RETRY_ATTEMPTS; attempt += 1) {
      let sent: rpc.Api.SendTransactionResponse;
      try {
        sent = await this.server.sendTransaction(transaction);
      } catch (error) {
        throw toSplitStreamError(error, 'submitting the signed transaction');
      }

      if (sent.status !== 'TRY_AGAIN_LATER') {
        if (sent.status === 'ERROR') {
          const code = findContractErrorCode(sent.diagnosticEvents);
          if (code !== null) {
            throw contractError(code, 'submission', safeToXdr(sent.errorResult));
          }
          throw new SplitStreamError(
            'the network rejected the transaction before inclusion',
            { details: sent.errorResult ? safeToXdr(sent.errorResult) : `status=${sent.status}` },
          );
        }
        return sent;
      }

      last = sent;
      if (attempt < SUBMIT_RETRY_ATTEMPTS) {
        await delay(this.pollIntervalMs);
      }
    }

    throw new SplitStreamError(
      `the RPC node kept answering TRY_AGAIN_LATER after ${SUBMIT_RETRY_ATTEMPTS} attempts; ` +
        'the network may be congested (or this transaction is not the next sequence number)',
      { details: last ? `hash=${last.hash}` : undefined },
    );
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
