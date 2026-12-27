import { StrKey, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';

import { MERKLE_HASH_BYTES, bytesToHex, hexToBytes } from './bytes.js';
import { SplitStreamError } from './errors.js';
import { normalizeCycleId } from './types.js';

/**
 * Conversions between native JavaScript values and Soroban `ScVal`s.
 *
 * Keeping these in one place means the client code never reaches into the XDR
 * classes directly, which keeps the rest of the package readable and makes the
 * (occasionally significant) stellar-sdk API changes easy to absorb.
 */

/**
 * Encodes a `G...`/`C...` address argument.
 *
 * The address is checked first, so a typo, a bad checksum or the wrong kind of
 * key (a muxed `M...` account, a secret seed) fails here with a
 * {@link SplitStreamError} naming the argument, instead of a raw stellar-sdk
 * error at encode time. A secret seed is never echoed back in the message.
 *
 * @param address - Stellar account (`G...`) or contract id (`C...`)
 * @param name - argument name used in the error message
 * @throws {SplitStreamError} when `address` is not a valid account or contract address
 */
export function addressToScVal(address: string, name = 'address'): xdr.ScVal {
  if (
    typeof address !== 'string' ||
    !(StrKey.isValidEd25519PublicKey(address) || StrKey.isValidContract(address))
  ) {
    throw new SplitStreamError(
      `${name} must be a valid Stellar account (G...) or contract (C...) address, received ${describeAddressArgument(address)}`,
    );
  }
  return nativeToScVal(address, { type: 'address' });
}

/** Describes a rejected address argument for an error message, never echoing a secret seed. */
function describeAddressArgument(value: unknown): string {
  if (typeof value !== 'string') {
    return `a non-string value (${value === null ? 'null' : typeof value})`;
  }
  if (StrKey.isValidEd25519SecretSeed(value)) {
    return 'a secret seed (S...), which is not shown here';
  }
  if (StrKey.isValidMed25519PublicKey(value)) {
    return `a muxed account (M...) "${value}"`;
  }
  return `"${value}"`;
}

/** Encodes a `u32` argument (ledger numbers, basis points). */
export function u32ToScVal(value: number): xdr.ScVal {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new SplitStreamError(`expected a u32, received ${value}`, { details: `value=${value}` });
  }
  return nativeToScVal(value, { type: 'u32' });
}

/**
 * Encodes a `u64` argument. Cycle ids are `u64` in splitstream-core, not `u32`:
 * encoding them as u32 produces a type mismatch at simulation time.
 *
 * Runtime type checking is strict: only `number` and `bigint` are accepted.
 * - A `number` must be a safe integer (no floats, no NaN, no Infinity).
 * - A `bigint` must fit in the unsigned 64-bit range [0, 2^64 - 1].
 * Passing `null`, `undefined`, a string, or any other type throws immediately
 * rather than silently encoding 0n or an unexpected value.
 */
export function u64ToScVal(value: number | bigint): xdr.ScVal {
  return nativeToScVal(normalizeCycleId(value, 'u64'), { type: 'u64' });
}

const I128_MIN = -(2n ** 127n);
const I128_MAX_EXCLUSIVE = 2n ** 127n;
const I128_RANGE = '-(2^127) to 2^127 - 1';

/**
 * Encodes an `i128` argument. Token amounts are always bigint.
 *
 * The value is checked here so a non-bigint or an out-of-range value fails
 * with a {@link SplitStreamError} naming the range, instead of an opaque
 * stellar-sdk encode error.
 *
 * @throws {SplitStreamError} when `value` is not a bigint or is outside the i128 range
 */
export function i128ToScVal(value: bigint): xdr.ScVal {
  if (typeof value !== 'bigint') {
    throw new SplitStreamError(
      `i128 value must be a bigint in the range [${I128_RANGE}], received ${describeValueArgument(value)}`,
      { details: `value=${String(value)}` },
    );
  }
  if (value < I128_MIN || value >= I128_MAX_EXCLUSIVE) {
    throw new SplitStreamError(
      `i128 value must be in the range [${I128_RANGE}], received ${value.toString()}`,
      { details: `value=${value.toString()}` },
    );
  }
  return nativeToScVal(value, { type: 'i128' });
}

/** Describes a rejected scalar argument's runtime type for an error message. */
function describeValueArgument(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a non-bigint value (${typeof value})`;
}

/** Encodes a byte slice argument. */
export function bytesToScVal(value: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvBytes(value);
}

/**
 * Encodes a Merkle proof as the `Vec<Bytes>` the contract's `credit_claim`
 * expects. An empty proof is valid for a single-leaf cycle (the leaf is its own
 * root). Each element must be a full 32-byte sibling hash - a truncated proof
 * is rejected here rather than on-chain.
 */
export function proofToScVal(proof: readonly string[]): xdr.ScVal {
  const elements = proof.map((element, index) => {
    const bytes = hexToBytes(element, `merkle proof[${index}]`);
    if (bytes.length !== MERKLE_HASH_BYTES) {
      throw new SplitStreamError(
        `merkle proof[${index}] must be ${MERKLE_HASH_BYTES} bytes, received ${bytes.length}`,
      );
    }
    return bytesToScVal(bytes);
  });
  return xdr.ScVal.scvVec(elements);
}

/** Decodes a struct/map/vec return value into its native JavaScript shape. */
export function scValToNativeValue(value: xdr.ScVal): unknown {
  return scValToNative(value);
}

function nativeOrThrow(value: xdr.ScVal, what: string): unknown {
  try {
    return scValToNative(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new SplitStreamError(`could not decode ${what} from the contract response`, {
      details: detail,
    });
  }
}

/** Decodes an integer-typed ScVal (`i128`/`u128`/`u64`/`u32`/...) to bigint. */
export function scValToBigInt(value: xdr.ScVal, what: string): bigint {
  const native = nativeOrThrow(value, what);
  if (typeof native === 'bigint') return native;
  if (typeof native === 'number' && Number.isInteger(native)) return BigInt(native);
  if (typeof native === 'string' && /^-?\d+$/.test(native.trim())) return BigInt(native.trim());
  throw new SplitStreamError(`${what} was expected to be an integer but the contract returned ${typeof native}`);
}

/** Decodes a boolean ScVal. */
export function scValToBool(value: xdr.ScVal, what: string): boolean {
  const native = nativeOrThrow(value, what);
  if (typeof native !== 'boolean') {
    throw new SplitStreamError(`${what} was expected to be a boolean but the contract returned ${typeof native}`);
  }
  return native;
}

/** Decodes a string, symbol, or UTF-8 bytes ScVal into a non-empty string. */
export function scValToString(value: xdr.ScVal, what: string): string {
  const native = nativeOrThrow(value, what);
  let text: string;
  if (typeof native === 'string') {
    text = native;
  } else if (native instanceof Uint8Array) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(native);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new SplitStreamError(`${what} returned bytes that are not valid UTF-8`, {
        details: detail,
      });
    }
  } else {
    throw new SplitStreamError(
      `${what} was expected to be a string or bytes but the contract returned ${typeof native}`,
    );
  }
  const trimmed = text.trim();
  if (trimmed === '') {
    throw new SplitStreamError(`${what} returned an empty string`);
  }
  return trimmed;
}

/**
 * Decodes an `Option<Bytes>`/`Bytes`/`String` root into lowercase hex, or null.
 *
 * Numeric values are rejected rather than coerced: a `u64`/`u32`/`i128`
 * response has no meaningful byte representation, and rendering one as a
 * 32-character hex string would look like a valid root while being meaningless.
 */
export function scValToHexOrNull(value: xdr.ScVal, what: string): string | null {
  const native = nativeOrThrow(value, what);
  if (native === null || native === undefined) return null;
  if (native instanceof Uint8Array) return bytesToHex(native);
  if (typeof native === 'string') {
    if (native === '') {
      throw new SplitStreamError(
        `${what} returned an empty string; expected bytes or an even-length hex string`,
      );
    }
    if (/^[0-9a-fA-F]+$/.test(native) && native.length % 2 === 0) {
      return native.toLowerCase();
    }
    throw new SplitStreamError(
      `${what} was expected to be bytes or an even-length hex string, received a non-hex string`,
      { details: `value=${JSON.stringify(native)}` },
    );
  }
  if (typeof native === 'bigint' || typeof native === 'number') {
    throw new SplitStreamError(
      `${what} was expected to be bytes but the contract returned a ${typeof native} (${String(native)}); ` +
        'numeric values are never coerced to hex',
    );
  }
  throw new SplitStreamError(`${what} was expected to be bytes but the contract returned ${typeof native}`);
}

/** Decodes the `Option`-shaped value the vault returns for a missing root. */
export function isVoidScVal(value: xdr.ScVal): boolean {
  return value.type === 'scvVoid';
}

/**
 * Walks diagnostic events looking for a `SCE_CONTRACT` error and returns its
 * numeric code.
 *
 * Soroban reports contract failures as `Error(Contract, #N)` in diagnostics,
 * not in the transaction result code, so this scan is the only reliable way to
 * tell a caller *which* custom error the contract raised.
 *
 * When `contractId` is given, only events emitted by that contract are scanned.
 * This keeps an unrelated contract error (for example from the token contract)
 * from being reported as a SplitStream vault error.
 *
 * @param events - diagnostic events from the RPC response
 * @param contractId - optional `C...` contract id to filter events by
 * @throws {SplitStreamError} when `contractId` is not a valid contract id
 */
export function findContractErrorCode(
  events: readonly xdr.DiagnosticEvent[] | undefined,
  contractId?: string,
): number | null {
  if (!events) return null;
  let target: string | null = null;
  if (contractId !== undefined) {
    if (typeof contractId !== 'string' || !StrKey.isValidContract(contractId)) {
      throw new SplitStreamError(
        `contractId filter must be a valid Stellar contract (C...) address, received ${describeAddressArgument(contractId)}`,
      );
    }
    target = bytesToHex(StrKey.decodeContract(contractId));
  }
  for (const event of events) {
    if (target !== null) {
      const eventContract = event.event.contractId;
      if (!eventContract || bytesToHex(eventContract.toXdr()) !== target) continue;
    }
    const body = event.event.body;
    const data = scanScValForContractError(body.v0.data);
    if (data !== null) return data;
    for (const topic of body.v0.topics) {
      const found = scanScValForContractError(topic);
      if (found !== null) return found;
    }
  }
  return null;
}

function scanScValForContractError(value: xdr.ScVal | null | undefined): number | null {
  if (!value) return null;
  switch (value.type) {
    case 'scvError':
      return value.error.type === 'sceContract' ? value.error.contractCode : null;
    case 'scvVec': {
      for (const item of value.vec ?? []) {
        const found = scanScValForContractError(item);
        if (found !== null) return found;
      }
      return null;
    }
    case 'scvMap': {
      for (const entry of value.map ?? []) {
        const fromKey = scanScValForContractError(entry.key);
        if (fromKey !== null) return fromKey;
        const fromValue = scanScValForContractError(entry.val);
        if (fromValue !== null) return fromValue;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Re-exported so callers can inspect raw ScVals without importing stellar-sdk. */
export { xdr };
