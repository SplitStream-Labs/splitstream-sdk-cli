import { describe, expect, it } from 'vitest';

import { SPLITSTREAM_CONTRACT_ERRORS, SplitStreamError, splitstreamErrorName } from '../src/index.js';

const EXPECTED: Record<number, string> = {
  1: 'NotInitialized',
  2: 'AlreadyInitialized',
  3: 'Unauthorized',
  4: 'CycleAlreadyPosted',
  5: 'CycleNotFound',
  6: 'AlreadyClaimed',
  7: 'InvalidProof',
  8: 'InsufficientBalance',
  9: 'InvalidShareTotal',
  10: 'SweepNotReady',
  11: 'NoSweepPending',
  12: 'InvalidAmount',
  13: 'ClaimsNotYetOpen',
  14: 'ChallengeWindowClosed',
  15: 'RootAlreadyReplaced',
  16: 'ClaimsAlreadyStarted',
  17: 'NoVestingSchedule',
  18: 'InsufficientFreeFunds',
  19: 'CycleTotalExceeded',
};

describe('SPLITSTREAM_CONTRACT_ERRORS', () => {
  it('defines the contiguous 1..19 ABI error table with exact names', () => {
    expect(Object.keys(SPLITSTREAM_CONTRACT_ERRORS).map(Number).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 19 }, (_, i) => i + 1),
    );
    expect(SPLITSTREAM_CONTRACT_ERRORS).toEqual(EXPECTED);
  });

  it('maps every code to a unique name', () => {
    const names = Object.values(SPLITSTREAM_CONTRACT_ERRORS);
    expect(new Set(names).size).toBe(names.length);
  });

  it('resolves names and marks unknown codes clearly', () => {
    for (const [code, name] of Object.entries(EXPECTED)) {
      expect(splitstreamErrorName(Number(code))).toBe(name);
    }
    expect(splitstreamErrorName(0)).toBe('UnknownSplitStreamError(0)');
    expect(splitstreamErrorName(20)).toBe('UnknownSplitStreamError(20)');
  });

  it('keeps the mapping frozen', () => {
    expect(Object.isFrozen(SPLITSTREAM_CONTRACT_ERRORS)).toBe(true);
    expect(() => {
      (SPLITSTREAM_CONTRACT_ERRORS as Record<number, string>)[99] = 'Nope';
    }).toThrow(TypeError);
  });

  it('SplitStreamError carries the mapped code name', () => {
    const err = new SplitStreamError('boom', { code: 7 });
    expect(err.code).toBe(7);
    expect(err.codeName).toBe('InvalidProof');
  });
});
