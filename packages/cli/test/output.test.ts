import { SplitStreamError } from '@splitstream/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { printError } from '../src/output.js';

describe('printError', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('omits SplitStreamError.details when verbose is false', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new SplitStreamError('Transaction failed', {
      code: 9,
      details: 'AAAAAgAAAABraw-xdr-blob',
    });

    printError(err, false);

    expect(spy).toHaveBeenCalledTimes(1);
    const firstLine = String(spy.mock.calls[0]?.[0] ?? '');
    expect(firstLine).toContain('ERROR');
    expect(firstLine).toContain('Transaction failed');
    expect(firstLine).not.toContain('AAAAAgAAAABraw-xdr-blob');
  });

  it('prints SplitStreamError.details and stack when verbose is true', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new SplitStreamError('Transaction failed', {
      code: 9,
      details: 'AAAAAgAAAABraw-xdr-blob',
    });

    printError(err, true);

    const output = spy.mock.calls.map((call) => String(call[0] ?? '')).join('\n');
    expect(output).toContain('Transaction failed');
    expect(output).toContain('AAAAAgAAAABraw-xdr-blob');
    expect(output).toContain('SplitStreamError: Transaction failed');
  });

  it('keeps the main error line unchanged when SplitStreamError has no details', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new SplitStreamError('Plain failure');

    printError(err, false);

    expect(spy).toHaveBeenCalledTimes(1);
    const firstLine = String(spy.mock.calls[0]?.[0] ?? '');
    expect(firstLine).toContain('ERROR');
    expect(firstLine).toContain('Plain failure');
  });

  it('prints non-SplitStreamError message when verbose is false and stack when verbose is true', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('Boom');

    printError(err, false);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]?.[0] ?? '')).toContain('Boom');

    spy.mockClear();
    printError(err, true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]?.[0] ?? '')).toContain('Error: Boom');
  });
});
