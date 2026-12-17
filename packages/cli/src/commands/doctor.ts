import { SplitStreamClient, isValidContractId } from '@splitstream/sdk';
import type { Command } from 'commander';

import { loadConfig, networkLabel } from '../config.js';
import { failure, heading, note, renderTable, success } from '../output.js';

/**
 * `splitstream doctor` - a read-only preflight check of config, RPC and chain.
 *
 * Validates config precedence, checks the four chain fields, queries RPC for
 * the latest ledger, and reads the vault/token read methods. It prints a
 * pass/fail table (with a JSON option). It never signs anything and never
 * requires a secret key.
 */

export interface DoctorFlags {
  json?: boolean;
  verbose?: boolean;
  rpcUrl?: string;
  networkPassphrase?: string;
  vault?: string;
  token?: string;
}

/** Injectable pieces of the doctor flow, so it is testable with a stubbed client. */
export interface DoctorDependencies {
  /** Test seam: an already-constructed client, so RPC is never dialed in tests. */
  client?: SplitStreamClient;
}

export type DoctorStatus = 'pass' | 'fail';

export interface DoctorCheck {
  readonly check: string;
  readonly status: DoctorStatus;
  readonly detail: string;
}

export interface DoctorResult {
  readonly configPath: string | undefined;
  readonly rpcUrl: string | undefined;
  readonly networkPassphrase: string | undefined;
  readonly vaultContractId: string | undefined;
  readonly tokenContractId: string | undefined;
  readonly checks: readonly DoctorCheck[];
  /** True when every check passed. */
  readonly ok: boolean;
}

function check(name: string, status: DoctorStatus, detail: string): DoctorCheck {
  return { check: name, status, detail };
}

async function attempt<T>(label: string, fn: () => Promise<T>): Promise<DoctorCheck> {
  try {
    await fn();
    return check(label, 'pass', 'ok');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return check(label, 'fail', detail);
  }
}

/** Runs every doctor check and returns a machine-readable result. */
export async function runDoctor(
  flags: DoctorFlags,
  deps: DoctorDependencies = {},
): Promise<DoctorResult> {
  const config = loadConfig({
    verbose: flags.verbose === true,
    ...(flags.rpcUrl ? { rpcUrl: flags.rpcUrl } : {}),
    ...(flags.networkPassphrase ? { networkPassphrase: flags.networkPassphrase } : {}),
    ...(flags.vault ? { vaultContractId: flags.vault } : {}),
    ...(flags.token ? { tokenContractId: flags.token } : {}),
  });

  const checks: DoctorCheck[] = [];

  // Configuration.
  checks.push(check('config loaded', 'pass', config.configPath ?? '(flags / environment only)'));
  checks.push(
    check(
      'RPC URL configured',
      config.rpcUrl === undefined ? 'fail' : 'pass',
      config.rpcUrl ?? 'not set (SPLITSTREAM_RPC_URL, --rpc-url)',
    ),
  );
  checks.push(
    check(
      'network passphrase configured',
      config.networkPassphrase === undefined ? 'fail' : 'pass',
      config.networkPassphrase === undefined
        ? 'not set (SPLITSTREAM_NETWORK_PASSPHRASE, --network-passphrase)'
        : networkLabel(config.networkPassphrase),
    ),
  );
  checks.push(
    check(
      'vault contract id',
      config.vaultContractId === undefined || !isValidContractId(config.vaultContractId)
        ? 'fail'
        : 'pass',
      config.vaultContractId === undefined
        ? 'not set (SPLITSTREAM_VAULT_CONTRACT_ID, --vault)'
        : config.vaultContractId,
    ),
  );
  checks.push(
    check(
      'token contract id',
      config.tokenContractId === undefined || !isValidContractId(config.tokenContractId)
        ? 'fail'
        : 'pass',
      config.tokenContractId === undefined
        ? 'not set (SPLITSTREAM_TOKEN_CONTRACT_ID, --token)'
        : config.tokenContractId,
    ),
  );

  // RPC reachability and on-chain reads. Only attempted when the chain is
  // fully configured; nothing here signs or touches a secret key.
  let client: SplitStreamClient | undefined;
  if (
    config.rpcUrl &&
    config.networkPassphrase &&
    config.vaultContractId &&
    config.tokenContractId &&
    isValidContractId(config.vaultContractId) &&
    isValidContractId(config.tokenContractId)
  ) {
    client = deps.client ?? new SplitStreamClient({
      rpcUrl: config.rpcUrl,
      networkPassphrase: config.networkPassphrase,
      vaultContractId: config.vaultContractId,
      tokenContractId: config.tokenContractId,
    });

    checks.push(
      await attempt('RPC reachable (latest ledger)', async () => {
        await client!.server.getLatestLedger();
      }),
    );
    checks.push(
      await attempt('token decimals readable', async () => {
        await client!.getTokenDecimals();
      }),
    );
    checks.push(
      await attempt('vault reserve balance readable', async () => {
        await client!.getReserveBalance();
      }),
    );
    checks.push(
      await attempt('total credited readable', async () => {
        await client!.getTotalCredited();
      }),
    );
    checks.push(
      await attempt('vesting liability readable', async () => {
        await client!.getVestingReserved();
      }),
    );
    checks.push(
      await attempt('available funds readable', async () => {
        await client!.getAvailableFunds();
      }),
    );
  } else {
    checks.push(
      check(
        'RPC reachable (latest ledger)',
        'fail',
        'skipped: chain configuration is incomplete',
      ),
    );
    checks.push(
      check(
        'token decimals readable',
        'fail',
        'skipped: chain configuration is incomplete',
      ),
    );
    checks.push(
      check(
        'vault reserve balance readable',
        'fail',
        'skipped: chain configuration is incomplete',
      ),
    );
    checks.push(
      check(
        'total credited readable',
        'fail',
        'skipped: chain configuration is incomplete',
      ),
    );
    checks.push(
      check(
        'vesting liability readable',
        'fail',
        'skipped: chain configuration is incomplete',
      ),
    );
    checks.push(
      check(
        'available funds readable',
        'fail',
        'skipped: chain configuration is incomplete',
      ),
    );
  }

  const ok = checks.every((check) => check.status === 'pass');

  return {
    configPath: config.configPath,
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    vaultContractId: config.vaultContractId,
    tokenContractId: config.tokenContractId,
    checks,
    ok,
  };
}

function statusText(status: DoctorStatus): string {
  return status === 'pass' ? success('PASS') : failure('FAIL');
}

/** Prints the doctor result as a table, or as JSON when requested. */
export function printDoctor(result: DoctorResult): void {
  if (result.ok) {
    process.stdout.write(`\n${heading('splitstream doctor - all checks passed')}\n`);
  } else {
    process.stdout.write(`\n${heading('splitstream doctor - some checks failed')}\n`);
  }

  process.stdout.write(
    `${renderTable(
      ['check', 'status', 'detail'],
      result.checks.map((check) => [check.check, statusText(check.status), check.detail]),
    )}\n`,
  );

  process.stdout.write(
    note(
      `Overall: ${result.ok ? success('PASS') : failure('FAIL')}. ` +
        'Nothing was signed and no secret key was required.\n',
    ) + '\n',
  );
}

/** JSON-safe projection of a doctor result. */
export function serializeDoctor(result: DoctorResult): string {
  return JSON.stringify(
    {
      configPath: result.configPath,
      rpcUrl: result.rpcUrl,
      network: result.networkPassphrase === undefined ? undefined : networkLabel(result.networkPassphrase),
      vaultContractId: result.vaultContractId,
      tokenContractId: result.tokenContractId,
      checks: result.checks,
      ok: result.ok,
    },
    null,
    2,
  );
}

/** Registers `splitstream doctor`. */
export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('read-only preflight check of config, RPC reachability and contract reads')
    .option('--json', 'print the result as JSON instead of a table')
    .option('--verbose', 'print stack traces and raw RPC detail on failure')
    .option('--rpc-url <url>', 'override SPLITSTREAM_RPC_URL')
    .option('--network-passphrase <passphrase>', 'override SPLITSTREAM_NETWORK_PASSPHRASE')
    .option('--vault <id>', 'override SPLITSTREAM_VAULT_CONTRACT_ID')
    .option('--token <id>', 'override SPLITSTREAM_TOKEN_CONTRACT_ID')
    .action(async (options: DoctorFlags) => {
      const result = await runDoctor(options);
      if (options.json) {
        process.stdout.write(`${serializeDoctor(result)}\n`);
      } else {
        printDoctor(result);
      }
      if (!result.ok) {
        process.exitCode = 1;
      }
    });
}
