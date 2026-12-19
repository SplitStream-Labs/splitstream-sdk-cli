import { afterEach, describe, expect, it, vi } from 'vitest';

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
