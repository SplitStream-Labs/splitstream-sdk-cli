import {
  SplitStreamClient,
  buildClaimProof,
  formatTokenAmount,
  truncateAddress,
  type CycleId,
  type CycleInfo,
} from '@splitstream/sdk';
import type { Command } from 'commander';
import chalk from 'chalk';

import {
  explorerTxUrl,
  loadConfig,
  loadDevSecretKey,
  networkLabel,
  requireChainConfig,
  type ChainConfig,
} from '../config.js';
import {
  isClaimWindowOpenWithClock,
  resolveClaimWindowClock,
  type ClaimWindowClock,
} from '../claimClock.js';
import { cycleIdToJson, parseCycleIdArg } from '../cycleId.js';
import { loadManifest } from '../manifest.js';
import { heading, note, renderTable, warn } from '../output.js';
import { promptConfirm, promptWalletKind } from '../prompt.js';
import {
  DEFAULT_LEDGER_PATH,
  parseDerivationPath,
  readLedgerPublicKey,
  resolveSigner,
  type Signer,
  type WalletKind,
} from '../wallet.js';

/**
 * `splitstream claim` - the two-step pull payment.
 *
 * Step 1 (`credit_claim`) proves the contributor's allocation against the
 * cycle's Merkle root and credits their balance inside the vault. Step 2
 * (`withdraw`) moves the credited balance out to the contributor. They are two
 * separately signed transactions by design, and the command says so rather than
 * hiding the second one.
 */

export interface ClaimFlags {
  cycle?: string;
  manifest?: string;
  repo?: string;
  ref?: string;
  contributor?: string;
  wallet?: string;
  dryRun?: boolean;
  yes?: boolean;
  force?: boolean;
  withdraw?: boolean;
  json?: boolean;
  verbose?: boolean;
  rpcUrl?: string;
  networkPassphrase?: string;
  vault?: string;
  token?: string;
  skipNetworkCheck?: boolean;
  derivationPath?: string;
  configPath?: string;
}

/** Everything the claim flow decided, for printing and for tests. */
export interface ClaimPlan {
  readonly chain: ChainConfig;
  readonly contributor: string;
  readonly github: string;
  readonly cycleId: CycleId;
  readonly amount: bigint;
  readonly tokenDecimals: number;
  readonly proof: readonly string[];
  readonly computedRoot: string;
  readonly manifestRoot: string;
  readonly rootMatches: boolean;
  /** The root actually stored by the vault for this cycle. */
  readonly onChainRoot: string;
  readonly onChainRootMatches: boolean;
  /** Sum of `entries[].amount` from the manifest, in base units. */
  readonly manifestTotal: bigint;
  /** `CycleInfo.totalAmount` read from the vault, in base units. */
  readonly onChainTotal: bigint;
  readonly onChainTotalMatches: boolean;
  readonly cycleInfo: CycleInfo;
  readonly manifestSource: string;
  /** Signing method actually used, set once the wallet is selected. */
  walletKind?: WalletKind;
}

/** Machine-readable outcome printed by `claim --json`. Amounts are base-unit strings. */
export interface ClaimJsonResult {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  /** `success`, `refused` (a safety check stopped it), `already_claimed`, or `error`. */
  readonly status: 'success' | 'refused' | 'already_claimed' | 'error';
  readonly plan: {
    readonly network: string;
    /** Decimal string when the id exceeds Number.MAX_SAFE_INTEGER. */
    readonly cycleId: number | string;
    readonly contributor: string;
    readonly github: string;
    readonly amount: string;
    readonly tokenDecimals: number;
    readonly manifestSource: string;
    readonly computedRoot: string;
    readonly manifestRoot: string;
    readonly rootMatches: boolean;
    readonly onChainRoot: string;
    readonly onChainRootMatches: boolean;
    readonly claimsOpen: boolean;
    readonly claimsOpenAt: string;
  } | null;
  readonly transactions: readonly {
    readonly step: 'credit_claim' | 'withdraw';
    readonly hash: string;
    readonly explorerUrl: string | null;
  }[];
  readonly error: { readonly code: string; readonly message: string } | null;
}

/** A safety check that stopped the claim before anything was signed. */
class ClaimRefusal extends Error {
  constructor(
    readonly code:
      | 'ROOT_MISMATCH'
      | 'ON_CHAIN_ROOT_MISMATCH'
      | 'CYCLE_NOT_POSTED'
      | 'CHALLENGE_WINDOW_OPEN'
      | 'ALREADY_CLAIMED',
    message: string,
  ) {
    super(message);
    this.name = 'ClaimRefusal';
  }
}

function parseCycleId(value: string | undefined): CycleId {
  if (value === undefined) {
    throw new Error('--cycle <id> is required; there is no way to guess which cycle to claim');
  }
  return parseCycleIdArg(value);
}

function parseWalletKind(value: string | undefined): WalletKind | undefined {
  if (value === undefined) return undefined;
  if (value === 'local' || value === 'hardware') return value;
  throw new Error(`--wallet must be "local" or "hardware", received "${value}"`);
}

function parseClaimDerivationPath(value: string | undefined): string {
  if (value === undefined) return DEFAULT_LEDGER_PATH;
  return parseDerivationPath(value);
}

/**
 * Works out which manifest row is being claimed.
 *
 * Precedence: an explicit `--contributor` (address or GitHub handle), then the
 * local testnet key, then the connected hardware device. The last two are
 * matched *against the manifest*, so a wrong key fails here rather than
 * on-chain.
 */
export async function resolveClaimant(options: {
  explicit?: string;
  devSecretKey?: string;
  walletKind?: WalletKind;
  dryRun?: boolean;
  networkPassphrase: string;
  readLedgerPublicKey?: typeof readLedgerPublicKey;
  derivationPath?: string;
}): Promise<string> {
  if (options.explicit) return options.explicit;

  if (options.dryRun && !options.devSecretKey) {
    throw new Error(
      '--dry-run needs --contributor <address|handle> or SPLITSTREAM_DEV_SECRET_KEY',
    );
  }

  if ((options.dryRun || options.walletKind !== 'hardware') && options.devSecretKey) {
    const { createLocalSigner } = await import('../wallet.js');
    const signer = createLocalSigner(options.devSecretKey, options.networkPassphrase);
    return signer.getPublicKey();
  }

  return (options.readLedgerPublicKey ?? readLedgerPublicKey)();
  return readLedgerPublicKey(options.derivationPath ?? DEFAULT_LEDGER_PATH);
}

type Log = (text: string) => void;

async function submitTransaction(
  client: SplitStreamClient,
  signer: Signer,
  transaction: Awaited<ReturnType<SplitStreamClient['buildClaimTx']>>,
  log: Log,
): Promise<string> {
  const signedXdr = await signer.sign(transaction);
  log(note(`Signed by ${signer.label}; submitting...\n`));
  const result = await client.submitSigned(signedXdr);
  return result.hash;
}

function claimsOpenText(info: CycleInfo, clock: ClaimWindowClock): string {
  if (info.claimsStarted) return 'yes (a claim has already started) — root is final';
  if (isClaimWindowOpenWithClock(info, clock)) return 'yes';
  return `no — challenge window ends ${new Date(Number(info.claimsOpenAt) * 1000).toISOString()}`;
}

function printHash(networkPassphrase: string, hash: string, log: Log): void {
  const url = explorerTxUrl(networkPassphrase, hash);
  log(`${chalk.green('transaction')} ${hash}\n`);
  log(url === null ? note('no block explorer known for this network\n') : `${url}\n`);
}

/** Injectable pieces of the claim flow, so the command is testable end to end. */
export interface ClaimDependencies {
  /** Overrides the Inquirer confirmation prompt. */
  confirm?: typeof promptConfirm;
  /**
   * Test seam: an already-constructed client, so the flow can be exercised
   * without dialing Soroban RPC. Production callers leave this unset.
   */
  client?: SplitStreamClient;
  /** Test seam for wallet selection. */
  promptWalletKind?: typeof promptWalletKind;
  /** Test seam for reading the hardware wallet address. */
  readLedgerPublicKey?: typeof readLedgerPublicKey;
  /** Test seam for constructing the signing wallet. */
  resolveSigner?: typeof resolveSigner;
}

export async function runClaim(flags: ClaimFlags, deps: ClaimDependencies = {}): Promise<void> {
  if (flags.json !== true) {
    await executeClaim(flags, deps, (text) => void process.stdout.write(text), {
      plan: null,
      transactions: [],
    });
    return;
  }

  // --json: stdout carries exactly one JSON document. Human-readable progress
  // moves to stderr so automation can pipe stdout straight into a parser.
  const state: JsonState = { plan: null, transactions: [] };
  try {
    if (flags.yes !== true) {
      throw new Error(
        '--json is non-interactive and requires --yes (it also approves the withdraw step; ' +
          'pass --no-withdraw to stop after credit_claim)',
      );
    }
    await executeClaim(flags, deps, (text) => void process.stderr.write(text), state);
    emitJson({ ok: true, status: 'success', ...state, error: null });
  } catch (error) {
    const refusal = error instanceof ClaimRefusal ? error : null;
    emitJson({
      ok: false,
      status: refusal === null ? 'error' : refusal.code === 'ALREADY_CLAIMED' ? 'already_claimed' : 'refused',
      ...state,
      error: {
        code: refusal === null ? 'ERROR' : refusal.code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
    throw error;
  }
}

interface JsonState {
  plan: ClaimJsonResult['plan'];
  transactions: ClaimJsonResult['transactions'][number][];
}

function emitJson(result: Omit<ClaimJsonResult, 'schemaVersion'>): void {
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, ...result }, null, 2)}\n`);
}

async function executeClaim(
  flags: ClaimFlags,
  deps: ClaimDependencies,
  log: Log,
  state: JsonState,
): Promise<void> {
  const json = flags.json === true;
  const confirm = deps.confirm ?? promptConfirm;

  const config = loadConfig({
    verbose: flags.verbose === true,
    ...(flags.configPath ? { configPath: flags.configPath } : {}),
    ...(flags.rpcUrl ? { rpcUrl: flags.rpcUrl } : {}),
    ...(flags.networkPassphrase ? { networkPassphrase: flags.networkPassphrase } : {}),
    ...(flags.vault ? { vaultContractId: flags.vault } : {}),
    ...(flags.token ? { tokenContractId: flags.token } : {}),
    ...(flags.skipNetworkCheck === true ? { skipNetworkCheck: true } : {}),
  });
  const chain = requireChainConfig(config);
  const devSecretKey = loadDevSecretKey();
  const cycleId = parseCycleId(flags.cycle);
  const requestedWallet = parseWalletKind(flags.wallet);
  const selectWallet = deps.promptWalletKind ?? promptWalletKind;
  const walletKind = requestedWallet ?? (await selectWallet('local'));
  const derivationPath = parseClaimDerivationPath(flags.derivationPath);

  const loaded = await loadManifest({
    cycleId,
    ...(flags.manifest ? { manifestPath: flags.manifest } : {}),
    ...(flags.repo ? { repo: flags.repo } : {}),
    ...(flags.ref ? { gitRef: flags.ref } : {}),
    ...(config.githubToken ? { githubToken: config.githubToken } : {}),
  });

  const claimant = await resolveClaimant({
    ...(flags.contributor ? { explicit: flags.contributor } : {}),
    ...(config.devSecretKey ? { devSecretKey: config.devSecretKey } : {}),
    walletKind,
    networkPassphrase: chain.networkPassphrase,
    ...(deps.readLedgerPublicKey ? { readLedgerPublicKey: deps.readLedgerPublicKey } : {}),
    ...(devSecretKey ? { devSecretKey } : {}),
    ...(requestedWallet ? { walletKind: requestedWallet } : {}),
    dryRun: flags.dryRun === true,
    networkPassphrase: chain.networkPassphrase,
    derivationPath,
  });

  const proof = buildClaimProof(loaded.manifest, claimant);
  const client =
    deps.client ??
    new SplitStreamClient({
      ...chain,
      verifyNetwork: !config.skipNetworkCheck,
    });
  const [tokenDecimals, cycleInfo] = await Promise.all([
    client.getTokenDecimals(),
    client.getCycleInfo(proof.cycleId),
  ]);
  if (cycleInfo === null) {
    throw new ClaimRefusal(
      'CYCLE_NOT_POSTED',
      `cycle ${proof.cycleId} has no posted root on-chain. A claim can only be proven against a ` +
        'posted cycle; wait for splitstream-actions to relay it, or check --vault.',
    );
  }

  const claimClock = await resolveClaimWindowClock(client);
  const manifestTotal = loaded.manifest.entries.reduce((sum, entry) => sum + entry.amount, 0n);
  const plan: ClaimPlan = {
    chain,
    contributor: proof.contributor,
    github: proof.github,
    cycleId: proof.cycleId,
    amount: proof.amount,
    tokenDecimals,
    proof: proof.proof,
    computedRoot: proof.computedRoot,
    manifestRoot: proof.manifestRoot,
    rootMatches: proof.rootMatches,
    onChainRoot: cycleInfo.root,
    onChainRootMatches: cycleInfo.root === proof.manifestRoot,
    manifestTotal,
    onChainTotal: cycleInfo.totalAmount,
    onChainTotalMatches: manifestTotal === cycleInfo.totalAmount,
    cycleInfo,
    manifestSource: loaded.source,
    walletKind,
  };

  // Cheap early exit: if the cycle is already claimed, stop before signing.
  // Checked before any root/window/total failure messages so a user re-running
  // claim after a root replacement (or after already claiming) gets the
  // immediate, accurate "already claimed" guidance.
  const alreadyClaimed = await client.hasClaimed(plan.cycleId, plan.contributor);
  if (alreadyClaimed) {
    throw new ClaimRefusal(
      'ALREADY_CLAIMED',
      `${truncateAddress(plan.contributor)} has already claimed cycle ${plan.cycleId}. ` +
        `Use \`splitstream withdraw --contributor ${plan.contributor}\` to withdraw the credited balance, or ` +
        '`splitstream status --contributor <address>` to see the current balance and vesting schedule.',
    );
  }

  state.plan = {
    network: networkLabel(chain.networkPassphrase),
    cycleId: cycleIdToJson(plan.cycleId),
    contributor: plan.contributor,
    github: plan.github,
    amount: plan.amount.toString(),
    tokenDecimals: plan.tokenDecimals,
    manifestSource: plan.manifestSource,
    computedRoot: plan.computedRoot,
    manifestRoot: plan.manifestRoot,
    rootMatches: plan.rootMatches,
    onChainRoot: plan.onChainRoot,
    onChainRootMatches: plan.onChainRootMatches,
    claimsOpen: isClaimWindowOpenWithClock(plan.cycleInfo, claimClock),
    claimsOpenAt: new Date(Number(plan.cycleInfo.claimsOpenAt) * 1000).toISOString(),
  };

  log(`\n${heading(`Claim cycle ${plan.cycleId}`)}\n`);
  log(
    `${renderTable(
      ['field', 'value'],
      [
        ['network', networkLabel(chain.networkPassphrase)],
        ['contributor', `${truncateAddress(plan.contributor)} (+${plan.github})`],
        ['amount', `${formatTokenAmount(plan.amount, plan.tokenDecimals)} tokens`],
        ['manifest', plan.manifestSource],
        ['proof length', `${plan.proof.length} nodes`],
        ['recomputed root', plan.computedRoot],
        ['manifest root', plan.manifestRoot],
        ['root check', plan.rootMatches ? 'matches' : 'MISMATCH'],
        ['on-chain root', plan.onChainRoot],
        ['on-chain check', plan.onChainRootMatches ? 'matches' : 'MISMATCH'],
        ['manifest total', `${formatTokenAmount(plan.manifestTotal, plan.tokenDecimals)} tokens`],
        ['on-chain total', `${formatTokenAmount(plan.onChainTotal, plan.tokenDecimals)} tokens`],
        ['total check', plan.onChainTotalMatches ? 'matches' : 'MISMATCH'],
        ['claims open', claimsOpenText(plan.cycleInfo, claimClock)],
      ],
    )}\n`,
  );

  if (!plan.rootMatches) {
    if (flags.force !== true) {
      throw new ClaimRefusal(
        'ROOT_MISMATCH',
        'the manifest root does not match the tree recomputed from its own rows. Submitting this proof would ' +
          'burn a fee and fail on-chain. Re-generate the manifest, or re-check that merkleProof.ts matches ' +
          "splitstream-actions' merkle.ts. Pass --force only if you are certain.",
      );
    }
    log(warn('root mismatch ignored because --force was passed.\n'));
  }

  // The manifest being self-consistent is not enough: the vault verifies the
  // proof against the root it stored. Catch that mismatch here, before paying a
  // fee for a claim that cannot succeed.
  if (!plan.onChainRootMatches) {
    if (flags.force !== true) {
      throw new ClaimRefusal(
        'ON_CHAIN_ROOT_MISMATCH',
        `the cycle's on-chain root (${plan.onChainRoot}) does not match the manifest root ` +
          `(${plan.manifestRoot}). This proof would fail with InvalidProof. The most likely cause is a ` +
          'root that was challenged and replaced, or a stale manifest. Fetch the current manifest, or pass ' +
          '--force only if you are certain.',
      );
    }
    log(warn('on-chain root mismatch ignored because --force was passed.\n'));
  }

  // A matching root is not enough if the manifest records a different total
  // allocation than the vault: the amounts below would not add up to the
  // cycle record and the claim amount may be wrong.
  if (!plan.onChainTotalMatches) {
    const dustNote =
      loaded.manifest.dustRemainder > 0n
        ? ` (manifest dust remainder: ${formatTokenAmount(loaded.manifest.dustRemainder, plan.tokenDecimals)} tokens, ` +
          `pool funded: ${formatTokenAmount(loaded.manifest.poolAmount, plan.tokenDecimals)} tokens)`
        : '';
    const detail =
      `the manifest allocates ${formatTokenAmount(plan.manifestTotal, plan.tokenDecimals)} tokens across ` +
      `${loaded.manifest.entries.length} entries${dustNote}, but the vault's cycle record says ` +
      `totalAmount is ${formatTokenAmount(plan.onChainTotal, plan.tokenDecimals)} tokens ` +
      `(${plan.onChainTotal} base units).`;
    if (flags.force !== true) {
      throw new Error(
        `${detail} The manifest and the vault disagree on the cycle total; refusing to claim. ` +
          'Re-fetch the current manifest, or pass --force only if you are certain.',
      );
    }
    process.stdout.write(warn(`${detail} Total mismatch ignored because --force was passed.\n`));
  }

  // A posted root sits in a 24-hour challenge window before claims open. The
  // contract is the authority, but refusing here avoids a guaranteed failure.
  if (!isClaimWindowOpenWithClock(plan.cycleInfo, claimClock) && flags.force !== true) {
    throw new ClaimRefusal(
      'CHALLENGE_WINDOW_OPEN',
      `cycle ${plan.cycleId} is still in its 24-hour challenge window; claims open at ` +
        `${claimsOpenText(plan.cycleInfo, claimClock)}. The contract would reject this claim with ClaimsNotYetOpen. ` +
        'Wait for the window to elapse, or pass --force to submit anyway.',
    );
  }
  if (!isClaimWindowOpenWithClock(plan.cycleInfo, claimClock)) {
    log(
      warn('challenge window is still open; submitting because --force was passed.\n'),
    );
  }

  const walletKind =
    requestedWallet ?? (json ? 'local' : await promptWalletKind(chain.networkPassphrase));
  plan.walletKind = walletKind;
  log(note(`Signing method: ${walletKind}\n`));
  if (flags.dryRun === true) {
    log(note('\nDry run complete; no wallet or transaction was touched.\n'));
    return;
  }

  const proceed =
    flags.yes === true ||
    (await confirm(
      `Sign and submit credit_claim for ${formatTokenAmount(plan.amount, plan.tokenDecimals)} tokens?`,
      true,
    ));
  if (!proceed) {
    log(note('aborted before signing; nothing was submitted.\n'));
    return;
  }

  const signerResolver = deps.resolveSigner ?? resolveSigner;
  const claimSigner = await signerResolver({
    kind: walletKind,
    expectedAddress: plan.contributor,
    ...(devSecretKey ? { devSecretKey } : {}),
    networkPassphrase: chain.networkPassphrase,
    derivationPath,
    select: () =>
      json ? Promise.resolve('local' as const) : promptWalletKind(chain.networkPassphrase),
  });

  const claimTx = await client.buildClaimTx(plan.contributor, plan.cycleId, plan.amount, plan.proof);
  const claimHash = await submitTransaction(client, claimSigner, claimTx, log);
  state.transactions.push({
    step: 'credit_claim',
    hash: claimHash,
    explorerUrl: explorerTxUrl(chain.networkPassphrase, claimHash),
  });
  log(`${chalk.bold('credit_claim')} succeeded.\n`);
  printHash(chain.networkPassphrase, claimHash, log);

  // Step two is a separate transaction with its own signature. Contributors
  // usually want both, so offer it immediately - but never merge the steps.
  if (flags.withdraw === false) {
    log(note('\nSkipping withdraw (--no-withdraw). The claim stays credited inside the vault.\n' +
      `Run \`splitstream withdraw --contributor ${plan.contributor}\` to move it out later.\n`));
    return;
  }

  const wantsWithdraw = await confirm(
    'credit_claim only credits the vault balance. Also sign and submit withdraw now? (separate transaction)',
    true,
    '--no-withdraw',
  );
  // --json is non-interactive: --yes already approved both steps.
  const wantsWithdraw =
    json ||
    (await confirm(
      'credit_claim only credits the vault balance. Also sign and submit withdraw now? (separate transaction)',
      true,
    ));
  if (!wantsWithdraw) {
    log(
      note(`\nThe balance is credited. Run \`splitstream withdraw --contributor ${plan.contributor}\` ` +
        'to move it out later.\n'),
    );
    return;
  }

  const withdrawSigner = await signerResolver({
    kind: walletKind,
    expectedAddress: plan.contributor,
    ...(devSecretKey ? { devSecretKey } : {}),
    networkPassphrase: chain.networkPassphrase,
    derivationPath,
    select: () =>
      json ? Promise.resolve('local' as const) : promptWalletKind(chain.networkPassphrase),
  });

  const withdrawTx = await client.buildWithdrawTx(plan.contributor);
  const withdrawHash = await submitTransaction(client, withdrawSigner, withdrawTx, log);
  state.transactions.push({
    step: 'withdraw',
    hash: withdrawHash,
    explorerUrl: explorerTxUrl(chain.networkPassphrase, withdrawHash),
  });
  log(`${chalk.bold('withdraw')} succeeded.\n`);
  printHash(chain.networkPassphrase, withdrawHash, log);
  log(note(`\nBoth steps are complete (2 transactions, 2 signatures).\n`));
}

/** Registers `splitstream claim`. */
export function registerClaimCommand(program: Command): void {
  program
    .command('claim')
    .description('claim a cycle allocation and optionally withdraw it (two signed transactions)')
    .requiredOption('--cycle <id>', 'cycle to claim')
    .option('--manifest <path>', 'manifest file for the cycle')
    .option('--repo <owner/name>', 'repository to fetch the manifest from')
    .option('--ref <ref>', 'git ref to read manifests from', 'main')
    .option('--contributor <address|handle>', 'who is claiming; defaults to the signing wallet')
    .option('--wallet <kind>', 'signing method: local or hardware')
    .option('--derivation-path <path>', "Ledger derivation path (default: 44'/148'/0')")
    .option('-y, --yes', 'skip the confirmation prompt')
    .option('--force', 'proceed even if the manifest root does not match the recomputed tree')
    .option('--no-withdraw', 'stop after credit_claim; do not offer withdraw')
    .option('--json', 'print one JSON result on stdout (non-interactive; requires --yes)')
    .option('--rpc-url <url>', 'override SPLITSTREAM_RPC_URL')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .option('--skip-network-check', 'skip verifying SPLITSTREAM_NETWORK_PASSPHRASE against RPC getNetwork()')
    .action(async (options: ClaimFlags, command: Command) => {
      const globals = command.optsWithGlobals<{ config?: string; verbose?: boolean }>();
      await runClaim({
        ...options,
        ...(globals.config ? { configPath: globals.config } : {}),
        ...(globals.verbose === true ? { verbose: true } : {}),
      });
    });
}
