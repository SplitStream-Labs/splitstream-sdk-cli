import {
  CLAIM_CLOCK_SKEW_TOLERANCE_SECS,
  isClaimWindowOpen,
  type CycleInfo,
  type SplitStreamClient,
} from '@splitstream/sdk';

/**
 * The clock used for claim-window checks.
 *
 * Prefers the latest ledger close time from Soroban RPC. Falls back to the
 * local clock with {@link CLAIM_CLOCK_SKEW_TOLERANCE_SECS} of safety margin,
 * so a fast local clock cannot submit before the challenge window closes.
 */
export interface ClaimWindowClock {
  readonly nowSeconds: bigint;
  readonly skewToleranceSeconds: bigint;
  readonly source: 'ledger' | 'local';
}

export async function resolveClaimWindowClock(
  client: Pick<SplitStreamClient, 'getLedgerCloseTimeSeconds'> | Partial<SplitStreamClient>,
): Promise<ClaimWindowClock> {
  const candidate = client as Partial<SplitStreamClient>;
  if (typeof candidate.getLedgerCloseTimeSeconds === 'function') {
    try {
      return {
        nowSeconds: await candidate.getLedgerCloseTimeSeconds(),
        skewToleranceSeconds: 0n,
        source: 'ledger',
      };
    } catch {
      // Fall through to the local clock with the documented tolerance.
    }
  }
  return {
    nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
    skewToleranceSeconds: CLAIM_CLOCK_SKEW_TOLERANCE_SECS,
    source: 'local',
  };
}

export function localClaimWindowClock(): ClaimWindowClock {
  return {
    nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
    skewToleranceSeconds: CLAIM_CLOCK_SKEW_TOLERANCE_SECS,
    source: 'local',
  };
}

export function isClaimWindowOpenWithClock(info: CycleInfo, clock: ClaimWindowClock): boolean {
  return isClaimWindowOpen(info, clock.nowSeconds, clock.skewToleranceSeconds);
}
