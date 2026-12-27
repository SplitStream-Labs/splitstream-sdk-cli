import { describe, expect, it } from 'vitest';

import { parseStrictIntFlag } from '../src/parse.js';

/**
 * The shape/range each real flag is parsed with. Testing the shared parser
 * against every flag's configuration, plus the per-command tests, proves no
 * flag still goes through `parseInt`.
 */
const FLAG_CONFIGS = [
  { flag: '--cycle', min: 0 },
  { flag: '--cycles', min: 1, max: 200 },
  { flag: '--max-prs', min: 1 },
  { flag: '--decimals', min: 0, max: 38 },
  { flag: '--concurrency', min: 1, max: 20 },
] as const;

describe('parseStrictIntFlag', () => {
  it('returns undefined for an unsupplied flag so callers can apply a default', () => {
    for (const config of FLAG_CONFIGS) {
      expect(parseStrictIntFlag(undefined, config)).toBeUndefined();
    }
  });

  it('accepts plain integers, including zero, boundaries, and leading zeros', () => {
    expect(parseStrictIntFlag('0', { flag: '--cycle', min: 0 })).toBe(0);
    expect(parseStrictIntFlag('007', { flag: '--cycle', min: 0 })).toBe(7);
    expect(parseStrictIntFlag('-0', { flag: '--cycle', min: 0 })).toBe(0);
    expect(parseStrictIntFlag('200', { flag: '--cycles', min: 1, max: 200 })).toBe(200);
    expect(parseStrictIntFlag('38', { flag: '--decimals', min: 0, max: 38 })).toBe(38);
    expect(parseStrictIntFlag('20', { flag: '--concurrency', min: 1, max: 20 })).toBe(20);
  });

  it('rejects trailing junk, decimals, signs other than "-", and exponents for every flag', () => {
    const badValues = ['3abc', '1.9', '1.5', '+3', '3.0', '1e3', '', ' 3', '3 ', '0x10', '--3'];
    for (const config of FLAG_CONFIGS) {
      for (const value of badValues) {
        expect(
          () => parseStrictIntFlag(value, config),
          `${config.flag} should reject ${JSON.stringify(value)}`,
        ).toThrow(new RegExp(`${config.flag.replace('-', '\\-')} must be`));
      }
    }
  });

  it('rejects values beyond the safe-integer range instead of rounding them', () => {
    expect(() =>
      parseStrictIntFlag('9007199254740993', { flag: '--cycle', min: 0 }),
    ).toThrow(/--cycle must be a non-negative integer, received "9007199254740993"/);
    expect(() =>
      parseStrictIntFlag('9999999999999999999999999999', { flag: '--max-prs', min: 1 }),
    ).toThrow(/--max-prs must be a positive integer/);
  });

  it('enforces each flag range with the established error wording', () => {
    expect(() => parseStrictIntFlag('-1', { flag: '--cycle', min: 0 })).toThrow(
      /--cycle must be a non-negative integer/,
    );
    expect(() => parseStrictIntFlag('0', { flag: '--cycles', min: 1, max: 200 })).toThrow(
      /--cycles must be an integer between 1 and 200/,
    );
    expect(() => parseStrictIntFlag('201', { flag: '--cycles', min: 1, max: 200 })).toThrow(
      /between 1 and 200/,
    );
    expect(() => parseStrictIntFlag('0', { flag: '--max-prs', min: 1 })).toThrow(
      /--max-prs must be a positive integer/,
    );
    expect(() => parseStrictIntFlag('-1', { flag: '--decimals', min: 0, max: 38 })).toThrow(
      /--decimals must be an integer between 0 and 38/,
    );
    expect(() => parseStrictIntFlag('39', { flag: '--decimals', min: 0, max: 38 })).toThrow(
      /between 0 and 38/,
    );
    expect(() => parseStrictIntFlag('21', { flag: '--concurrency', min: 1, max: 20 })).toThrow(
      /--concurrency must be an integer between 1 and 20/,
    );
  });
});
