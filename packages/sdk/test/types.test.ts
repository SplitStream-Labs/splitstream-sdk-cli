import { describe, expect, it } from 'vitest';

import {
  ManifestParseError,
  findManifestEntry,
  isValidContractId,
  isValidStellarAddress,
  parseManifest,
  parseVesting,
} from '../src/index.js';
import { ADDRESS_A, ADDRESS_B, ENTRIES, GOLDEN } from './fixtures.js';

const RAW = {
  cycleId: 7,
  generatedAt: '2026-09-01T00:00:00.000Z',
  poolAmount: '40000000',
  totalIssuesClosed: 40,
  dustRemainder: '12',
  merkleRoot: GOLDEN.root3,
  entries: ENTRIES.map((entry) => ({
    github: entry.github,
    stellar: entry.stellar,
    issuesClosed: entry.issuesClosed,
    amount: entry.amount.toString(),
  })),
};

describe('parseManifest', () => {
  it('parses the canonical shape and converts amounts to bigint', () => {
    const manifest = parseManifest(RAW);
    expect(manifest.cycleId).toBe(7);
    expect(typeof manifest.poolAmount).toBe('bigint');
    expect(manifest.poolAmount).toBe(40_000_000n);
    expect(manifest.dustRemainder).toBe(12n);
    expect(manifest.totalIssuesClosed).toBe(40);
    expect(manifest.entries[0]?.amount).toBe(10_000_000n);
    expect(manifest.entries[0]?.issuesClosed).toBe(10);
    expect(manifest.entries[0]?.stellar).toBe(ADDRESS_A);
    expect(manifest.merkleRoot).toBe(GOLDEN.root3);
  });

  it('reads merkleRoot as the canonical field and root only as an alias', () => {
    // If both are present, the field splitstream-actions actually writes wins.
    const manifest = parseManifest({ ...RAW, merkleRoot: GOLDEN.root3, root: 'ff'.repeat(32) });
    expect(manifest.merkleRoot).toBe(GOLDEN.root3);

    const aliasOnly = parseManifest({ ...RAW, merkleRoot: undefined, root: GOLDEN.root3.toUpperCase() });
    // Roots are normalized to lowercase so hex comparison is case-insensitive.
    expect(aliasOnly.merkleRoot).toBe(GOLDEN.root3);
  });

  it('makes merkleRoot required even when the legacy root alias is absent', () => {
    expect(() => parseManifest({ ...RAW, merkleRoot: undefined })).toThrow(/merkleRoot/);
  });

  it('derives totalIssuesClosed from the entries when it is absent', () => {
    const manifest = parseManifest({ ...RAW, totalIssuesClosed: undefined });
    expect(manifest.totalIssuesClosed).toBe(40);
  });

  it('defaults dustRemainder to zero when absent', () => {
    const manifest = parseManifest({ ...RAW, dustRemainder: undefined });
    expect(manifest.dustRemainder).toBe(0n);
  });

  it('rejects the invented field names this repo used to read', () => {
    expect(() => parseManifest({ ...RAW, entries: undefined })).toThrow(/entries/);
    expect(() =>
      parseManifest({
        ...RAW,
        entries: [{ github: 'ada', address: ADDRESS_A, points: 1, amount: '1' }],
      }),
    ).toThrow(/stellar/);
  });

  it('rejects a numeric amount outside the safe integer range', () => {
    expect(() =>
      parseManifest({
        ...RAW,
        entries: [{ github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount: 9007199254740993 }],
      }),
    ).toThrow(ManifestParseError);
  });

  it('rejects a non-integer string amount', () => {
    expect(() =>
      parseManifest({
        ...RAW,
        entries: [{ github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount: '1.5' }],
      }),
    ).toThrow(/integer string/);
  });

  it('rejects invalid Stellar addresses', () => {
    expect(() =>
      parseManifest({
        ...RAW,
        entries: [{ github: 'ada', stellar: 'nope', issuesClosed: 1, amount: '1' }],
      }),
    ).toThrow(/not a valid Stellar account/);
  });

  it('rejects duplicate contributor addresses', () => {
    expect(() =>
      parseManifest({
        ...RAW,
        entries: [
          { github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount: '1' },
          { github: 'grace', stellar: ADDRESS_A, issuesClosed: 2, amount: '2' },
        ],
      }),
    ).toThrow(/duplicate contributor addresses/);
  });

  it('rejects a missing required field', () => {
    expect(() => parseManifest({ ...RAW, cycleId: undefined })).toThrow(/cycleId/);
    expect(() => parseManifest('not an object')).toThrow(/must be a JSON object/);
  });
});

describe('findManifestEntry', () => {
  it('matches by Stellar address, including surrounding whitespace', () => {
    const manifest = parseManifest(RAW);
    expect(findManifestEntry(manifest, ADDRESS_B)).toEqual(manifest.entries[1]);
    expect(findManifestEntry(manifest, `  ${ADDRESS_B}  `)).toEqual(manifest.entries[1]);
  });

  it('matches by exact-case and mixed-case GitHub handle, with or without @', () => {
    const manifest = parseManifest(RAW);
    expect(findManifestEntry(manifest, 'grace')).toEqual(manifest.entries[1]);
    expect(findManifestEntry(manifest, 'GrAcE')).toEqual(manifest.entries[1]);
    expect(findManifestEntry(manifest, '@grace')).toEqual(manifest.entries[1]);
    expect(findManifestEntry(manifest, '@GrAcE')).toEqual(manifest.entries[1]);
  });

  it('trims surrounding whitespace on handles and returns undefined for blank/unknown identifiers', () => {
    const manifest = parseManifest(RAW);
    expect(findManifestEntry(manifest, '  grace  ')).toEqual(manifest.entries[1]);
    expect(findManifestEntry(manifest, '  @GrAcE  ')).toEqual(manifest.entries[1]);
    expect(findManifestEntry(manifest, 'nobody')).toBeUndefined();
    expect(findManifestEntry(manifest, '')).toBeUndefined();
    expect(findManifestEntry(manifest, '   ')).toBeUndefined();
    expect(findManifestEntry(manifest, '@')).toBeUndefined();
  });

  it('returns the first matching entry when duplicate handles exist', () => {
    const manifest = parseManifest({
      ...RAW,
      entries: [
        { github: 'ada', stellar: ADDRESS_A, issuesClosed: 1, amount: '10' },
        { github: 'Ada', stellar: ADDRESS_B, issuesClosed: 2, amount: '20' },
      ],
    });
    expect(findManifestEntry(manifest, 'ada')).toEqual(manifest.entries[0]);
    expect(findManifestEntry(manifest, '@ADA')).toEqual(manifest.entries[0]);
  });
});

describe('parseVesting', () => {
  it('returns null for a missing schedule', () => {
    expect(parseVesting(null)).toBeNull();
    expect(parseVesting(undefined)).toBeNull();
    expect(parseVesting(false)).toBeNull();
  });

  it('parses the snake_case struct shape returned by Soroban', () => {
    expect(
      parseVesting({
        total: 1_000_000n,
        claimed: 250_000n,
        start_ledger: 100,
        duration_ledgers: 17280,
      }),
    ).toEqual({ total: 1_000_000n, claimed: 250_000n, startLedger: 100, durationLedgers: 17280 });
  });

  it('parses the camelCase struct shape', () => {
    expect(
      parseVesting({ totalAmount: 10n, claimedAmount: 0n, startLedger: 5, durationLedgers: 9 }),
    ).toEqual({ total: 10n, claimed: 0n, startLedger: 5, durationLedgers: 9 });
  });

  it('parses a positional tuple', () => {
    expect(parseVesting([100n, 25n, 7, 1000])).toEqual({
      total: 100n,
      claimed: 25n,
      startLedger: 7,
      durationLedgers: 1000,
    });
  });

  it('parses a Map as Soroban sometimes returns', () => {
    const map = new Map<string, unknown>([
      ['total', 5n],
      ['claimed', 1n],
      ['start_ledger', 2],
      ['duration_ledgers', 3],
    ]);
    expect(parseVesting(map)).toEqual({ total: 5n, claimed: 1n, startLedger: 2, durationLedgers: 3 });
  });

  it('preserves bigint amounts above the safe integer range', () => {
    const total = 10_000_000_000_000_000_000n;
    const claimed = 9_007_199_254_740_993n;
    expect(
      parseVesting({ total, claimed, start_ledger: 100, duration_ledgers: 17280 }),
    ).toEqual({ total, claimed, startLedger: 100, durationLedgers: 17280 });
    expect(parseVesting([total, claimed, 100, 17280])).toEqual({
      total,
      claimed,
      startLedger: 100,
      durationLedgers: 17280,
    });
  });

  it.each<{ label: string; input: unknown; message: RegExp }>([
    {
      label: 'negative total in object',
      input: { total: -1n, claimed: 0n, startLedger: 0, durationLedgers: 10 },
      message: /vesting\.total must be non-negative/,
    },
    {
      label: 'negative claimed in tuple',
      input: [100n, -5n, 0, 10],
      message: /vesting\.claimed must be non-negative/,
    },
    {
      label: 'negative startLedger',
      input: { total: 100n, claimed: 0n, startLedger: -1, durationLedgers: 10 },
      message: /vesting\.startLedger must be non-negative/,
    },
    {
      label: 'negative durationLedgers',
      input: { total: 100n, claimed: 0n, startLedger: 0, durationLedgers: -10 },
      message: /vesting\.durationLedgers must be non-negative/,
    },
    {
      label: 'claimed exceeds total in object',
      input: { total: 100n, claimed: 101n, startLedger: 0, durationLedgers: 10 },
      message: /vesting\.claimed cannot exceed vesting\.total/,
    },
    {
      label: 'claimed exceeds total above safe integer range in tuple',
      input: [9_007_199_254_740_993n, 9_007_199_254_740_994n, 0, 10],
      message: /vesting\.claimed cannot exceed vesting\.total/,
    },
    {
      label: 'missing tuple elements (3 elements)',
      input: [100n, 0n, 1],
      message: /3-element tuple; expected 4 elements/,
    },
    {
      label: 'extra tuple elements (5 elements)',
      input: [100n, 0n, 1, 10, 'extra'],
      message: /5-element tuple; expected 4 elements/,
    },
    {
      label: 'partial object missing durationLedgers',
      input: { total: 100n, claimed: 0n, startLedger: 1 },
      message: /partial schedule missing durationLedgers/,
    },
    {
      label: 'partial object with only durationLedgers',
      input: { durationLedgers: 10 },
      message: /partial schedule missing total, claimed, startLedger/,
    },
    {
      label: 'non-integer float durationLedgers',
      input: { total: 100n, claimed: 0n, startLedger: 1, durationLedgers: 1.5 },
      message: /vesting\.durationLedgers must be an integer/,
    },
    {
      label: 'non-integer string durationLedgers',
      input: [100n, 0n, 1, '1.5'],
      message: /vesting\.durationLedgers must be an integer/,
    },
    {
      label: 'NaN durationLedgers',
      input: { total: 100n, claimed: 0n, startLedger: 1, durationLedgers: Number.NaN },
      message: /vesting\.durationLedgers must be an integer/,
    },
    {
      label: 'unsafe integer number amount',
      input: { total: 9_007_199_254_740_993, claimed: 0n, startLedger: 1, durationLedgers: 10 },
      message: /exceeds the safe integer range/,
    },
  ])('rejects $label', ({ input, message }) => {
    expect(() => parseVesting(input)).toThrowError(ManifestParseError);
    expect(() => parseVesting(input)).toThrowError(message);
  });
});

describe('address validators', () => {
  it('validates Stellar account addresses', () => {
    expect(isValidStellarAddress(ADDRESS_A)).toBe(true);
    expect(isValidStellarAddress('not-an-address')).toBe(false);
  });

  it('validates contract ids', () => {
    expect(isValidContractId('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC')).toBe(true);
    expect(isValidContractId(ADDRESS_A)).toBe(false);
  });
});
