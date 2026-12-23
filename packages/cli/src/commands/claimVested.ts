import {
  SplitStreamClient,
  formatTokenAmount,
  truncateAddress,
  type VestingInfo,
} from '@splitstream/sdk';
import type { Command } from 'commander';
import chalk from 'chalk';

import { explorerTxUrl, loadConfig, loadDevSecretKey, networkLabel, requireChainConfig, type ChainConfig } from '../config.js';
import { resolveClaimant } from './claim.js';
import { heading, note, renderTable } from '../output.js';
import { promptConfirm, promptWalletKind } from '../prompt.js';
import { resolveSigner, type WalletKind } from '../wallet.js';

/**
 * `splitstream claim-vested` - claim the unvested portion of a vesting schedule.
 *
 * Reads the contributor's vesting schedule from `get_vesting`, reports how much
 * is claimable, then builds, signs and submits `claim_vested` through the same
 * wallet/signing helpers as `splitstream claim`. It never signs a mainnet
 * transaction with the local testnet key.
 */

export interface ClaimVestedFlags {
  contributor?: string;
  wallet?: string;
  yes?: boolean;
  verbose?: boolean;
  rpcUrl?: string;
  networkPassphrase?: string;
  vault?: string;
  token?: string;
}

/** Everything the claim-vested flow decided, for printing and for tests. */
export interface ClaimVestedPlan {
  readonly chain: ChainConfig;
  readonly contributor: string;
  readonly vesting: VestingInfo;
  readonly claimable: bigint;
  readonly tokenDecimals: number;
}

function parseWalletKind(value: string | undefined): WalletKind | undefined {
  if (value === undefined) return undefined;
  if (value === 'local' || value === 'hardware') return value;
  throw new Error(`--wallet must be "local" or "hardware", received "${value}"`);
}

/** Injectable pieces of the claim-vested flow, so the command is testable end to end. */
export interface ClaimVestedDependencies {
  /** Overrides the Inquirer confirmation prompt. */
  confirm?: typeof promptConfirm;
  /**
   * Test seam: an already-constructed client, so the flow can be exercised
   * without dialing Soroban RPC. Production callers leave this unset.
   */
  client?: SplitStreamClient;
}

async function submitTransaction(
  client: SplitStreamClient,
  signer: { label: string; sign(transaction: unknown): Promise<string> },
  transaction: unknown,
): Promise<string> {
  const signedXdr = await signer.sign(transaction as never);
  process.stdout.write(note(`Signed by ${signer.label}; submitting...\n`));
  const result = await client.submitSigned(signedXdr);
  return result.hash;
}

function printHash(networkPassphrase: string, hash: string): void {
  const url = explorerTxUrl(networkPassphrase, hash);
  process.stdout.write(`${chalk.green('transaction')} ${hash}\n`);
  process.stdout.write(url === null ? note('no block explorer known for this network\n') : `${url}\n`);
}

export async function runClaimVested(
  flags: ClaimVestedFlags,
  deps: ClaimVestedDependencies = {},
): Promise<void> {
  const confirm = deps.confirm ?? promptConfirm;

  const config = loadConfig({
    verbose: flags.verbose === true,
    ...(flags.rpcUrl ? { rpcUrl: flags.rpcUrl } : {}),
    ...(flags.networkPassphrase ? { networkPassphrase: flags.networkPassphrase } : {}),
    ...(flags.vault ? { vaultContractId: flags.vault } : {}),
    ...(flags.token ? { tokenContractId: flags.token } : {}),
  });
  const chain = requireChainConfig(config);
  const devSecretKey = loadDevSecretKey();
  const requestedWallet = parseWalletKind(flags.wallet);

  const contributor = await resolveClaimant({
    ...(flags.contributor ? { explicit: flags.contributor } : {}),
    ...(devSecretKey ? { devSecretKey } : {}),
    ...(requestedWallet ? { walletKind: requestedWallet } : {}),
    networkPassphrase: chain.networkPassphrase,
  });

  const client = deps.client ?? new SplitStreamClient(chain);
  const [tokenDecimals, vesting] = await Promise.all([
    client.getTokenDecimals(),
    client.getVesting(contributor),
  ]);

  if (vesting === null) {
    throw new Error(
      `${truncateAddress(contributor)} has no vesting schedule on the vault. Nothing to claim.`,
    );
  }

  const claimable = vesting.total - vesting.claimed;
  if (claimable <= 0n) {
    throw new Error(
      `${truncateAddress(contributor)} has already claimed their full vesting schedule ` +
        `(${formatTokenAmount(vesting.total, tokenDecimals)} tokens). Nothing left to claim.`,
    );
  }

  const plan: ClaimVestedPlan = {
    chain,
    contributor,
    vesting,
    claimable,
    tokenDecimals,
  };

  process.stdout.write(`\n${heading(`Claim vested for ${truncateAddress(plan.contributor)}`)}\n`);
  process.stdout.write(
    `${renderTable(
      ['field', 'value'],
      [
        ['network', networkLabel(plan.chain.networkPassphrase)],
        ['contributor', truncateAddress(plan.contributor)],
        ['vested total', `${formatTokenAmount(plan.vesting.total, plan.tokenDecimals)} tokens`],
        ['already claimed', `${formatTokenAmount(plan.vesting.claimed, plan.tokenDecimals)} tokens`],
        ['claimable now', `${formatTokenAmount(plan.claimable, plan.tokenDecimals)} tokens`],
        ['vesting starts at ledger', String(plan.vesting.startLedger)],
        ['vesting duration', `${plan.vesting.durationLedgers} ledgers`],
      ],
    )}\n`,
  );

  const proceed =
    flags.yes === true ||
    (await confirm(
      `Sign and submit claim_vested for ${formatTokenAmount(plan.claimable, plan.tokenDecimals)} tokens?`,
      true,
    ));
  if (!proceed) {
    process.stdout.write(note('aborted before signing; nothing was submitted.\n'));
    return;
  }

  const walletKind = requestedWallet ?? (await promptWalletKind('local'));

  const signer = await resolveSigner({
    kind: walletKind,
    expectedAddress: plan.contributor,
    ...(devSecretKey ? { devSecretKey } : {}),
    networkPassphrase: chain.networkPassphrase,
    select: () => promptWalletKind('local'),
  });

  const tx = await client.buildClaimVestedTx(plan.contributor);
  const hash = await submitTransaction(client, signer, tx);
  process.stdout.write(`${chalk.bold('claim_vested')} succeeded.\n`);
  printHash(chain.networkPassphrase, hash);
}

/** Registers `splitstream claim-vested`. */
export function registerClaimVestedCommand(program: Command): void {
  program
    .command('claim-vested')
    .description('claim the unvested portion of a contributor vesting schedule')
    .option('--contributor <G...>', 'contributor whose vesting schedule to claim; defaults to the signing wallet')
    .option('--wallet <kind>', 'signing method: local or hardware')
    .option('-y, --yes', 'skip the confirmation prompt')
    .option('--rpc-url <url>', 'override SPLITSTREAM_RPC_URL')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .action(async (options: ClaimVestedFlags) => {
      await runClaimVested(options);
    });
}
