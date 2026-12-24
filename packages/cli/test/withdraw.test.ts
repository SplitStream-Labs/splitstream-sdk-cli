import { Account, Asset, BASE_FEE, Networks, Operation, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerWithdrawCommand, runWithdraw, type WithdrawFlags } from '../src/commands/withdraw.js';
import * as wallet from '../src/wallet.js';
import { ADDRESS_A, ADDRESS_STRANGER, KEYPAIR_A, SECRET_A, TOKEN_ID, VAULT_ID } from './fixtures.js';

const HASH = 'ab'.repeat(32);
const flags: WithdrawFlags = {
  wallet: 'local', yes: true,
  rpcUrl: 'https://soroban-testnet.stellar.org', networkPassphrase: Networks.TESTNET,
  vault: VAULT_ID, token: TOKEN_ID,
};
let output: string;

function fakeClient(balance = 50_000_000n) {
  return {
    getBalance: vi.fn(async (_address: string) => balance),
    getTokenDecimals: vi.fn(async () => 7),
    buildWithdrawTx: vi.fn(async (address: string) => new TransactionBuilder(new Account(address, '1'), {
      fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
    }).addOperation(Operation.payment({ destination: address, asset: Asset.native(), amount: '1' }))
      .setTimeout(30).build()),
    submitSigned: vi.fn(async (_xdr: string) => ({ hash: HASH, status: 'SUCCESS' as const })),
  };
}

beforeEach(() => {
  output = '';
  vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', SECRET_A);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    output += String(chunk); return true;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('runWithdraw', () => {
  it('withdraws an already credited balance with one real signature and no manifest or cycle', async () => {
    const client = fakeClient();
    const confirm = vi.fn(async () => false);
    const selectWallet = vi.fn(async () => 'hardware' as const);
    await runWithdraw({ ...flags, wallet: undefined }, { client, confirm, selectWallet });
    expect(confirm).not.toHaveBeenCalled();
    expect(selectWallet).not.toHaveBeenCalled();
    expect(client.getBalance).toHaveBeenCalledWith(ADDRESS_A);
    expect(client.getTokenDecimals).toHaveBeenCalledOnce();
    expect(client.buildWithdrawTx).toHaveBeenCalledExactlyOnceWith(ADDRESS_A);
    expect(client.submitSigned).toHaveBeenCalledOnce();
    const signed = new Transaction(client.submitSigned.mock.calls[0]![0], Networks.TESTNET);
    expect(signed.signatures).toHaveLength(1);
    expect(KEYPAIR_A.verify(signed.hash(), signed.signatures[0]!.signature.toBytes())).toBe(true);
    expect(output).toContain('5 tokens');
    expect(output).toContain(`https://stellar.expert/explorer/testnet/tx/${HASH}`);
    expect(output).not.toContain(SECRET_A);
  });

  it('stops without signing, prompting or building when the credited balance is zero', async () => {
    const client = fakeClient(0n);
    const confirm = vi.fn(async () => true);
    const resolve = vi.spyOn(wallet, 'resolveSigner');
    await runWithdraw({ ...flags, contributor: ADDRESS_A }, { client, confirm });
    expect(client.getTokenDecimals).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(client.buildWithdrawTx).not.toHaveBeenCalled();
    expect(client.submitSigned).not.toHaveBeenCalled();
    expect(output).toContain('No credited balance');
  });

  it('aborts before obtaining a signer or building when confirmation is declined', async () => {
    const client = fakeClient();
    const confirm = vi.fn(async () => false);
    const resolve = vi.spyOn(wallet, 'resolveSigner');
    await runWithdraw({ ...flags, yes: false, contributor: ADDRESS_A }, { client, confirm });
    expect(confirm).toHaveBeenCalledWith('Sign and submit withdraw for 5 tokens?', true);
    expect(resolve).not.toHaveBeenCalled();
    expect(client.buildWithdrawTx).not.toHaveBeenCalled();
    expect(client.submitSigned).not.toHaveBeenCalled();
  });

  it('uses runtime decimals and keeps large balances exact', async () => {
    const client = fakeClient(9_007_199_254_740_993_123n);
    client.getTokenDecimals.mockResolvedValue(3);
    await runWithdraw(flags, { client });
    expect(output).toContain('9007199254740993.123 tokens');
  });

  it('refuses a local key that does not own the explicit contributor', async () => {
    const client = fakeClient();
    await expect(runWithdraw({ ...flags, contributor: ADDRESS_STRANGER }, { client }))
      .rejects.toThrow(/only sign for its own account/);
    expect(client.buildWithdrawTx).not.toHaveBeenCalled();
    expect(client.submitSigned).not.toHaveBeenCalled();
  });

  it('keeps local mainnet signing blocked before a transaction is built', async () => {
    const client = fakeClient();
    await expect(runWithdraw({ ...flags, contributor: ADDRESS_A, networkPassphrase: Networks.PUBLIC }, { client }))
      .rejects.toThrow(/refusing to sign for a non-test network/);
    expect(client.buildWithdrawTx).not.toHaveBeenCalled();
    expect(client.submitSigned).not.toHaveBeenCalled();
  });

  it('derives the hardware contributor even when a local key is configured', async () => {
    const client = fakeClient();
    const read = vi.spyOn(wallet, 'readLedgerPublicKey').mockResolvedValue(ADDRESS_A);
    const local = wallet.createLocalSigner(SECRET_A, Networks.TESTNET);
    const resolve = vi.spyOn(wallet, 'resolveSigner').mockResolvedValue({ ...local, kind: 'hardware', label: 'test Ledger' });
    await runWithdraw({ ...flags, wallet: 'hardware' }, { client });
    expect(read).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ kind: 'hardware', expectedAddress: ADDRESS_A }));
    expect(client.buildWithdrawTx).toHaveBeenCalledWith(ADDRESS_A);
    expect(client.submitSigned).toHaveBeenCalledOnce();
  });

  it('honors the interactive wallet choice', async () => {
    const client = fakeClient();
    const selectWallet = vi.fn(async () => 'local' as const);
    await runWithdraw({ ...flags, wallet: undefined, yes: false }, {
      client, selectWallet, confirm: async () => true,
    });
    expect(selectWallet).toHaveBeenCalledOnce();
    expect(client.submitSigned).toHaveBeenCalledOnce();
  });

  it.each(['@ada', '', 'not-an-address'])('rejects invalid contributor %j before any RPC read', async (contributor) => {
    const client = fakeClient();
    await expect(runWithdraw({ ...flags, contributor }, { client })).rejects.toThrow(/Stellar account address/);
    expect(client.getBalance).not.toHaveBeenCalled();
  });

  it('rejects an unknown wallet before any RPC read', async () => {
    const client = fakeClient();
    await expect(runWithdraw({ ...flags, wallet: 'browser' }, { client })).rejects.toThrow(/local.*hardware/);
    expect(client.getBalance).not.toHaveBeenCalled();
  });

  it('requires a local testnet key when no contributor or hardware wallet is supplied', async () => {
    vi.stubEnv('SPLITSTREAM_DEV_SECRET_KEY', '');
    const client = fakeClient();
    await expect(runWithdraw(flags, { client })).rejects.toThrow(/SPLITSTREAM_DEV_SECRET_KEY/);
    expect(client.getBalance).not.toHaveBeenCalled();
  });

  it('propagates balance read failures without signing or submitting', async () => {
    const client = fakeClient();
    client.getBalance.mockRejectedValue(new Error('RPC unavailable'));
    await expect(runWithdraw(flags, { client })).rejects.toThrow('RPC unavailable');
    expect(client.buildWithdrawTx).not.toHaveBeenCalled();
    expect(client.submitSigned).not.toHaveBeenCalled();
  });

  it('propagates build failures without submitting', async () => {
    const client = fakeClient();
    client.buildWithdrawTx.mockRejectedValue(new Error('simulation failed'));
    await expect(runWithdraw(flags, { client })).rejects.toThrow('simulation failed');
    expect(client.submitSigned).not.toHaveBeenCalled();
    expect(output).not.toContain('withdraw succeeded');
  });

  it('does not retry or report success after submission fails', async () => {
    const client = fakeClient();
    client.submitSigned.mockRejectedValue(new Error('submission failed'));
    await expect(runWithdraw(flags, { client })).rejects.toThrow('submission failed');
    expect(client.submitSigned).toHaveBeenCalledOnce();
    expect(output).not.toContain('withdraw succeeded');
  });

  it('registers a standalone command without requiring a cycle or manifest', () => {
    const program = new Command();
    registerWithdrawCommand(program);
    const command = program.commands[0]!;
    command.parseOptions(['--contributor', ADDRESS_A, '--wallet', 'hardware', '-y', '--rpc-url', 'http://rpc']);
    expect(command.name()).toBe('withdraw');
    expect(command.opts()).toMatchObject({ contributor: ADDRESS_A, wallet: 'hardware', yes: true, rpcUrl: 'http://rpc' });
    expect(command.options.some((option) => option.mandatory)).toBe(false);
  });
});
