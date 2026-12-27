/**
 * Strict parsing for integer CLI flags.
 *
 * `Number.parseInt` is not safe for user input: it accepts trailing junk
 * (`"3abc"` becomes 3) and truncates decimals (`"1.9"` becomes 1), so a typo
 * silently runs a different command than the one requested. Every integer
 * flag therefore goes through {@link parseStrictIntFlag}, which requires the
 * whole string to be an optionally-negated run of digits, a safe integer, and
 * within the flag's range. In particular `+3`, `3.0`, `1e3`, surrounding
 * whitespace, and values beyond `Number.MAX_SAFE_INTEGER` are all rejected.
 * (`"007"` is accepted: it is unambiguously 7.)
 */

export interface StrictIntFlagOptions {
  /** Flag name as shown to the user, e.g. `"--cycle"`. */
  readonly flag: string;
  /** Smallest accepted value, inclusive. */
  readonly min?: number;
  /** Largest accepted value, inclusive. */
  readonly max?: number;
}

function requirementText(options: StrictIntFlagOptions): string {
  const { min, max } = options;
  if (min !== undefined && max !== undefined) return `an integer between ${min} and ${max}`;
  if (min === 0) return 'a non-negative integer';
  if (min === 1) return 'a positive integer';
  if (min !== undefined) return `an integer of at least ${min}`;
  if (max !== undefined) return `an integer of at most ${max}`;
  return 'an integer';
}

/**
 * Parses `value` as a strict integer flag value.
 *
 * Returns `undefined` when the flag was not supplied, so callers can apply
 * their own default; throws a user-facing error naming the flag, the accepted
 * shape/range, and the received value otherwise.
 */
export function parseStrictIntFlag(
  value: string | undefined,
  options: StrictIntFlagOptions,
): number | undefined {
  if (value === undefined) return undefined;

  const fail = (): never => {
    throw new Error(
      `${options.flag} must be ${requirementText(options)}, received "${value}"`,
    );
  };

  if (!/^-?\d+$/.test(value)) fail();

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) fail();
  if (options.min !== undefined && parsed < options.min) fail();
  if (options.max !== undefined && parsed > options.max) fail();

  // Normalise "-0" to 0 so range checks and equality behave unsurprisingly.
  return parsed === 0 ? 0 : parsed;
}
