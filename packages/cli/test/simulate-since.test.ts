import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runSimulate } from '../src/commands/simulate.js';
import { writeManifestFile } from './fixtures.js';
import { stubSimulationFetch } from './simulate-helpers.js';

const REPO = 'splitstream/splitstream-actions';

afterEach(() => {
  vi.unstubAllGlobals();
});

function fixtureManifestBody(cycleId: number): string {
  return readFileSync(writeManifestFile({ cycleId }), 'utf8');
}

describe('resolveSince', () => {
  it('uses no window when the previous manifest is genuinely missing', async () => {
    stubSimulationFetch({
      6: { status: 200, body: fixtureManifestBody(6) },
      5: { status: 404 },
    });

    const result = await runSimulate({ cycle: '6', pool: '1', repo: [REPO] });

    expect(result.since).toBeNull();
  });

  it('surfaces a malformed previous manifest instead of dropping the cycle window', async () => {
    stubSimulationFetch({
      6: { status: 200, body: fixtureManifestBody(6) },
      5: { status: 200, body: '{not json' },
    });

    await expect(
      runSimulate({ cycle: '6', pool: '1', repo: [REPO] }),
    ).rejects.toThrow(/cycle-5\.json.*not valid JSON/);
  });
});
