import { Networks } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { prompt } = vi.hoisted(() => ({
  prompt: vi.fn(async (_questions: unknown[]) => ({ wallet: 'hardware' as const })),
}));

vi.mock('inquirer', () => ({
  default: { prompt },
}));

import { promptConfirm, promptWalletKind } from '../src/prompt.js';

const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

function simulateNonTTY(): void {
  Object.defineProperty(process.stdin, 'isTTY', {
    configurable: true,
    value: false,
  });
}

describe('prompt helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalIsTTY) {
      Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
    } else {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    }
  });

  it('reports the wallet flag when stdin is not interactive', async () => {
    simulateNonTTY();

    await expect(promptWalletKind()).rejects.toThrow(/--wallet local or --wallet hardware/);
  });

  it('reports the confirmation flag when stdin is not interactive', async () => {
    simulateNonTTY();

    await expect(promptConfirm('Continue?')).rejects.toThrow(/--yes \(-y\)/);
  });

  it('reports the withdraw flag when stdin is not interactive', async () => {
    simulateNonTTY();

    await expect(promptConfirm('Withdraw?', true, '--no-withdraw')).rejects.toThrow(
      /--no-withdraw/,
    );
  });
});

describe('promptWalletKind', () => {
  beforeEach(() => {
    prompt.mockClear();
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: true,
    });
  });

  afterEach(() => {
    if (originalIsTTY) {
      Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
    } else {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    }
  });

  it('defaults to hardware on mainnet', async () => {
    await promptWalletKind(Networks.PUBLIC);

    const questions = prompt.mock.calls[0]?.[0];
    expect(questions).toEqual([
      expect.objectContaining({
        name: 'wallet',
        default: 'hardware',
      }),
    ]);
  });

  it('defaults to local on testnet', async () => {
    await promptWalletKind(Networks.TESTNET);

    const questions = prompt.mock.calls[0]?.[0];
    expect(questions).toEqual([
      expect.objectContaining({
        name: 'wallet',
        default: 'local',
      }),
    ]);
  });
});
