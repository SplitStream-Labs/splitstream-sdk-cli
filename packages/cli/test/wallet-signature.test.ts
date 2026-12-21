import { Account, Asset, BASE_FEE, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { createHardwareSigner, DEFAULT_LEDGER_PATH } from '../src/wallet.js';
import { ADDRESS_A, ADDRESS_B, KEYPAIR_A, KEYPAIR_B } from './fixtures.js';

function unsigned(sequence = '1') {
  return new TransactionBuilder(new Account(ADDRESS_A, sequence), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: ADDRESS_B, asset: Asset.native(), amount: '1' }))
    .setTimeout(30).build();
}

function connection(signature: Uint8Array) {
  const close = vi.fn(async () => {});
  const signTransaction = vi.fn(async () => ({ signature: Buffer.from(signature).toString('hex') }));
  const connect = async () => ({
    transport: { close },
    app: {
      getPublicKey: async () => ({ publicKey: Buffer.from(KEYPAIR_A.rawPublicKey()).toString('hex') }),
      signTransaction,
    },
  });
  return { connect, close, signTransaction };
}

describe('Ledger signature verification', () => {
  it('accepts a real Ed25519 signature for the expected public key and signature-base hash', async () => {
    const transaction = unsigned();
    const device = connection(KEYPAIR_A.sign(transaction.hash()));
    const signer = await createHardwareSigner(ADDRESS_A, DEFAULT_LEDGER_PATH, device.connect);
    const signed = await signer.sign(transaction);
    const decoded = TransactionBuilder.fromXDR(signed, Networks.TESTNET);
    expect(decoded.signatures).toHaveLength(1);
    expect(KEYPAIR_A.verify(decoded.hash(), decoded.signatures[0]!.signature)).toBe(true);
    expect(device.signTransaction).toHaveBeenCalledWith(DEFAULT_LEDGER_PATH, transaction.signatureBase());
    expect(device.close).toHaveBeenCalledOnce();
  });

  it.each(['wrong key', 'other transaction', 'corrupted bytes'] as const)('rejects %s before attaching a signature and closes transport', async (kind) => {
    const transaction = unsigned();
    let signature = KEYPAIR_A.sign(transaction.hash());
    if (kind === 'wrong key') signature = KEYPAIR_B.sign(transaction.hash());
    else if (kind === 'other transaction') signature = KEYPAIR_A.sign(unsigned('2').hash());
    else { signature = Uint8Array.from(signature); signature[0] = (signature[0] ?? 0) ^ 1; }
    const device = connection(signature);
    const signer = await createHardwareSigner(ADDRESS_A, DEFAULT_LEDGER_PATH, device.connect);
    await expect(signer.sign(transaction)).rejects.toThrow('does not match the expected public key and transaction');
    expect(transaction.signatures).toHaveLength(0);
    expect(device.close).toHaveBeenCalledOnce();
  });
});
