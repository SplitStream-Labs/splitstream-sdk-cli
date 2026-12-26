import { describe, expect, it } from 'vitest';

import {
  CLAIM_CHALLENGE_WINDOW_SECS,
  CLAIM_CLOCK_SKEW_TOLERANCE_SECS,
  ManifestParseError,
  findManifestEntry,
  isClaimWindowOpen,
  isValidContractId,
  isValidRpcUrl,
  isValidStellarAddress,
  parseCycleInfo,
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

  it('preserves a cycle id above Number.MAX_SAFE_INTEGER exactly', () => {
    const manifest = parseManifest({ ...RAW, cycleId: '18446744073709551615' });
    expect(manifest.cycleId).toBe(18_446_744_073_709_551_615n);

    const small = parseManifest({ ...RAW, cycleId: '42' });
    expect(small.cycleId).toBe(42);
    expect(typeof small.cycleId).toBe('number');
  });

  it('rejects cycle ids that would lose precision or exceed u64', () => {
    expect(() => parseManifest({ ...RAW, cycleId: Number.MAX_SAFE_INTEGER + 1 })).toThrow(
      /safe integer/,
    );
    expect(() => parseManifest({ ...RAW, cycleId: '18446744073709551616' })).toThrow(/u64/);
    expect(() => parseManifest({ ...RAW, cycleId: -1 })).toThrow(/negative/);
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

describe('parseCycleInfo', () => {
  const VALID_ROOT_BYTES = new Uint8Array(32).fill(0xab);
  const VALID_ROOT_HEX = 'ab'.repeat(32);

  function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      root: VALID_ROOT_BYTES,
      total_amount: 5_000_000_000n,
      posted_at: 1_700_000_000n,
      claims_started: false,
      replaced: false,
      ...overrides,
    };
  }

  it('returns null for null and undefined (unposted cycle)', () => {
    expect(parseCycleInfo(null, 3)).toBeNull();
    expect(parseCycleInfo(undefined, 3)).toBeNull();
  });

  it('preserves a bigint cycle id exactly', () => {
    const parsed = parseCycleInfo(validRecord(), 18_446_744_073_709_551_615n);
    expect(parsed?.cycleId).toBe(18_446_744_073_709_551_615n);
  });

  it('rejects an unsafe number cycle id', () => {
    expect(() => parseCycleInfo(validRecord(), Number.MAX_SAFE_INTEGER + 1)).toThrow(
      /safe integer/,
    );
  });

  it('parses a Map with snake_case keys and Uint8Array root', () => {
    const map = new Map<string, unknown>([
      ['root', VALID_ROOT_BYTES],
      ['total_amount', 5_000_000_000n],
      ['posted_at', 1_700_000_000n],
      ['claims_started', true],
      ['replaced', false],
    ]);

    const parsed = parseCycleInfo(map, 4);
    expect(parsed).toEqual({
      cycleId: 4,
      root: VALID_ROOT_HEX,
      totalAmount: 5_000_000_000n,
      postedAt: 1_700_000_000n,
      claimsStarted: true,
      replaced: false,
      claimsOpenAt: 1_700_000_000n + CLAIM_CHALLENGE_WINDOW_SECS,
    });
    expect(isClaimWindowOpen(parsed!, 1_700_000_001n)).toBe(true);
  });

  it('parses camelCase keys, 0x-prefixed uppercase hex root, and optional omitted flags', () => {
    const parsed = parseCycleInfo(
      {
        root: `0x${VALID_ROOT_HEX.toUpperCase()}`,
        totalAmount: '123456',
        postedAt: 1_700_000_000,
      },
      9,
    );
    expect(parsed).toEqual({
      cycleId: 9,
      root: VALID_ROOT_HEX,
      totalAmount: 123_456n,
      postedAt: 1_700_000_000n,
      claimsStarted: false,
      replaced: false,
      claimsOpenAt: 1_700_000_000n + CLAIM_CHALLENGE_WINDOW_SECS,
    });
    expect(isClaimWindowOpen(parsed!, 1_700_000_001n)).toBe(false);
    expect(isClaimWindowOpen(parsed!, 1_700_086_400n)).toBe(true);
  });

  it('applies a skew tolerance conservatively before claiming the window is open', () => {
    const info = {
      cycleId: 1,
      root: VALID_ROOT_HEX,
      totalAmount: 1n,
      postedAt: 1_700_000_000n,
      claimsStarted: false,
      replaced: false,
      claimsOpenAt: 1_700_086_400n,
    };
    expect(CLAIM_CLOCK_SKEW_TOLERANCE_SECS).toBeGreaterThan(0n);
    expect(isClaimWindowOpen(info, 1_700_086_400n, 30n)).toBe(false);
    expect(isClaimWindowOpen(info, 1_700_086_429n, 30n)).toBe(false);
    expect(isClaimWindowOpen(info, 1_700_086_430n, 30n)).toBe(true);
    expect(isClaimWindowOpen({ ...info, claimsStarted: true }, 1_700_000_000n, 30n)).toBe(true);
    expect(() => isClaimWindowOpen(info, 1_700_086_430n, -1n)).toThrow(/non-negative/);
  });

  it('rejects missing required fields and names the missing field', () => {
    const missingRoot = validRecord({ root: undefined });
    const missingTotal = validRecord({ total_amount: undefined });
    const missingPostedAt = validRecord({ posted_at: undefined });

    expect(() => parseCycleInfo(missingRoot, 1)).toThrow(ManifestParseError);
    expect(() => parseCycleInfo(missingRoot, 1)).toThrow(/root/);

    expect(() => parseCycleInfo(missingTotal, 1)).toThrow(ManifestParseError);
    expect(() => parseCycleInfo(missingTotal, 1)).toThrow(/total_amount/);

    expect(() => parseCycleInfo(missingPostedAt, 1)).toThrow(ManifestParseError);
    expect(() => parseCycleInfo(missingPostedAt, 1)).toThrow(/posted_at/);
  });

  it('rejects bad root length, non-hex root, or wrong root type', () => {
    const badRoots: unknown[] = [
      new Uint8Array(16).fill(0xab),
      new Uint8Array(33).fill(0xab),
      'ab'.repeat(16),
      'ab'.repeat(33),
      'zz'.repeat(32),
      '0x' + 'gg'.repeat(32),
      12345,
      {},
    ];

    for (const root of badRoots) {
      expect(() => parseCycleInfo(validRecord({ root }), 2)).toThrow(ManifestParseError);
      expect(() => parseCycleInfo(validRecord({ root }), 2)).toThrow(/root/);
    }
  });

  it('rejects negative totalAmount and negative postedAt', () => {
    expect(() => parseCycleInfo(validRecord({ total_amount: -1n }), 2)).toThrow(ManifestParseError);
    expect(() => parseCycleInfo(validRecord({ total_amount: -1n }), 2)).toThrow(/totalAmount/);
    expect(() => parseCycleInfo(validRecord({ total_amount: '-500' }), 2)).toThrow(/totalAmount/);

    expect(() => parseCycleInfo(validRecord({ posted_at: -1n }), 2)).toThrow(ManifestParseError);
    expect(() => parseCycleInfo(validRecord({ posted_at: -1n }), 2)).toThrow(/postedAt/);
    expect(() => parseCycleInfo(validRecord({ posted_at: -10 }), 2)).toThrow(/postedAt/);
  });

  it('rejects non-integer totalAmount and postedAt', () => {
    expect(() => parseCycleInfo(validRecord({ total_amount: '12.34' }), 2)).toThrow(
      ManifestParseError,
    );
    expect(() => parseCycleInfo(validRecord({ total_amount: '12.34' }), 2)).toThrow(
      /cycle\.totalAmount/,
    );
    expect(() => parseCycleInfo(validRecord({ posted_at: 'not-a-timestamp' }), 2)).toThrow(
      ManifestParseError,
    );
    expect(() => parseCycleInfo(validRecord({ posted_at: 'not-a-timestamp' }), 2)).toThrow(
      /cycle\.postedAt/,
    );
  });

  it('rejects non-boolean flags for claimsStarted and replaced', () => {
    for (const badFlag of ['true', 'false', 1, 0, null, {}]) {
      expect(() => parseCycleInfo(validRecord({ claims_started: badFlag }), 2)).toThrow(
        ManifestParseError,
      );
      expect(() => parseCycleInfo(validRecord({ claims_started: badFlag }), 2)).toThrow(
        /cycle\.claimsStarted/,
      );

      expect(() => parseCycleInfo(validRecord({ replaced: badFlag }), 2)).toThrow(
        ManifestParseError,
      );
      expect(() => parseCycleInfo(validRecord({ replaced: badFlag }), 2)).toThrow(
        /cycle\.replaced/,
      );
    }
  });

  it('rejects unexpected primitive values and arrays', () => {
    for (const unexpected of [true, false, 0, 42, 10n, '', 'unexpected', []]) {
      expect(() => parseCycleInfo(unexpected, 2)).toThrow(ManifestParseError);
      expect(() => parseCycleInfo(unexpected, 2)).toThrow(/get_cycle_info result/);
    }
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

  it('validates RPC URLs as absolute http(s) URLs', () => {
    expect(isValidRpcUrl('https://soroban-testnet.stellar.org')).toBe(true);
    expect(isValidRpcUrl('http://localhost:8000/soroban/rpc')).toBe(true);
    expect(isValidRpcUrl('  https://rpc.example.com/  ')).toBe(true);
    expect(isValidRpcUrl('')).toBe(false);
    expect(isValidRpcUrl('not-a-url')).toBe(false);
    expect(isValidRpcUrl('/relative/path')).toBe(false);
    expect(isValidRpcUrl('ftp://soroban-testnet.stellar.org')).toBe(false);
    expect(isValidRpcUrl('ws://soroban-testnet.stellar.org')).toBe(false);
    expect(isValidRpcUrl('javascript:alert(1)')).toBe(false);
  });
});
