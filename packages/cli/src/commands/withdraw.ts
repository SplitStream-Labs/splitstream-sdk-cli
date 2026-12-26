import { SplitStreamClient, formatTokenAmount, isValidStellarAddress } from '@splitstream/sdk';
import type { Command } from 'commander';

import {
  explorerTxUrl,
  loadConfig,
  loadDevSecretKey,
  networkLabel,
  requireChainConfig,
} from '../config.js';
import { heading, note, renderTable } from '../output.js';
import { promptConfirm, promptWalletKind } from '../prompt.js';
import { createLocalSigner, readLedgerPublicKey, resolveSigner } from '../wallet.js';

export interface WithdrawFlags {
  contributor?: string;
  wallet?: string;
  yes?: boolean;
  verbose?: boolean;
  rpcUrl?: string;
  networkPassphrase?: string;
  vault?: string;
  token?: string;
}

export interface WithdrawDependencies {
  client?: Pick<SplitStreamClient, 'getBalance' | 'getTokenDecimals' | 'buildWithdrawTx' | 'submitSigned'>;
  confirm?: typeof promptConfirm;
  selectWallet?: typeof promptWalletKind;
}

/** Withdraw an existing credited balance without re-claiming a cycle. */
export async function runWithdraw(
  flags: WithdrawFlags,
  deps: WithdrawDependencies = {},
): Promise<void> {
  const config = loadConfig({
    verbose: flags.verbose === true,
    ...(flags.rpcUrl ? { rpcUrl: flags.rpcUrl } : {}),
    ...(flags.networkPassphrase ? { networkPassphrase: flags.networkPassphrase } : {}),
    ...(flags.vault ? { vaultContractId: flags.vault } : {}),
    ...(flags.token ? { tokenContractId: flags.token } : {}),
  });
  const chain = requireChainConfig(config);
  const devSecretKey = loadDevSecretKey();
  if (flags.wallet !== undefined && flags.wallet !== 'local' && flags.wallet !== 'hardware') {
    throw new Error('--wallet must be "local" or "hardware"');
  }
  if (flags.contributor !== undefined && !isValidStellarAddress(flags.contributor.trim())) {
    throw new Error('--contributor must be a Stellar account address (G...), not a GitHub handle');
  }

  const selectWallet = deps.selectWallet ?? promptWalletKind;
  const walletKind =
    flags.wallet ??
    (flags.yes === true ? 'local' : await selectWallet(chain.networkPassphrase));
  let contributor = flags.contributor?.trim();
  if (contributor === undefined) {
    if (walletKind === 'hardware') {
      contributor = await readLedgerPublicKey();
    } else {
      if (!devSecretKey) {
        throw new Error('set SPLITSTREAM_DEV_SECRET_KEY (testnet only), or use --wallet hardware');
      }
      contributor = await createLocalSigner(devSecretKey, chain.networkPassphrase).getPublicKey();
    }
  }

  const client = deps.client ?? new SplitStreamClient(chain);
  const balance = await client.getBalance(contributor);
  if (balance <= 0n) {
    process.stdout.write(note('No credited balance to withdraw; nothing was signed or submitted.\n'));
    return;
  }
  const decimals = await client.getTokenDecimals();
  const amount = formatTokenAmount(balance, decimals);
  process.stdout.write(`\n${heading('Withdraw credited balance')}\n`);
  process.stdout.write(renderTable(['field', 'value'], [
    ['network', networkLabel(chain.networkPassphrase)],
    ['contributor', contributor],
    ['credited balance', `${amount} tokens`],
  ]) + '\n');

  const confirm = deps.confirm ?? promptConfirm;
  if (flags.yes !== true && !(await confirm(`Sign and submit withdraw for ${amount} tokens?`, true))) {
    process.stdout.write(note('aborted before signing; nothing was submitted.\n'));
    return;
  }
  const signer = await resolveSigner({
    kind: walletKind,
    expectedAddress: contributor,
    ...(devSecretKey ? { devSecretKey } : {}),
    networkPassphrase: chain.networkPassphrase,
    select: () => selectWallet(chain.networkPassphrase),
  });
  const transaction = await client.buildWithdrawTx(contributor);
  const signedXdr = await signer.sign(transaction);
  process.stdout.write(note(`Signed by ${signer.label}; submitting...\n`));
  const result = await client.submitSigned(signedXdr);
  process.stdout.write(`withdraw succeeded.\ntransaction ${result.hash}\n`);
  const url = explorerTxUrl(chain.networkPassphrase, result.hash);
  process.stdout.write(url === null ? note('no block explorer known for this network\n') : `${url}\n`);
}

export function registerWithdrawCommand(program: Command): void {
  program.command('withdraw')
    .description('withdraw a credited vault balance (one signed transaction; no cycle or manifest needed)')
    .option('--contributor <address>', 'Stellar address; defaults to the signing wallet')
    .option('--wallet <kind>', 'signing method: local or hardware; --yes defaults to local')
    .option('-y, --yes', 'skip confirmation and wallet prompts')
    .option('--rpc-url <url>', 'override SPLITSTREAM_RPC_URL')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .action(async (options: WithdrawFlags) => { await runWithdraw(options); });
}
