import { describe, expect, it } from 'vitest';

import {
  SplitStreamError,
  formatTokenAmount,
  formatTokenAmountWithSeparators,
  parseTokenAmount,
  percentOf,
  truncateAddress,
} from '../src/index.js';

describe('formatTokenAmount', () => {
  it('formats base units at the given decimals', () => {
    expect(formatTokenAmount(10_000_000n, 7)).toBe('1');
    expect(formatTokenAmount(12_345_000n, 7)).toBe('1.2345');
    expect(formatTokenAmount(1n, 7)).toBe('0.0000001');
    expect(formatTokenAmount(0n, 7)).toBe('0');
    expect(formatTokenAmount(-15_000_000n, 7)).toBe('-1.5');
  });

  it('honours non-7 decimals instead of hardcoding them', () => {
    expect(formatTokenAmount(1_500_000n, 6)).toBe('1.5');
    expect(formatTokenAmount(1_500_000n, 7)).toBe('0.15');
    expect(formatTokenAmount(150n, 0)).toBe('150');
  });

  it('preserves amounts far beyond Number.MAX_SAFE_INTEGER', () => {
    const huge = 123_456_789_012_345_678_901_234_567n;
    expect(formatTokenAmount(huge, 7)).toBe('12345678901234567890.1234567');
  });

  it('rejects out-of-range decimals', () => {
    expect(() => formatTokenAmount(1n, -1)).toThrow();
    expect(() => formatTokenAmount(1n, 39)).toThrow();
  });
});

describe('parseTokenAmount', () => {
  it('parses decimal strings into base units', () => {
    expect(parseTokenAmount('1', 7)).toBe(10_000_000n);
    expect(parseTokenAmount('1.2345', 7)).toBe(12_345_000n);
    expect(parseTokenAmount('0.0000001', 7)).toBe(1n);
    expect(parseTokenAmount('-1.5', 7)).toBe(-15_000_000n);
    expect(parseTokenAmount('  42  ', 7)).toBe(420_000_000n);
  });

  it('round-trips with formatTokenAmount', () => {
    for (const value of [0n, 1n, 12_345_678n, 99_999_999_999n, -500_000n]) {
      expect(parseTokenAmount(formatTokenAmount(value, 7), 7)).toBe(value);
    }
  });

  it('rejects values with more precision than the token supports', () => {
    // Rounding here would silently pay the wrong amount.
    expect(() => parseTokenAmount('1.23456789', 7)).toThrow(/decimal places/);
  });

  it('rejects malformed input', () => {
    expect(() => parseTokenAmount('', 7)).toThrow();
    expect(() => parseTokenAmount('1.2.3', 7)).toThrow();
    expect(() => parseTokenAmount('abc', 7)).toThrow();
  });
});

describe('formatTokenAmountWithSeparators', () => {
  it('groups the integer part', () => {
    expect(formatTokenAmountWithSeparators(1_234_567_890_000_000n, 7)).toBe('123,456,789');
    expect(formatTokenAmountWithSeparators(1_234_567_890_500_000n, 7)).toBe('123,456,789.05');
    expect(formatTokenAmountWithSeparators(-1_000_000n, 7)).toBe('-0.1');
  });
});

describe('truncateAddress', () => {
  const ADDRESS = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';

  it('shortens long addresses and leaves short ones alone', () => {
    expect(truncateAddress(ADDRESS)).toBe('GCFIRY\u2026XVYOJR');
    expect(truncateAddress('GABC')).toBe('GABC');
  });

  it('accepts zero lengths and produces clean output', () => {
    expect(truncateAddress(ADDRESS, 0, 6)).toBe('\u2026XVYOJR');
    expect(truncateAddress(ADDRESS, 6, 0)).toBe('GCFIRY\u2026');
    expect(truncateAddress(ADDRESS, 0, 0)).toBe('\u2026');
    expect(truncateAddress('GABC', 0, 0)).toBe('\u2026');
  });

  it.each([
    ['negative leading', -1, 6],
    ['negative trailing', 6, -1],
    ['fractional leading', 1.5, 6],
    ['fractional trailing', 6, 1.5],
    ['NaN leading', Number.NaN, 6],
    ['Infinity trailing', 6, Number.POSITIVE_INFINITY],
  ])('rejects %s with a descriptive SplitStreamError', (_label, leading, trailing) => {
    expect(() => truncateAddress(ADDRESS, leading, trailing)).toThrow(SplitStreamError);
    expect(() => truncateAddress(ADDRESS, leading, trailing)).toThrow(/non-negative integer/);
  });
});

describe('percentOf', () => {
  it('returns a trimmed percentage string', () => {
    expect(percentOf(25n, 100n)).toBe('25');
    expect(percentOf(1n, 3n)).toBe('33.33');
    expect(percentOf(0n, 0n)).toBe('0');
  });

  it('returns "0" for a zero total regardless of part or digits', () => {
    expect(percentOf(5n, 0n)).toBe('0');
    expect(percentOf(-5n, 0n)).toBe('0');
    expect(percentOf(5n, 0n, 0)).toBe('0');
    expect(percentOf(5n, 0n, 38)).toBe('0');
  });

  it('handles a zero part', () => {
    expect(percentOf(0n, 100n)).toBe('0');
    expect(percentOf(0n, 7n, 10)).toBe('0');
  });

  it('truncates toward zero instead of rounding', () => {
    expect(percentOf(2n, 3n)).toBe('66.66');
    expect(percentOf(1n, 6n, 1)).toBe('16.6');
    expect(percentOf(999n, 1000n, 0)).toBe('99');
  });

  it('handles negative inputs symmetrically', () => {
    expect(percentOf(-25n, 100n)).toBe('-25');
    expect(percentOf(25n, -100n)).toBe('-25');
    expect(percentOf(-25n, -100n)).toBe('25');
    expect(percentOf(-1n, 3n)).toBe('-33.33');
    // A result smaller than one unit at `digits` truncates to zero, not "-0".
    expect(percentOf(-1n, 1_000_000n)).toBe('0');
  });

  it('returns values above 100% unchanged', () => {
    expect(percentOf(3n, 2n)).toBe('150');
    expect(percentOf(10n, 1n)).toBe('1000');
  });

  it('honours 0 digits as a whole-number percentage', () => {
    expect(percentOf(1n, 3n, 0)).toBe('33');
    expect(percentOf(1n, 300n, 0)).toBe('0');
  });

  it('supports the maximum of 38 digits without float drift', () => {
    expect(percentOf(1n, 3n, 38)).toBe(`33.${'3'.repeat(38)}`);
    expect(percentOf(1n, 8n, 38)).toBe('12.5');
    expect(percentOf(1n, 10n ** 38n, 38)).toBe('0.000000000000000000000000000000000001');
  });

  it('trims trailing zeros and never leaves a dangling decimal point', () => {
    expect(percentOf(1n, 4n, 10)).toBe('25');
    expect(percentOf(1n, 8n, 10)).toBe('12.5');
    expect(percentOf(1n, 10n, 5)).toBe('10');
  });

  it('stays exact for bigint values beyond Number.MAX_SAFE_INTEGER', () => {
    const total = 10n ** 30n;
    expect(percentOf(total / 3n, total)).toBe('33.33');
    expect(percentOf(123_456_789_012_345_678_901_234_567n, 10n ** 27n, 6)).toBe('12.345678');
    const huge = (1n << 127n) - 1n;
    expect(percentOf(huge, huge)).toBe('100');
    expect(percentOf(huge - 1n, huge, 38)).toMatch(/^99\.9{30,}/);
  });

  it('always returns a string', () => {
    expect(typeof percentOf(1n, 3n)).toBe('string');
  });

  it('rejects digits that are negative, fractional, non-finite or above 38', () => {
    const message = /percentage digits must be an integer between 0 and 38/;
    expect(() => percentOf(1n, 3n, -1)).toThrow(message);
    expect(() => percentOf(1n, 3n, 1.5)).toThrow(message);
    expect(() => percentOf(1n, 3n, 39)).toThrow(message);
    expect(() => percentOf(1n, 3n, Number.NaN)).toThrow(message);
    expect(() => percentOf(1n, 3n, Number.POSITIVE_INFINITY)).toThrow(message);
    // Validation runs before the zero-total shortcut.
    expect(() => percentOf(0n, 0n, -1)).toThrow(message);
  });
});
