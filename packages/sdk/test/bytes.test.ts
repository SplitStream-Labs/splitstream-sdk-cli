import { describe, expect, it } from 'vitest';

import {
  SplitStreamError,
  bytesToBase64,
  bytesToHex,
  bytesToI128,
  hexToBytes,
  i128ToBytes,
} from '../src/index.js';

const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

/** Reference encoder independent of the SDK's own loop. */
function nodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

describe('bytesToBase64', () => {
  it('encodes the empty array as the empty string', () => {
    expect(bytesToBase64(new Uint8Array())).toBe('');
  });

  it('matches RFC 4648 test vectors, including padding', () => {
    const vectors: Array<[string, string]> = [
      ['f', 'Zg=='],
      ['fo', 'Zm8='],
      ['foo', 'Zm9v'],
      ['foob', 'Zm9vYg=='],
      ['fooba', 'Zm9vYmE='],
      ['foobar', 'Zm9vYmFy'],
    ];
    for (const [input, expected] of vectors) {
      expect(bytesToBase64(new TextEncoder().encode(input))).toBe(expected);
    }
  });

  it('encodes every byte value, including those above 0x7f', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(bytesToBase64(all)).toBe(nodeBase64(all));
    expect(bytesToBase64(Uint8Array.of(0xff, 0xfe, 0x00))).toBe('//4A');
  });

  it('encodes large inputs without truncation or stack overflow', () => {
    const large = Uint8Array.from({ length: 1 << 20 }, (_, i) => (i * 31 + 7) & 0xff);
    const encoded = bytesToBase64(large);
    expect(encoded).toHaveLength(Math.ceil(large.length / 3) * 4);
    expect(encoded).toBe(nodeBase64(large));
  });

  it('round-trips through atob', () => {
    const bytes = Uint8Array.of(0, 1, 2, 127, 128, 254, 255);
    const decoded = Uint8Array.from(atob(bytesToBase64(bytes)), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(bytes);
  });
});

describe('i128ToBytes / bytesToI128', () => {
  it('encodes zero as 16 zero bytes', () => {
    expect(i128ToBytes(0n)).toEqual(new Uint8Array(16));
    expect(bytesToI128(new Uint8Array(16))).toBe(0n);
  });

  it('uses big-endian two\u2019s complement', () => {
    expect(bytesToHex(i128ToBytes(1n))).toBe(`${'00'.repeat(15)}01`);
    expect(bytesToHex(i128ToBytes(-1n))).toBe('ff'.repeat(16));
    expect(bytesToHex(i128ToBytes(256n))).toBe(`${'00'.repeat(14)}0100`);
    expect(bytesToHex(i128ToBytes(-256n))).toBe(`${'ff'.repeat(15)}00`);
  });

  it('encodes the i128 bounds exactly', () => {
    expect(bytesToHex(i128ToBytes(I128_MAX))).toBe(`7f${'ff'.repeat(15)}`);
    expect(bytesToHex(i128ToBytes(I128_MIN))).toBe(`80${'00'.repeat(15)}`);
  });

  it('round-trips boundary and representative values', () => {
    const values = [
      0n,
      1n,
      -1n,
      127n,
      128n,
      -128n,
      -129n,
      BigInt(Number.MAX_SAFE_INTEGER) + 1n,
      -(BigInt(Number.MAX_SAFE_INTEGER) + 1n),
      (1n << 64n) - 1n,
      -(1n << 64n),
      I128_MAX,
      I128_MAX - 1n,
      I128_MIN,
      I128_MIN + 1n,
    ];
    for (const value of values) {
      const bytes = i128ToBytes(value);
      expect(bytes).toHaveLength(16);
      expect(bytesToI128(bytes)).toBe(value);
    }
  });

  it('rejects values outside the i128 range with SplitStreamError', () => {
    expect(() => i128ToBytes(I128_MAX + 1n)).toThrow(SplitStreamError);
    expect(() => i128ToBytes(I128_MAX + 1n)).toThrow(/does not fit in an i128/);
    expect(() => i128ToBytes(I128_MIN - 1n)).toThrow(SplitStreamError);
    expect(() => i128ToBytes(I128_MIN - 1n)).toThrow(/does not fit in an i128/);
    expect(() => i128ToBytes(1n << 200n)).toThrow(SplitStreamError);
    expect(() => i128ToBytes(-(1n << 200n))).toThrow(SplitStreamError);
    try {
      i128ToBytes(I128_MAX + 1n);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SplitStreamError);
      expect((error as Error).name).toBe('SplitStreamError');
    }
  });

  it('round-trips negative boundary values', () => {
    expect(bytesToI128(i128ToBytes(-1n))).toBe(-1n);
    expect(bytesToI128(i128ToBytes(-128n))).toBe(-128n);
    expect(bytesToI128(i128ToBytes(I128_MIN))).toBe(I128_MIN);
    expect(bytesToI128(i128ToBytes(I128_MIN + 1n))).toBe(I128_MIN + 1n);
  });

  it('rejects a byte array that is not exactly 16 bytes with SplitStreamError', () => {
    for (const [length, message] of [
      [0, 'expected 16 bytes for an i128, received 0'],
      [15, 'expected 16 bytes for an i128, received 15'],
      [17, 'expected 16 bytes for an i128, received 17'],
      [32, 'expected 16 bytes for an i128, received 32'],
    ] as const) {
      expect(() => bytesToI128(new Uint8Array(length))).toThrow(SplitStreamError);
      expect(() => bytesToI128(new Uint8Array(length))).toThrow(message);
    }
    try {
      bytesToI128(new Uint8Array(15));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SplitStreamError);
      expect((error as Error).name).toBe('SplitStreamError');
    }
  });
});

describe('hexToBytes', () => {
  it('decodes the empty string and a bare 0x prefix to empty bytes', () => {
    expect(hexToBytes('')).toEqual(new Uint8Array());
    expect(hexToBytes('0x')).toEqual(new Uint8Array());
    expect(hexToBytes('0X')).toEqual(new Uint8Array());
  });

  it('accepts lower, upper and mixed case, with or without a prefix', () => {
    const expected = Uint8Array.of(0xde, 0xad, 0xbe, 0xef);
    expect(hexToBytes('deadbeef')).toEqual(expected);
    expect(hexToBytes('DEADBEEF')).toEqual(expected);
    expect(hexToBytes('DeAdBeEf')).toEqual(expected);
    expect(hexToBytes('0xdeadbeef')).toEqual(expected);
    expect(hexToBytes('0XDEADBEEF')).toEqual(expected);
  });

  it('round-trips with bytesToHex', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(hexToBytes(bytesToHex(all))).toEqual(all);
  });

  it('rejects an odd number of hex characters', () => {
    expect(() => hexToBytes('abc')).toThrow('hex value must have an even number of hex characters');
    expect(() => hexToBytes('0xa')).toThrow('hex value must have an even number of hex characters');
  });

  it('rejects non-hex characters', () => {
    expect(() => hexToBytes('zz')).toThrow('hex value contains non-hex characters');
    expect(() => hexToBytes('0xgg')).toThrow('hex value contains non-hex characters');
    expect(() => hexToBytes('ab cd ')).toThrow('hex value contains non-hex characters');
    expect(() => hexToBytes('-1')).toThrow('hex value contains non-hex characters');
  });

  it('only strips a leading prefix, not one in the middle', () => {
    expect(() => hexToBytes('000x')).toThrow('hex value contains non-hex characters');
    expect(() => hexToBytes('0x0x')).toThrow('hex value contains non-hex characters');
  });

  it('names the value in error messages when a context is given', () => {
    expect(() => hexToBytes('abc', 'merkle root')).toThrow(
      'merkle root must have an even number of hex characters',
    );
    expect(() => hexToBytes('zz', 'merkle root')).toThrow('merkle root contains non-hex characters');
  });

  it('throws SplitStreamError with the context included', () => {
    try {
      hexToBytes('zz', 'merkle root');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SplitStreamError);
      expect((error as Error).name).toBe('SplitStreamError');
      expect((error as Error).message).toContain('merkle root');
      expect((error as SplitStreamError).details).toContain('merkle root');
    }
    expect(() => hexToBytes('abc', 'proof')).toThrow(SplitStreamError);
  });
});
