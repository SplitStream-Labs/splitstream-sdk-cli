import { Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import type { Transaction } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { SplitStreamClient, TOKEN_METHODS, VAULT_METHODS } from '../src/index.js';

/*
 * These maps are the SDK's view of the deployed contract ABI. Changing an
 * entry here must be a deliberate, reviewed change: a typo would otherwise only
 * surface against a live contract.
 */

describe('contract entrypoint names', () => {
  it('pins VAULT_METHODS exactly', () => {
    expect(VAULT_METHODS).toStrictEqual({
      getBalance: 'get_balance',
      getCycleInfo: 'get_cycle_info',
      hasClaimed: 'has_claimed',
      getVesting: 'get_vesting',
      getTotalCredited: 'get_total_credited',
      getVestingReserved: 'get_vesting_reserved',
      getAvailableFunds: 'get_available_funds',
      creditClaim: 'credit_claim',
      withdraw: 'withdraw',
      claimVested: 'claim_vested',
    });
  });

  it('pins TOKEN_METHODS exactly', () => {
    expect(TOKEN_METHODS).toStrictEqual({
      balance: 'balance',
      decimals: 'decimals',
      symbol: 'symbol',
    });
  });

  it('uses valid Soroban symbol names', () => {
    // Soroban function names are symbols: at most 32 chars of [a-zA-Z0-9_].
    for (const name of [...Object.values(VAULT_METHODS), ...Object.values(TOKEN_METHODS)]) {
      expect(name).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
    }
  });
});

const CONTRIBUTOR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const VAULT_ID = StrKey.encodeContract(new Uint8Array(32).fill(1));
const TOKEN_ID = StrKey.encodeContract(new Uint8Array(32).fill(2));

interface Invocation {
  contract: string;
  method: string;
}

function invocationOf(tx: Transaction): Invocation {
  const operation = tx.operations[0];
  if (operation?.type !== 'invokeHostFunction') throw new Error('unexpected operation type');
  if (operation.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('unexpected host function type');
  }
  const call = operation.func.invokeContract;
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    method: call.functionName.toString(),
  };
}

/** A client whose fake RPC records every invocation and answers with `retval`. */
function recordingClient(retval: xdr.ScVal): { subject: SplitStreamClient; calls: Invocation[] } {
  const calls: Invocation[] = [];
  const server = {
    getNetwork: async () => ({ passphrase: Networks.TESTNET, protocolVersion: '22' }),
    getAccount: async () => new Account(CONTRIBUTOR, '1'),
    simulateTransaction: async (tx: Transaction) => {
      calls.push(invocationOf(tx));
      return {
        _parsed: true,
        id: 'sim',
        latestLedger: 1,
        events: [],
        transactionData: new SorobanDataBuilder(),
        minResourceFee: '100',
        result: { auth: [], retval },
      } as unknown as rpc.Api.SimulateTransactionResponse;
    },
  } as unknown as rpc.Server;
  const subject = new SplitStreamClient({
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: Networks.TESTNET,
    vaultContractId: VAULT_ID,
    tokenContractId: TOKEN_ID,
    server,
  });
  return { subject, calls };
}

describe('client methods invoke the pinned entrypoints', () => {
  const i128 = nativeToScVal(1n, { type: 'i128' });

  const cases: Array<{
    name: string;
    run: (c: SplitStreamClient) => Promise<unknown>;
    retval: xdr.ScVal;
    expected: Invocation;
  }> = [
    { name: 'getBalance', run: (c) => c.getBalance(CONTRIBUTOR), retval: i128, expected: { contract: VAULT_ID, method: VAULT_METHODS.getBalance } },
    { name: 'getCycleInfo', run: (c) => c.getCycleInfo(1), retval: xdr.ScVal.scvVoid(), expected: { contract: VAULT_ID, method: VAULT_METHODS.getCycleInfo } },
    { name: 'getCycleRoot', run: (c) => c.getCycleRoot(1), retval: xdr.ScVal.scvVoid(), expected: { contract: VAULT_ID, method: VAULT_METHODS.getCycleInfo } },
    { name: 'hasClaimed', run: (c) => c.hasClaimed(1, CONTRIBUTOR), retval: xdr.ScVal.scvBool(false), expected: { contract: VAULT_ID, method: VAULT_METHODS.hasClaimed } },
    { name: 'getVesting', run: (c) => c.getVesting(CONTRIBUTOR), retval: xdr.ScVal.scvVoid(), expected: { contract: VAULT_ID, method: VAULT_METHODS.getVesting } },
    { name: 'getTotalCredited', run: (c) => c.getTotalCredited(), retval: i128, expected: { contract: VAULT_ID, method: VAULT_METHODS.getTotalCredited } },
    { name: 'getVestingReserved', run: (c) => c.getVestingReserved(), retval: i128, expected: { contract: VAULT_ID, method: VAULT_METHODS.getVestingReserved } },
    { name: 'getAvailableFunds', run: (c) => c.getAvailableFunds(), retval: i128, expected: { contract: VAULT_ID, method: VAULT_METHODS.getAvailableFunds } },
    { name: 'getTokenDecimals', run: (c) => c.getTokenDecimals(), retval: nativeToScVal(7, { type: 'u32' }), expected: { contract: TOKEN_ID, method: TOKEN_METHODS.decimals } },
    { name: 'getTokenSymbol', run: (c) => c.getTokenSymbol(), retval: nativeToScVal('USDC', { type: 'string' }), expected: { contract: TOKEN_ID, method: TOKEN_METHODS.symbol } },
    { name: 'getReserveBalance', run: (c) => c.getReserveBalance(), retval: i128, expected: { contract: TOKEN_ID, method: TOKEN_METHODS.balance } },
    { name: 'buildClaimTx', run: (c) => c.buildClaimTx(CONTRIBUTOR, 1, 1n, ['00'.repeat(32)]), retval: xdr.ScVal.scvVoid(), expected: { contract: VAULT_ID, method: VAULT_METHODS.creditClaim } },
    { name: 'buildWithdrawTx', run: (c) => c.buildWithdrawTx(CONTRIBUTOR), retval: xdr.ScVal.scvVoid(), expected: { contract: VAULT_ID, method: VAULT_METHODS.withdraw } },
    { name: 'buildClaimVestedTx', run: (c) => c.buildClaimVestedTx(CONTRIBUTOR), retval: xdr.ScVal.scvVoid(), expected: { contract: VAULT_ID, method: VAULT_METHODS.claimVested } },
  ];

  it.each(cases)('$name calls $expected.method', async ({ run, retval, expected }) => {
    const { subject, calls } = recordingClient(retval);
    await run(subject);
    expect(calls).toEqual([expected]);
  });

  it('covers every entrypoint in VAULT_METHODS and TOKEN_METHODS', () => {
    const used = new Set(cases.map((c) => c.expected.method));
    for (const name of [...Object.values(VAULT_METHODS), ...Object.values(TOKEN_METHODS)]) {
      expect(used).toContain(name);
    }
  });
});
