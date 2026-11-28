import { Networks } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { SplitStreamClient } from '../src/index.js';

/**
 * Live Testnet smoke test for the deployed vault ABI.
 *
 * It is gated so `npm test` never needs the network: it only runs when
 * `SPLITSTREAM_TESTNET_E2E=1` is set. Reads are free simulations, so no secret
 * key is involved and nothing is submitted.
 *
 *     SPLITSTREAM_TESTNET_E2E=1 npm test -w @splitstream/sdk
 *
 * `SPLITSTREAM_TOKEN_CONTRACT_ID` is optional; the token-dependent assertions
 * only run when it is set.
 */
const ENABLED = process.env.SPLITSTREAM_TESTNET_E2E === '1';

const RPC_URL = process.env.SPLITSTREAM_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const VAULT_ID =
  process.env.SPLITSTREAM_VAULT_CONTRACT_ID ??
  'CB456KGXH4233BHW5BUEJMN6OJ4ZMWMPP3OXJU5HVQ2T2F7A7XHWLTAT';
const TOKEN_ID = process.env.SPLITSTREAM_TOKEN_CONTRACT_ID;

const HEX_ROOT = /^[0-9a-f]{64}$/;

describe.skipIf(!ENABLED)('live Testnet vault reads', () => {
  const client = new SplitStreamClient({
    rpcUrl: RPC_URL,
    networkPassphrase: process.env.SPLITSTREAM_NETWORK_PASSPHRASE ?? Networks.TESTNET,
    vaultContractId: VAULT_ID,
    tokenContractId: TOKEN_ID ?? VAULT_ID,
    pollTimeoutMs: 30_000,
  });

  it('decodes get_cycle_info for the first cycle', async () => {
    const info = await client.getCycleInfo(0);
    if (info === null) return;
    expect(info.cycleId).toBe(0);
    expect(info.root).toMatch(HEX_ROOT);
    expect(info.totalAmount).toBeGreaterThanOrEqual(0n);
    expect(info.postedAt).toBeGreaterThan(0n);
    // The alias the SDK kept for compatibility reads the same record.
    await expect(client.getCycleRoot(0)).resolves.toBe(info.root);
  });

  it('reads the liability entrypoints the vault exposes', async () => {
    const [credited, vesting, available] = await Promise.all([
      client.getTotalCredited(),
      client.getVestingReserved(),
      client.getAvailableFunds(),
    ]);
    expect(credited).toBeGreaterThanOrEqual(0n);
    expect(vesting).toBeGreaterThanOrEqual(0n);
    expect(available).toBeGreaterThanOrEqual(0n);
  });

  it.skipIf(!TOKEN_ID)('reads the token and reconciles on-hand funds with liabilities', async () => {
    const [decimals, onHand, credited, vesting, available] = await Promise.all([
      client.getTokenDecimals(),
      client.getReserveBalance(),
      client.getTotalCredited(),
      client.getVestingReserved(),
      client.getAvailableFunds(),
    ]);
    expect(decimals).toBeGreaterThanOrEqual(0);
    expect(decimals).toBeLessThanOrEqual(38);
    // `balance = credited + vesting + free funds`, as the vault computes it.
    expect(onHand).toBe(credited + vesting + available);
  });
});
