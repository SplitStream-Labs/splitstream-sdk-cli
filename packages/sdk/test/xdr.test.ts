import { Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  SplitStreamError,
  addressToScVal,
  bytesToScVal,
  findContractErrorCode,
  i128ToScVal,
  isVoidScVal,
  proofToScVal,
  scValToBigInt,
  scValToBool,
  scValToHexOrNull,
  scValToNativeValue,
  scValToString,
  u32ToScVal,
  u64ToScVal,
} from '../src/index.js';
import { ADDRESS_A } from './fixtures.js';

function diagnosticWith(
  data: xdr.ScVal,
  contractId: string | null = null,
  topics: xdr.ScVal[] = [],
): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: contractId === null ? null : new xdr.ContractId(StrKey.decodeContract(contractId)),
      type: contractId === null ? xdr.ContractEventType.system : xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  });
}

describe('address encoding', () => {
  it('round-trips an address', () => {
    expect(scValToNativeValue(addressToScVal(ADDRESS_A))).toBe(ADDRESS_A);
  });

  it('round-trips a contract address', () => {
    const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
    const encoded = addressToScVal(contract, 'vaultContractId');
    expect(encoded.type).toBe('scvAddress');
    expect(scValToNativeValue(encoded)).toBe(contract);
  });
});

describe('addressToScVal validation', () => {
  /** ADDRESS_A with its last character changed, so the checksum no longer matches. */
  const badChecksum = `${ADDRESS_A.slice(0, -1)}${ADDRESS_A.endsWith('A') ? 'B' : 'A'}`;

  it.each([
    ['an empty string', ''],
    ['plain text', 'not-an-address'],
    ['a bad checksum', badChecksum],
    ['a lowercase address', ADDRESS_A.toLowerCase()],
    ['surrounding whitespace', ` ${ADDRESS_A} `],
    ['a truncated address', ADDRESS_A.slice(0, 20)],
  ])('rejects %s with a SplitStreamError naming the argument', (_label, value) => {
    expect(() => addressToScVal(value, 'contributor')).toThrow(SplitStreamError);
    expect(() => addressToScVal(value, 'contributor')).toThrow(
      `contributor must be a valid Stellar account (G...) or contract (C...) address, received "${value}"`,
    );
  });

  it('names the argument "address" when no name is given', () => {
    expect(() => addressToScVal('nope')).toThrow(/^address must be a valid Stellar account/);
  });

  it.each([
    ['a muxed account (M...)', StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 3))],
    ['a claimable balance id (B...)', StrKey.encodeClaimableBalance(Buffer.alloc(33, 0))],
    ['a liquidity pool id (L...)', StrKey.encodeLiquidityPool(Buffer.alloc(32, 5))],
    ['a pre-auth transaction hash (T...)', StrKey.encodePreAuthTx(Buffer.alloc(32, 6))],
    ['a sha256 hash signer (X...)', StrKey.encodeSha256Hash(Buffer.alloc(32, 8))],
  ])('rejects %s, which is a valid strkey of the wrong type', (_label, value) => {
    // stellar-sdk's Address accepts some of these (M, B, L) and would encode them.
    expect(() => addressToScVal(value, 'contributor')).toThrow(SplitStreamError);
    expect(() => addressToScVal(value, 'contributor')).toThrow(/^contributor must be a valid Stellar account/);
  });

  it('calls out a muxed account by kind', () => {
    const muxed = StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 3));
    expect(() => addressToScVal(muxed, 'contributor')).toThrow(`received a muxed account (M...) "${muxed}"`);
  });

  it('never echoes a secret seed passed by mistake', () => {
    const secret = Keypair.random().secret();
    let message = '';
    try {
      addressToScVal(secret, 'contributor');
    } catch (error) {
      expect(error).toBeInstanceOf(SplitStreamError);
      message = (error as Error).message;
    }
    expect(message).toContain('received a secret seed (S...), which is not shown here');
    expect(message).not.toContain(secret);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['number', 42],
    ['object', { address: ADDRESS_A }],
  ])('rejects a non-string value (%s)', (type, value) => {
    expect(() => addressToScVal(value as unknown as string, 'contributor')).toThrow(SplitStreamError);
    expect(() => addressToScVal(value as unknown as string, 'contributor')).toThrow(
      `received a non-string value (${type})`,
    );
  });
});

describe('integer encoding', () => {
  it('encodes i128 values exactly, including values above 2^53', () => {
    const amount = 123_456_789_012_345_678_901_234_567n;
    const encoded = i128ToScVal(amount);
    expect(encoded.type).toBe('scvI128');
    expect(scValToBigInt(encoded, 'test')).toBe(amount);
  });

  it('accepts the i128 range boundaries', () => {
    const min = -(2n ** 127n);
    const max = 2n ** 127n - 1n;
    expect(scValToBigInt(i128ToScVal(min), 'test')).toBe(min);
    expect(scValToBigInt(i128ToScVal(0n), 'test')).toBe(0n);
    expect(scValToBigInt(i128ToScVal(max), 'test')).toBe(max);
  });

  it('rejects bigints outside the i128 range with a SplitStreamError naming the range', () => {
    const belowMin = -(2n ** 127n) - 1n;
    const atMaxExclusive = 2n ** 127n;
    expect(() => i128ToScVal(belowMin)).toThrow(SplitStreamError);
    expect(() => i128ToScVal(belowMin)).toThrow(/i128 value must be in the range/);
    expect(() => i128ToScVal(belowMin)).toThrow(/2\^127/);
    expect(() => i128ToScVal(atMaxExclusive)).toThrow(SplitStreamError);
    expect(() => i128ToScVal(atMaxExclusive)).toThrow(/i128 value must be in the range/);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['a string', '42'],
    ['a boolean', true],
    ['an object', {}],
    ['an array', []],
  ])('rejects a non-bigint i128 value (%s)', (_label, value) => {
    expect(() => i128ToScVal(value as unknown as bigint)).toThrow(SplitStreamError);
    expect(() => i128ToScVal(value as unknown as bigint)).toThrow(
      /i128 value must be a bigint in the range/,
    );
  });

  it('rejects a non-u32 value', () => {
    expect(() => u32ToScVal(-1)).toThrow(SplitStreamError);
    expect(() => u32ToScVal(1.5)).toThrow(SplitStreamError);
    expect(() => u32ToScVal(2 ** 33)).toThrow(SplitStreamError);
  });

  it('encodes cycle ids as u64, the type splitstream-core declares', () => {
    expect(u64ToScVal(0).type).toBe('scvU64');
    expect(u64ToScVal(7).type).toBe('scvU64');
    expect(u64ToScVal(0xffffffffn).type).toBe('scvU64');
    expect(u64ToScVal(0x1_0000_0000n).type).toBe('scvU64');
    expect(() => u64ToScVal(-1)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(1.5)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(2n ** 64n)).toThrow(SplitStreamError);
  });

  it('u64ToScVal rejects null, undefined, string, and other non-numeric types', () => {
    // These are deliberate `any` casts to simulate bad runtime input from
    // config files, JSON responses, or untyped callers.
    expect(() => u64ToScVal(null as unknown as number)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(null as unknown as number)).toThrow(/number or bigint/);

    expect(() => u64ToScVal(undefined as unknown as number)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(undefined as unknown as number)).toThrow(/number or bigint/);

    expect(() => u64ToScVal('123' as unknown as number)).toThrow(SplitStreamError);
    expect(() => u64ToScVal('123' as unknown as number)).toThrow(/number or bigint/);

    expect(() => u64ToScVal({} as unknown as number)).toThrow(SplitStreamError);
    expect(() => u64ToScVal([] as unknown as number)).toThrow(SplitStreamError);
  });

  it('u64ToScVal rejects float, NaN, and non-safe numbers', () => {
    expect(() => u64ToScVal(1.5)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(1.5)).toThrow(/integer/);

    expect(() => u64ToScVal(Number.NaN)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(Number.NaN)).toThrow(/integer/);

    expect(() => u64ToScVal(Number.POSITIVE_INFINITY)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(Number.POSITIVE_INFINITY)).toThrow(/integer/);

    // 2^53 is NOT a safe integer (Number.MAX_SAFE_INTEGER === 2^53 - 1)
    expect(() => u64ToScVal(2 ** 53)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(2 ** 53)).toThrow(/safe integer/);

    expect(() => u64ToScVal(Number.MAX_VALUE)).toThrow(SplitStreamError);
  });

  it('u64ToScVal rejects out-of-range bigints', () => {
    expect(() => u64ToScVal(-1n)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(-1n)).toThrow(/unsigned 64-bit/);

    expect(() => u64ToScVal(2n ** 64n)).toThrow(SplitStreamError);
    expect(() => u64ToScVal(2n ** 64n)).toThrow(/unsigned 64-bit/);
  });

  it('u64ToScVal accepts the full valid range boundaries', () => {
    expect(u64ToScVal(0).type).toBe('scvU64');
    expect(u64ToScVal(0n).type).toBe('scvU64');
    expect(u64ToScVal(Number.MAX_SAFE_INTEGER).type).toBe('scvU64');
    // MAX u64 value: 2^64 - 1
    expect(u64ToScVal(0xffffffffffffffffn).type).toBe('scvU64');
  });

  it('decodes booleans and rejects mismatched types', () => {
    expect(scValToBool(nativeToScVal(true, { type: 'bool' }), 'test')).toBe(true);
    expect(() => scValToBool(nativeToScVal(1n, { type: 'i128' }), 'test')).toThrow(SplitStreamError);
  });

  it('decodes strings, symbols, and UTF-8 bytes and rejects empty or invalid values', () => {
    expect(scValToString(nativeToScVal('USDC', { type: 'string' }), 'symbol')).toBe('USDC');
    expect(scValToString(xdr.ScVal.scvSymbol('XLM'), 'symbol')).toBe('XLM');
    expect(scValToString(bytesToScVal(new TextEncoder().encode(' SPLIT ')), 'symbol')).toBe('SPLIT');

    expect(() => scValToString(nativeToScVal('   ', { type: 'string' }), 'symbol')).toThrow(
      /empty string/,
    );
    expect(() => scValToString(bytesToScVal(new Uint8Array([0xff, 0xfe])), 'symbol')).toThrow(
      /valid UTF-8/,
    );
    expect(() => scValToString(nativeToScVal(7, { type: 'u32' }), 'symbol')).toThrow(
      /expected to be a string or bytes/,
    );
  });
});

describe('proofToScVal', () => {
  it('encodes each sibling as a 32-byte element', () => {
    const scval = proofToScVal(['aa'.repeat(32), 'bb'.repeat(32)]);
    if (scval.type !== 'scvVec') throw new Error('expected the proof to encode as a vector');
    expect(scval.vec).toHaveLength(2);
    expect(scval.vec?.[0]?.type).toBe('scvBytes');
    expect(scval.vec?.[1]?.type).toBe('scvBytes');
  });

  it('rejects a proof element that is not 32 bytes', () => {
    expect(() => proofToScVal(['aa'.repeat(16)])).toThrow(/must be 32 bytes/);
  });

  it('rejects a proof element that is not hex', () => {
    expect(() => proofToScVal(['zz'.repeat(32)])).toThrow(/non-hex/);
  });
});

describe('scValToHexOrNull', () => {
  it('returns null for void', () => {
    expect(isVoidScVal(xdr.ScVal.scvVoid())).toBe(true);
    expect(scValToHexOrNull(xdr.ScVal.scvVoid(), 'root')).toBeNull();
  });

  it('hex-encodes a byte root', () => {
    const bytes = new Uint8Array(32).fill(0xab);
    expect(scValToHexOrNull(bytesToScVal(bytes), 'root')).toBe('ab'.repeat(32));
  });

  it('passes through an already-hex string root', () => {
    expect(scValToHexOrNull(nativeToScVal('cd'.repeat(32), { type: 'string' }), 'root')).toBe(
      'cd'.repeat(32),
    );
  });

  it('rejects non-hex strings instead of text-encoding them', () => {
    expect(() => scValToHexOrNull(nativeToScVal('not a root', { type: 'string' }), 'root')).toThrow(
      SplitStreamError,
    );
    expect(() => scValToHexOrNull(nativeToScVal('not a root', { type: 'string' }), 'root')).toThrow(
      /even-length hex string/,
    );
    expect(() => scValToHexOrNull(nativeToScVal('abc', { type: 'string' }), 'root')).toThrow(
      SplitStreamError,
    );
  });

  it('rejects empty strings', () => {
    expect(() => scValToHexOrNull(nativeToScVal('', { type: 'string' }), 'root')).toThrow(
      SplitStreamError,
    );
    expect(() => scValToHexOrNull(nativeToScVal('', { type: 'string' }), 'root')).toThrow(
      /empty string/,
    );
  });

  it('rejects numeric ScVals instead of coercing them to hex', () => {
    expect(() => scValToHexOrNull(nativeToScVal(7n, { type: 'u64' }), 'root')).toThrow(
      SplitStreamError,
    );
    expect(() => scValToHexOrNull(nativeToScVal(7n, { type: 'u64' }), 'root')).toThrow(
      /numeric values are never coerced to hex/,
    );
    expect(() => scValToHexOrNull(nativeToScVal(1n, { type: 'i128' }), 'root')).toThrow(
      SplitStreamError,
    );
    expect(() => scValToHexOrNull(nativeToScVal(1, { type: 'u32' }), 'root')).toThrow(
      /numeric values are never coerced to hex/,
    );
  });

  it('never turns a bigint root into a 32-character hex string', () => {
    // Regression for #51: a bigint used to be padded to 16 bytes, which looked
    // like a valid root even though the contract returned an integer.
    expect(() =>
      scValToHexOrNull(nativeToScVal(2n ** 63n, { type: 'u64' }), 'root'),
    ).toThrow(/expected to be bytes/);
  });
});

describe('findContractErrorCode', () => {
  it('returns null when there are no events', () => {
    expect(findContractErrorCode(undefined)).toBeNull();
    expect(findContractErrorCode([])).toBeNull();
  });

  it('extracts a contract error from diagnostic event data', () => {
    const events = [diagnosticWith(xdr.ScVal.scvError(xdr.ScError.sceContract(9)))];
    expect(findContractErrorCode(events)).toBe(9);
  });

  it('extracts a contract error nested inside a vector', () => {
    const events = [
      diagnosticWith(
        xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvError(xdr.ScError.sceContract(15))]),
      ),
    ];
    expect(findContractErrorCode(events)).toBe(15);
  });

  it('ignores non-contract host errors', () => {
    const events = [
      diagnosticWith(xdr.ScVal.scvError(xdr.ScError.sceBudget(xdr.ScErrorCode.scecExceededLimit))),
    ];
    expect(findContractErrorCode(events)).toBeNull();
  });

  it('filters events by contract id and skips unrelated contract errors', () => {
    const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
    const token = StrKey.encodeContract(Buffer.alloc(32, 2));
    const events = [
      diagnosticWith(xdr.ScVal.scvError(xdr.ScError.sceContract(6)), token),
      diagnosticWith(xdr.ScVal.scvError(xdr.ScError.sceContract(9)), vault),
    ];
    expect(findContractErrorCode(events, vault)).toBe(9);
    expect(findContractErrorCode(events, token)).toBe(6);
    expect(findContractErrorCode(events)).toBe(6);
  });

  it('returns null when no event matches the contract id filter', () => {
    const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
    const token = StrKey.encodeContract(Buffer.alloc(32, 2));
    const events = [diagnosticWith(xdr.ScVal.scvError(xdr.ScError.sceContract(6)), token)];
    expect(findContractErrorCode(events, vault)).toBeNull();
  });

  it('rejects an invalid contract id filter', () => {
    expect(() => findContractErrorCode([], 'not-a-contract')).toThrow(SplitStreamError);
    expect(() => findContractErrorCode([], 'not-a-contract')).toThrow(/valid Stellar contract/);
  });

  it('finds a matching contract error nested in maps, vectors, and topics', () => {
    const vault = StrKey.encodeContract(Buffer.alloc(32, 1));
    const token = StrKey.encodeContract(Buffer.alloc(32, 2));
    const nestedData = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvVec([xdr.ScVal.scvError(xdr.ScError.sceContract(4))]),
        val: xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol('error'),
            val: xdr.ScVal.scvVec([xdr.ScVal.scvError(xdr.ScError.sceContract(18))]),
          }),
        ]),
      }),
    ]);
    const events = [
      diagnosticWith(nestedData, token),
      diagnosticWith(xdr.ScVal.scvU32(0), vault, [
        xdr.ScVal.scvVec([xdr.ScVal.scvError(xdr.ScError.sceContract(11))]),
      ]),
    ];
    expect(findContractErrorCode(events, vault)).toBe(11);
  });
});
