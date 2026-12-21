import { U64_MAX, type CycleId } from '@splitstream/sdk';

const MAX_SAFE_CYCLE_ID = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Parses a cycle id from a CLI flag without losing precision.
 *
 * Values above `Number.MAX_SAFE_INTEGER` come back as `bigint`; smaller ones
 * stay `number` so existing output shapes do not change.
 */
export function parseCycleIdArg(value: string, flag = '--cycle'): CycleId {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flag} must be a non-negative integer, received "${value}"`);
  }
  const parsed = BigInt(trimmed);
  if (parsed > U64_MAX) {
    throw new Error(`${flag} must fit in a u64, received "${value}"`);
  }
  return cycleIdFromBigInt(parsed);
}

/** Converts a validated cycle id to `number` when that representation is exact. */
export function cycleIdFromBigInt(value: bigint): CycleId {
  return value <= MAX_SAFE_CYCLE_ID ? Number(value) : value;
}

/** JSON-safe cycle id: a `bigint` becomes a decimal string. */
export function cycleIdToJson(value: CycleId): number | string {
  return typeof value === 'bigint' ? value.toString() : value;
}

/** Orders cycle ids without coercing large values to `number`. */
export function compareCycleIds(a: CycleId, b: CycleId): number {
  const left = BigInt(a);
  const right = BigInt(b);
  return left < right ? -1 : left > right ? 1 : 0;
}
