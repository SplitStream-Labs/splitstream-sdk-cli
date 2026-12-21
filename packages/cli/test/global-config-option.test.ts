import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildProgram } from '../src/index.js';

const ORIGINAL_CWD = process.cwd();

function writeForbiddenConfig(directory: string, name: string): string {
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify({ devSecretKey: 'not-allowed-in-a-file' }), 'utf8');
  return path;
}

function clearConfigEnv(): void {
  for (const name of [
    'SPLITSTREAM_CONFIG',
    'SPLITSTREAM_RPC_URL',
    'SPLITSTREAM_NETWORK_PASSPHRASE',
    'SPLITSTREAM_VAULT_CONTRACT_ID',
    'SPLITSTREAM_TOKEN_CONTRACT_ID',
  ]) {
    vi.stubEnv(name, '');
  }
}

async function runCli(argv: readonly string[]): Promise<Error> {
  const program = buildProgram();
  program.exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  try {
    await program.parseAsync(['node', 'splitstream', ...argv]);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error('expected the CLI invocation to fail');
}

afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(ORIGINAL_CWD);
});

describe('global --config option', () => {
  it('is documented in the top-level help', () => {
    const help = buildProgram().helpInformation();
    expect(help).toContain('--config <path>');
  });

  it.each([
    ['simulate', ['simulate']],
    ['status', ['status']],
    ['claim', ['claim', '--cycle', '3']],
    ['report', ['report', '--cycle', '3']],
  ] as const)('is passed to loadConfig by %s', async (_name, args) => {
    clearConfigEnv();
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-config-flag-'));
    const flagPath = writeForbiddenConfig(directory, 'flag.json');

    const error = await runCli(['--config', flagPath, ...args]);

    expect(error.message).toContain(flagPath);
  });

  it('overrides SPLITSTREAM_CONFIG and the default candidate paths', async () => {
    clearConfigEnv();
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-config-precedence-'));
    const envPath = writeForbiddenConfig(directory, 'env.json');
    const localPath = writeForbiddenConfig(directory, 'splitstream.config.json');
    const flagPath = writeForbiddenConfig(directory, 'flag.json');
    vi.stubEnv('SPLITSTREAM_CONFIG', envPath);
    process.chdir(directory);

    const error = await runCli(['--config', flagPath, 'simulate']);

    expect(error.message).toContain(flagPath);
    expect(error.message).not.toContain(envPath);
    expect(error.message).not.toContain(localPath);
  });

  it('uses the flag value rather than a default path when placed after the command', async () => {
    clearConfigEnv();
    const directory = mkdtempSync(join(tmpdir(), 'splitstream-config-after-'));
    const localPath = writeForbiddenConfig(directory, 'splitstream.config.json');
    const flagPath = writeForbiddenConfig(directory, 'flag.json');
    process.chdir(directory);

    const error = await runCli(['simulate', '--config', flagPath]);

    expect(error.message).toContain(flagPath);
    expect(error.message).not.toContain(localPath);
  });
});
