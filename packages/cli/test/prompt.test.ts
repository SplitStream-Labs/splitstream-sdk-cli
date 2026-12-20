import { Networks } from '@stellar/stellar-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { prompt } = vi.hoisted(() => ({
  prompt: vi.fn(async (_questions: unknown[]) => ({ wallet: 'hardware' as const })),
}));

vi.mock('inquirer', () => ({
  default: { prompt },
}));

import { promptWalletKind } from '../src/prompt.js';

describe('promptWalletKind', () => {
  beforeEach(() => {
    prompt.mockClear();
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
