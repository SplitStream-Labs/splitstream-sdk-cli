import {
  Account,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
  type FeeBumpTransaction,
} from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  ManifestParseError,
  SplitStreamClient,
  SplitStreamError,
  TOKEN_METHODS,
  U64_MAX,
  buildClaimProof,
  bytesToHex,
  merkleLeaf,
  parseManifest,
  type SplitStreamClientOptions,
} from '../src/index.js';

const CONTRIBUTOR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();

// Fixture values for the expectedRoot verification tests.
// Derived with the same seeds and amounts as packages/sdk/test/fixtures.ts so
// the proof/root values are cross-verified by merkleGolden.test.ts.
const FIXTURE_ADDRESS_A = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const FIXTURE_AMOUNT_A = 10_000_000n;
const GOLDEN = {
  root3: 'b93bbc239d5efb077997e74f7f0d4710fb513ad11565b8c5154ff5eca21aa0b0',
  proofA: [
    '0eaa9d9e443da9c8ad6b2f669c56fa5ea55416d33de6063fea357890ae14c1dd',
    'a3e3b989c7c3201b69baf58b609c1f999af1fe65e2fa498eb89be32e900c56a1',
  ],
} as const;
const VAULT_ID = StrKey.encodeContract(new Uint8Array(32).fill(1));
const TOKEN_ID = StrKey.encodeContract(new Uint8Array(32).fill(2));

interface TestConfig {
  rpcUrl: string;
  networkPassphrase: string;
  vaultContractId: string;
  tokenContractId: string;
  simulationSource?: string;
}

const CONFIG: TestConfig = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: Networks.TESTNET,
  vaultContractId: VAULT_ID,
  tokenContractId: TOKEN_ID,
};

/** Minimal fake of the parts of `rpc.Server` the client touches. */
type ServerStub = {
  getNetwork?: rpc.Server['getNetwork'];
  simulateTransaction?: rpc.Server['simulateTransaction'];
  getAccount?: rpc.Server['getAccount'];
  sendTransaction?: rpc.Server['sendTransaction'];
  getTransaction?: rpc.Server['getTransaction'];
};

function expectOnChainDecodeError(
  error: unknown,
  message: string,
  parseMessage: string,
): void {
  expect(error).toBeInstanceOf(SplitStreamError);
  expect(error).toMatchObject({
    name: 'SplitStreamError',
    message,
    details: parseMessage,
  });
  expect((error as SplitStreamError).cause).toBeInstanceOf(ManifestParseError);
  expect((error as SplitStreamError).cause).toMatchObject({ message: parseMessage });
}

function fakeServer(stub: ServerStub): rpc.Server {
  return stub as unknown as rpc.Server;
}

function client(
  stub: ServerStub,
  extra: Partial<Omit<SplitStreamClientOptions, 'server'>> = {},
): SplitStreamClient {
  const networkPassphrase = extra.networkPassphrase ?? CONFIG.networkPassphrase;
  const serverStub: ServerStub = {
    getNetwork: async () => ({
      passphrase: networkPassphrase,
      protocolVersion: '22',
    }),
    ...stub,
  };
  return new SplitStreamClient({
    ...CONFIG,
    pollIntervalMs: 1,
    pollTimeoutMs: 500,
    ...extra,
    server: fakeServer(serverStub),
  });
}

/** Arguments of the single contract invocation in a transaction. */
function invocationArgs(tx: Transaction): readonly xdr.ScVal[] {
  const operation = tx.operations[0];
  if (operation?.type !== 'invokeHostFunction') throw new Error('expected an invokeHostFunction operation');
  if (operation.func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('expected a hostFunctionTypeInvokeContract invocation');
  }
  return operation.func.invokeContract.args ?? [];
}

function simulationSuccess(retval: xdr.ScVal): rpc.Api.SimulateTransactionResponse {
  return {
    _parsed: true,
    id: 'sim-1',
    latestLedger: 100,
    events: [],
    transactionData: new SorobanDataBuilder(),
    minResourceFee: '1000',
    result: { auth: [], retval },
  } as unknown as rpc.Api.SimulateTransactionResponse;
}

/**
 * A genuinely signed envelope. `submitSigned` decodes the XDR before talking to
 * the network, so the submit-path tests need a real transaction rather than an
 * arbitrary string.
 */
function signedEnvelopeXdr(): string {
  const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5));
  const destination = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).publicKey();
  const account = new Account(signer.publicKey(), '1');
  const transaction = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination, asset: Asset.native(), amount: '1' }))
    .setTimeout(30)
    .build();
  transaction.sign(signer);
  return transaction.toEnvelope().toXdr('base64');
}

/** The real `CycleInfo` wire shape: a ScVal map with symbol keys. */
function cycleInfoScVal(overrides: { root?: Uint8Array; total?: bigint; postedAt?: bigint } = {}): xdr.ScVal {
  const root = overrides.root ?? new Uint8Array(32).fill(7);
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('root'), val: xdr.ScVal.scvBytes(root) }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('total_amount'),
      val: nativeToScVal(overrides.total ?? 5_000_000_000n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('posted_at'),
      val: nativeToScVal(overrides.postedAt ?? 1_700_000_000n, { type: 'u64' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('claims_started'),
      val: nativeToScVal(false, { type: 'bool' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('replaced'),
      val: nativeToScVal(false, { type: 'bool' }),
    }),
  ]);
}

function simulationError(error: string): rpc.Api.SimulateTransactionResponse {
  return {
    _parsed: true,
    id: 'sim-1',
    latestLedger: 100,
    events: [],
    error,
  } as unknown as rpc.Api.SimulateTransactionResponse;
}

describe('SplitStreamClient constructor', () => {
  it('passes supported RPC server options to the constructed server', () => {
    const serverOptions = {
      headers: { Authorization: 'Bearer test-token', 'X-Request-Id': 'splitstream-test' },
      timeout: 12_500,
      allowHttp: true,
    } satisfies rpc.Server.Options;

    const subject = new SplitStreamClient({
      ...CONFIG,
      rpcUrl: 'http://localhost:8000/soroban/rpc',
      serverOptions,
    });

    expect(subject.server).toBeInstanceOf(rpc.Server);
    expect(subject.server.serverURL.protocol).toBe('http:');
    expect(subject.server.httpClient.defaults.headers).toMatchObject(serverOptions.headers);
    expect(subject.server.httpClient.defaults.timeout).toBe(serverOptions.timeout);
  });

  it('constructs the default RPC server with only the URL when serverOptions is omitted', () => {
    const subject = new SplitStreamClient(CONFIG);

    expect(subject.server).toBeInstanceOf(rpc.Server);
    expect(subject.server.serverURL.href).toBe(`${CONFIG.rpcUrl}/`);
    expect(subject.server.httpClient.defaults.timeout).toBeUndefined();
    expect(subject.server.httpClient.defaults.headers).not.toHaveProperty('Authorization');
  });

  it('keeps an injected server and does not construct another RPC server', () => {
    const injectedServer = fakeServer({});
    const subject = new SplitStreamClient({
      ...CONFIG,
      rpcUrl: 'http://localhost:8000/soroban/rpc',
      server: injectedServer,
      serverOptions: { allowHttp: false },
    });

    expect(subject.server).toBe(injectedServer);
  });

  it('accepts valid http and https rpcUrl values and trims surrounding whitespace', () => {
    const httpClient = new SplitStreamClient({
      ...CONFIG,
      rpcUrl: '  http://localhost:8000/soroban/rpc  ',
      networkPassphrase: `  ${Networks.TESTNET}  `,
      vaultContractId: `  ${VAULT_ID}  `,
      tokenContractId: `  ${TOKEN_ID}  `,
      server: fakeServer({}),
    });
    expect(httpClient.rpcUrl).toBe('http://localhost:8000/soroban/rpc');
    expect(httpClient.networkPassphrase).toBe(Networks.TESTNET);
    expect(httpClient.vaultContractId).toBe(VAULT_ID);
    expect(httpClient.tokenContractId).toBe(TOKEN_ID);

    const httpsClient = new SplitStreamClient({
      ...CONFIG,
      rpcUrl: 'https://soroban-testnet.stellar.org',
      server: fakeServer({}),
    });
    expect(httpsClient.rpcUrl).toBe('https://soroban-testnet.stellar.org');
  });

  it('rejects empty, malformed, and non-http(s) rpcUrl values', () => {
    for (const rpcUrl of ['', '   ', 'not-a-url', 'soroban-testnet.stellar.org']) {
      expect(
        () => new SplitStreamClient({ ...CONFIG, rpcUrl, server: fakeServer({}) }),
      ).toThrow(SplitStreamError);
    }

    for (const rpcUrl of [
      'ftp://soroban-testnet.stellar.org',
      'ws://soroban-testnet.stellar.org',
      'wss://soroban-testnet.stellar.org',
      'file:///tmp/soroban',
      'javascript:alert(1)',
    ]) {
      expect(
        () => new SplitStreamClient({ ...CONFIG, rpcUrl, server: fakeServer({}) }),
      ).toThrow(SplitStreamError);
      expect(
        () => new SplitStreamClient({ ...CONFIG, rpcUrl, server: fakeServer({}) }),
      ).toThrow(/http or https/);
    }
  });

  it('rejects empty or whitespace-only networkPassphrase', () => {
    for (const networkPassphrase of ['', '   ']) {
      expect(
        () => new SplitStreamClient({ ...CONFIG, networkPassphrase, server: fakeServer({}) }),
      ).toThrow(SplitStreamError);
      expect(
        () => new SplitStreamClient({ ...CONFIG, networkPassphrase, server: fakeServer({}) }),
      ).toThrow(/networkPassphrase/);
    }
  });

  it('rejects invalid vaultContractId and tokenContractId values', () => {
    const corruptedContractId =
      VAULT_ID.slice(0, -1) + (VAULT_ID.endsWith('A') ? 'B' : 'A');

    for (const badId of ['', '   ', CONTRIBUTOR, 'GABC', 'C123', corruptedContractId]) {
      expect(
        () =>
          new SplitStreamClient({ ...CONFIG, vaultContractId: badId, server: fakeServer({}) }),
      ).toThrow(SplitStreamError);
      expect(
        () =>
          new SplitStreamClient({ ...CONFIG, tokenContractId: badId, server: fakeServer({}) }),
      ).toThrow(SplitStreamError);
    }

    expect(
      () =>
        new SplitStreamClient({
          ...CONFIG,
          vaultContractId: CONTRIBUTOR,
          server: fakeServer({}),
        }),
    ).toThrow(/vaultContractId.*contract id/);
    expect(
      () =>
        new SplitStreamClient({
          ...CONFIG,
          tokenContractId: 'GABC',
          server: fakeServer({}),
        }),
    ).toThrow(/tokenContractId.*contract id/);
  });

  it('validates pollIntervalMs and pollTimeoutMs edge values', () => {
    for (const invalidMs of [0, -1, -500, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(
        () =>
          new SplitStreamClient({
            ...CONFIG,
            server: fakeServer({}),
            pollIntervalMs: invalidMs,
          }),
      ).toThrow(SplitStreamError);
      expect(
        () =>
          new SplitStreamClient({
            ...CONFIG,
            server: fakeServer({}),
            pollTimeoutMs: invalidMs,
          }),
      ).toThrow(SplitStreamError);
    }

    expect(
      () =>
        new SplitStreamClient({
          ...CONFIG,
          server: fakeServer({}),
          pollIntervalMs: 5_000,
          pollTimeoutMs: 1_000,
        }),
    ).toThrow(SplitStreamError);
    expect(
      () =>
        new SplitStreamClient({
          ...CONFIG,
          server: fakeServer({}),
          pollIntervalMs: 5_000,
          pollTimeoutMs: 1_000,
        }),
    ).toThrow(/pollTimeoutMs.*pollIntervalMs/);

    // Boundary: pollTimeoutMs === pollIntervalMs is accepted.
    expect(
      () =>
        new SplitStreamClient({
          ...CONFIG,
          server: fakeServer({}),
          pollIntervalMs: 250,
          pollTimeoutMs: 250,
        }),
    ).not.toThrow();
  });

  it('rejects a malformed simulation source', () => {
    expect(() => client({}, { simulationSource: '' })).toThrow(SplitStreamError);
    expect(() => client({}, { simulationSource: 'not-an-address' })).toThrow(/simulationSource/);
    expect(() => client({}, { simulationSource: VAULT_ID })).toThrow(/simulationSource/);
  });

  it('defaults transactionTimeoutSecs to 30 and rejects invalid values', () => {
    expect(client({}).transactionTimeoutSecs).toBe(30);
    expect(client({}, { transactionTimeoutSecs: 120 }).transactionTimeoutSecs).toBe(120);

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => client({}, { transactionTimeoutSecs: invalid })).toThrow(SplitStreamError);
      expect(() => client({}, { transactionTimeoutSecs: invalid })).toThrow(/transactionTimeoutSecs/);
    }
  });

  it('rejects non-positive, non-finite and out-of-range pollIntervalMs', () => {
    const invalid = [
      0,
      -1,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2_147_483_648,
      '100' as unknown as number,
      null as unknown as number,
    ];
    for (const value of invalid) {
      expect(() => client({}, { pollIntervalMs: value })).toThrow(SplitStreamError);
      expect(() => client({}, { pollIntervalMs: value })).toThrow(/pollIntervalMs/);
      expect(() => client({}, { pollIntervalMs: value })).toThrow(/finite positive/);
    }
  });

  it('rejects non-positive, non-finite and out-of-range pollTimeoutMs', () => {
    const invalid = [
      0,
      -1,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2_147_483_648,
      '60000' as unknown as number,
      null as unknown as number,
    ];
    for (const value of invalid) {
      expect(() => client({}, { pollTimeoutMs: value })).toThrow(SplitStreamError);
      expect(() => client({}, { pollTimeoutMs: value })).toThrow(/pollTimeoutMs/);
      expect(() => client({}, { pollTimeoutMs: value })).toThrow(/finite positive/);
    }
  });

  it('accepts finite positive poll timings and defaults them when omitted', () => {
    expect(() => client({}, { pollIntervalMs: 250, pollTimeoutMs: 1_000 })).not.toThrow();
    expect(() => client({}, { pollIntervalMs: 0.5 })).not.toThrow();
    expect(() =>
      client({}, { pollIntervalMs: 2_147_483_647, pollTimeoutMs: 2_147_483_647 }),
    ).not.toThrow();
    expect(() => new SplitStreamClient({ ...CONFIG, server: fakeServer({}) })).not.toThrow();
  });

  it('validates retry options and rejects an inverted delay range', () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3' as unknown as number]) {
      expect(() => client({}, { submitRetryAttempts: value })).toThrow(/submitRetryAttempts/);
    }
    for (const value of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2_147_483_648,
      '100' as unknown as number,
    ]) {
      expect(() => client({}, { submitRetryBaseDelayMs: value })).toThrow(/submitRetryBaseDelayMs/);
      expect(() => client({}, { submitRetryMaxDelayMs: value })).toThrow(/submitRetryMaxDelayMs/);
    }
    expect(() =>
      client({}, { submitRetryBaseDelayMs: 1_000, submitRetryMaxDelayMs: 500 }),
    ).toThrow(/greater than or equal/);
    expect(() =>
      client({}, { submitRetryAttempts: 1, submitRetryBaseDelayMs: 1, submitRetryMaxDelayMs: 2 }),
    ).not.toThrow();
  });
});

describe('simulation source', () => {
  it('defaults to the all-zero account in the built simulation transaction', async () => {
    let source: string | undefined;
    const subject = client({
      simulateTransaction: async (tx) => {
        if (!(tx instanceof Transaction)) throw new Error('expected a transaction');
        source = tx.source;
        return simulationSuccess(nativeToScVal(1n, { type: 'i128' }));
      },
    });
    await subject.getBalance(CONTRIBUTOR);
    expect(source).toBe(StrKey.encodeEd25519PublicKey(new Uint8Array(32)));
  });

  it('uses a custom simulation source in the built simulation transaction', async () => {
    const simulationSource = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11)).publicKey();
    const sources: string[] = [];
    const subject = client(
      {
        simulateTransaction: async (tx) => {
          if (!(tx instanceof Transaction)) throw new Error('expected a transaction');
          sources.push(tx.source);
          return simulationSuccess(nativeToScVal(1n, { type: 'i128' }));
        },
      },
      { simulationSource },
    );
    await subject.getBalance(CONTRIBUTOR);
    await subject.getTotalCredited();
    expect(sources).toEqual([simulationSource, simulationSource]);
  });
});

describe('read methods', () => {
  it('decodes a bigint balance', async () => {
    const simulate = vi.fn(async () => simulationSuccess(nativeToScVal(400_000_000n, { type: 'i128' })));
    const subject = client({ simulateTransaction: simulate });
    await expect(subject.getBalance(CONTRIBUTOR)).resolves.toBe(400_000_000n);
    expect(simulate).toHaveBeenCalledOnce();
  });

  it('rejects a malformed contributor address before hitting the network', async () => {
    const simulate = vi.fn();
    const subject = client({ simulateTransaction: simulate });
    await expect(subject.getBalance('not-an-address')).rejects.toThrow(SplitStreamError);
    expect(simulate).not.toHaveBeenCalled();
  });

  it('returns null for an unposted cycle and keeps getCycleRoot compatible', async () => {
    const subject = client({
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    await expect(subject.getCycleInfo(3)).resolves.toBeNull();
    await expect(subject.getCycleRoot(3)).resolves.toBeNull();
  });

  it('decodes get_cycle_info, including the challenge window', async () => {
    const subject = client({
      simulateTransaction: async () => simulationSuccess(cycleInfoScVal()),
    });
    await expect(subject.getCycleInfo(3)).resolves.toEqual({
      cycleId: 3,
      root: '07'.repeat(32),
      totalAmount: 5_000_000_000n,
      postedAt: 1_700_000_000n,
      claimsStarted: false,
      replaced: false,
      claimsOpenAt: 1_700_086_400n,
    });
    await expect(subject.getCycleRoot(3)).resolves.toBe('07'.repeat(32));
  });

  it('wraps malformed get_cycle_info data as a SplitStreamError with its parse cause', async () => {
    const subject = client({
      simulateTransaction: async () =>
        simulationSuccess(cycleInfoScVal({ root: new Uint8Array([1]) })),
    });
    const error = await subject.getCycleInfo(3).catch((caught: unknown) => caught);

    expectOnChainDecodeError(
      error,
      'Failed to decode on-chain get_cycle_info response for cycle 3',
      'get_cycle_info returned a root that is not 32 bytes of hex',
    );
  });

  it('decodes claim status', async () => {
    const subject = client({
      simulateTransaction: async () => simulationSuccess(nativeToScVal(true, { type: 'bool' })),
    });
    await expect(subject.hasClaimed(3, CONTRIBUTOR)).resolves.toBe(true);
  });

  it('keeps a cycle id above Number.MAX_SAFE_INTEGER exact when reading', async () => {
    const large = 18_446_744_073_709_551_615n;
    let captured: Transaction | FeeBumpTransaction | undefined;
    const subject = client({
      simulateTransaction: async (tx) => {
        captured = tx;
        return simulationSuccess(cycleInfoScVal());
      },
    });

    const info = await subject.getCycleInfo(large);
    expect(info?.cycleId).toBe(large);
    expect(invocationArgs(captured as Transaction)[0]).toMatchObject({ type: 'scvU64', u64: large });

    await expect(subject.getCycleRoot(large)).resolves.toBe('07'.repeat(32));

    const claimed = client({
      simulateTransaction: async (tx) => {
        captured = tx;
        return simulationSuccess(nativeToScVal(true, { type: 'bool' }));
      },
    });
    await expect(claimed.hasClaimed(large, CONTRIBUTOR)).resolves.toBe(true);
    expect(invocationArgs(captured as Transaction)[0]).toMatchObject({ type: 'scvU64', u64: large });
  });

  it('rejects unsafe or out-of-range cycle ids before hitting the network', async () => {
    const simulate = vi.fn();
    const subject = client({ simulateTransaction: simulate });
    const unsafe = Number.MAX_SAFE_INTEGER + 2;

    await expect(subject.getCycleInfo(unsafe)).rejects.toThrow(/safe integer/);
    await expect(subject.getCycleRoot(unsafe)).rejects.toThrow(/safe integer/);
    await expect(subject.hasClaimed(unsafe, CONTRIBUTOR)).rejects.toThrow(/safe integer/);
    await expect(subject.buildClaimTx(CONTRIBUTOR, unsafe, 1n, [])).rejects.toThrow(/safe integer/);
    await expect(subject.getCycleInfo(U64_MAX + 1n)).rejects.toThrow(/unsigned 64-bit integer/);
    await expect(subject.getCycleInfo(-1)).rejects.toThrow(SplitStreamError);
    expect(simulate).not.toHaveBeenCalled();
  });

  it('returns null when no vesting schedule exists', async () => {
    const subject = client({
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    await expect(subject.getVesting(CONTRIBUTOR)).resolves.toBeNull();
  });

  it('decodes a vesting schedule', async () => {
    // Soroban structs arrive as a map with symbol keys, which is exactly what
    // `get_vesting` returns for a `VestingSchedule`.
    const retval = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total'),
        val: nativeToScVal(1_000_000n, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('claimed'),
        val: nativeToScVal(250_000n, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('start_ledger'),
        val: nativeToScVal(10, { type: 'u32' }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('duration_ledgers'),
        val: nativeToScVal(100, { type: 'u32' }),
      }),
    ]);
    const subject = client({ simulateTransaction: async () => simulationSuccess(retval) });
    await expect(subject.getVesting(CONTRIBUTOR)).resolves.toEqual({
      total: 1_000_000n,
      claimed: 250_000n,
      startLedger: 10,
      durationLedgers: 100,
    });
  });

  it('wraps malformed get_vesting data as a SplitStreamError with its parse cause', async () => {
    const retval = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total'),
        val: nativeToScVal('not-an-integer'),
      }),
    ]);
    const subject = client({
      simulateTransaction: async () => simulationSuccess(retval),
    });
    const error = await subject.getVesting(CONTRIBUTOR).catch((caught: unknown) => caught);

    expectOnChainDecodeError(
      error,
      `Failed to decode on-chain get_vesting response for ${CONTRIBUTOR}`,
      'vesting.total must be an integer string of base units, received "not-an-integer"',
    );
  });

  it('keeps RPC failures on the existing read error path', async () => {
    const subject = client({
      simulateTransaction: async () => {
        throw new Error('connection reset');
      },
    });
    const error = await subject.getCycleInfo(3).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SplitStreamError);
    if (!(error instanceof SplitStreamError)) throw new Error('expected SplitStreamError');
    expect(error.message).toBe('reading cycle 3 info: connection reset');
    expect(error.details).toBe('connection reset');
    expect(error.message).not.toContain('decode');
    expect(error.cause).toBeUndefined();
  });

  it('reads token decimals and the vault reserve from the token contract', async () => {
    const simulate = vi.fn(async () => simulationSuccess(nativeToScVal(6, { type: 'u32' })));
    const subject = client({ simulateTransaction: simulate });
    await expect(subject.getTokenDecimals()).resolves.toBe(6);

    const reserve = 5_000_000_000n;
    const subject2 = client({
      simulateTransaction: async () => simulationSuccess(nativeToScVal(reserve, { type: 'i128' })),
    });
    await expect(subject2.getReserveBalance()).resolves.toBe(reserve);
  });

  it('reads token symbol from string and bytes responses and surfaces errors', async () => {
    expect(TOKEN_METHODS.symbol).toBe('symbol');

    const calledMethods: string[] = [];
    const subjectStr = client({
      simulateTransaction: async (tx) => {
        const operation = tx.operations[0];
        if (
          operation?.type === 'invokeHostFunction' &&
          operation.func.type === 'hostFunctionTypeInvokeContract'
        ) {
          calledMethods.push(operation.func.invokeContract.functionName.toString());
        }
        return simulationSuccess(nativeToScVal('USDC', { type: 'string' }));
      },
    });
    await expect(subjectStr.getTokenSymbol()).resolves.toBe('USDC');
    expect(calledMethods).toEqual(['symbol']);

    const subjectBytes = client({
      simulateTransaction: async () =>
        simulationSuccess(xdr.ScVal.scvBytes(new TextEncoder().encode('SPLIT'))),
    });
    await expect(subjectBytes.getTokenSymbol()).resolves.toBe('SPLIT');

    const subjectErr = client({
      simulateTransaction: async () => simulationError('HostError: missing symbol'),
    });
    await expect(subjectErr.getTokenSymbol()).rejects.toThrow(SplitStreamError);

    const subjectBad = client({
      simulateTransaction: async () => simulationSuccess(nativeToScVal(42, { type: 'u32' })),
    });
    await expect(subjectBad.getTokenSymbol()).rejects.toThrow(/string or bytes/);
  });

  it('reads the vault liability ledger and free funds', async () => {
    const methods: string[] = [];
    const subject = client({
      simulateTransaction: async (tx) => {
        const operation = tx.operations[0];
        if (
          operation?.type === 'invokeHostFunction' &&
          operation.func.type === 'hostFunctionTypeInvokeContract'
        ) {
          methods.push(operation.func.invokeContract.functionName.toString());
        }
        return simulationSuccess(nativeToScVal(123_456n, { type: 'i128' }));
      },
    });

    await expect(subject.getTotalCredited()).resolves.toBe(123_456n);
    await expect(subject.getVestingReserved()).resolves.toBe(123_456n);
    await expect(subject.getAvailableFunds()).resolves.toBe(123_456n);
    expect(methods).toEqual(['get_total_credited', 'get_vesting_reserved', 'get_available_funds']);
  });

  it('surfaces a contract error code from a failed simulation', async () => {
    const subject = client({
      simulateTransaction: async () =>
        simulationError('HostError: Error(Contract, #7)\ncontract called trap'),
    });
    await expect(subject.getBalance(CONTRIBUTOR)).rejects.toMatchObject({
      name: 'SplitStreamError',
      code: 7,
      codeName: 'InvalidProof',
    });
  });
});

describe('buildClaimTx', () => {
  it('returns an unsigned credit_claim invocation', async () => {
    const subject = client({
      getAccount: async () => new Account(CONTRIBUTOR, '42'),
      simulateTransaction: async () => simulationSuccess(nativeToScVal(1n, { type: 'i128' })),
    });

    const tx = await subject.buildClaimTx(CONTRIBUTOR, 3, 1_000n, ['00'.repeat(32)]);

    expect(tx.operations).toHaveLength(1);
    const operation = tx.operations[0];
    expect(operation?.type).toBe('invokeHostFunction');
    if (operation?.type !== 'invokeHostFunction') throw new Error('unexpected operation type');
    expect(operation.func.type).toBe('hostFunctionTypeInvokeContract');
    if (operation.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('unexpected host function type');
    }
    expect(operation.func.invokeContract.functionName.toString()).toBe('credit_claim');
    expect(operation.func.invokeContract.contractAddress.toXdr).toBeTypeOf('function');

    // splitstream-core declares cycle_id as u64. A u32 here fails at
    // simulation time, so the encoding is pinned explicitly.
    const args = operation.func.invokeContract.args;
    expect(args?.[1]?.type).toBe('scvU64');

    // The SDK never signs: no decorated signatures on the assembled tx.
    expect(tx.signatures).toHaveLength(0);

    // The assembled envelope round-trips, so it is a valid unsigned tx.
    const decoded = rpc.assembleTransaction(
      tx,
      simulationSuccess(nativeToScVal(1n, { type: 'i128' })),
    );
    expect(decoded).toBeDefined();
  });

  it('encodes a bigint cycle id above Number.MAX_SAFE_INTEGER exactly', async () => {
    const large = 18_446_744_073_709_551_615n;
    let captured: Transaction | FeeBumpTransaction | undefined;
    const subject = client({
      getAccount: async () => new Account(CONTRIBUTOR, '42'),
      simulateTransaction: async (tx) => {
        captured = tx;
        return simulationSuccess(xdr.ScVal.scvVoid());
      },
    });

    await subject.buildClaimTx(CONTRIBUTOR, large, 1_000n, ['00'.repeat(32)]);

    expect(invocationArgs(captured as Transaction)[1]).toMatchObject({ type: 'scvU64', u64: large });
  });

  it('builds distinct withdraw and claim_vested transactions', async () => {
    const subject = client({
      getAccount: async () => new Account(CONTRIBUTOR, '7'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });

    const methodOf = async (tx: Awaited<ReturnType<typeof subject.buildWithdrawTx>>): Promise<string> => {
      const operation = tx.operations[0];
      if (operation?.type !== 'invokeHostFunction') throw new Error('unexpected operation type');
      if (operation.func.type !== 'hostFunctionTypeInvokeContract') {
        throw new Error('unexpected host function type');
      }
      return operation.func.invokeContract.functionName.toString();
    };

    expect(await methodOf(await subject.buildWithdrawTx(CONTRIBUTOR))).toBe('withdraw');
    expect(await methodOf(await subject.buildClaimVestedTx(CONTRIBUTOR))).toBe('claim_vested');
  });

  it('applies configured transactionTimeoutSecs to built and simulated transactions', async () => {
    vi.useFakeTimers();
    const fixedMs = 1_700_000_000_000;
    const fixedSecs = Math.floor(fixedMs / 1000);
    vi.setSystemTime(fixedMs);
    try {
      const simulatedTimeBounds: Array<string | undefined> = [];
      const subject = client(
        {
          getAccount: async () => new Account(CONTRIBUTOR, '7'),
          simulateTransaction: async (tx) => {
            simulatedTimeBounds.push('timeBounds' in tx ? tx.timeBounds?.maxTime : undefined);
            return simulationSuccess(nativeToScVal(1n, { type: 'i128' }));
          },
        },
        { transactionTimeoutSecs: 120 },
      );

      await subject.getBalance(CONTRIBUTOR);
      const tx = await subject.buildClaimTx(CONTRIBUTOR, 3, 1_000n, ['00'.repeat(32)]);

      const expectedMaxTime = String(fixedSecs + 120);
      expect(simulatedTimeBounds).toEqual([expectedMaxTime, expectedMaxTime]);
      expect(tx.timeBounds?.maxTime).toBe(expectedMaxTime);
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts an empty proof for a single-leaf claim and rejects a negative amount', async () => {
    const subject = client({
      getAccount: async () => new Account(CONTRIBUTOR, '7'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    await expect(subject.buildClaimTx(CONTRIBUTOR, 3, 1n, [])).resolves.toBeDefined();
    await expect(subject.buildClaimTx(CONTRIBUTOR, 3, -1n, ['00'.repeat(32)])).rejects.toThrow(
      /must not be negative/,
    );
  });

  it('builds a one-entry manifest claim end to end with an empty proof vector', async () => {
    const amount = 1_000n;
    const manifest = parseManifest({
      cycleId: 3,
      generatedAt: '2026-09-01T00:00:00.000Z',
      poolAmount: amount.toString(),
      totalIssuesClosed: 1,
      dustRemainder: '0',
      merkleRoot: bytesToHex(merkleLeaf(CONTRIBUTOR, amount)),
      entries: [
        { github: 'ada', stellar: CONTRIBUTOR, issuesClosed: 1, amount: amount.toString() },
      ],
    });
    const claim = buildClaimProof(manifest, CONTRIBUTOR);
    expect(claim.proof).toEqual([]);
    expect(claim.rootMatches).toBe(true);

    const subject = client({
      getAccount: async () => new Account(CONTRIBUTOR, '7'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    const tx = await subject.buildClaimTx(CONTRIBUTOR, 3, claim.amount, claim.proof);

    const operation = tx.operations[0];
    if (operation?.type !== 'invokeHostFunction') throw new Error('unexpected operation type');
    if (operation.func.type !== 'hostFunctionTypeInvokeContract') {
      throw new Error('unexpected host function type');
    }
    expect(operation.func.invokeContract.functionName.toString()).toBe('credit_claim');
    const proofArg = operation.func.invokeContract.args?.[3];
    if (proofArg?.type !== 'scvVec') throw new Error('unexpected proof argument type');
    expect(proofArg.vec ?? []).toHaveLength(0);
  });

  it('reports an unfunded source account clearly', async () => {
    const subject = client({
      getAccount: async () => {
        throw new Error('Account not found: ' + CONTRIBUTOR);
      },
    });
    await expect(subject.buildClaimTx(CONTRIBUTOR, 3, 1n, ['00'.repeat(32)])).rejects.toThrow(
      /must exist and be funded/,
    );
  });
});

describe('buildClaimTx expectedRoot verification', () => {
  /**
   * We use the golden fixture so the proof/leaf/root values are cross-verified
   * by merkleGolden.test.ts as well. FIXTURE_ADDRESS_A, FIXTURE_AMOUNT_A, and
   * GOLDEN are declared at module scope above.
   */

  it('succeeds silently when expectedRoot matches the proof', async () => {
    const subject = client({
      getAccount: async () => new Account(FIXTURE_ADDRESS_A, '1'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, FIXTURE_AMOUNT_A, GOLDEN.proofA, {
        expectedRoot: GOLDEN.root3,
      }),
    ).resolves.toBeDefined();
  });

  it('throws SplitStreamError when the proof does not match the expectedRoot', async () => {
    const subject = client({
      getAccount: async () => new Account(FIXTURE_ADDRESS_A, '1'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    // Wrong root (all-zero) — proof is correct but root is wrong
    const wrongRoot = '00'.repeat(32);
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, FIXTURE_AMOUNT_A, GOLDEN.proofA, {
        expectedRoot: wrongRoot,
      }),
    ).rejects.toThrow(SplitStreamError);
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, FIXTURE_AMOUNT_A, GOLDEN.proofA, {
        expectedRoot: wrongRoot,
      }),
    ).rejects.toThrow(/proof verification failed/);
  });

  it('throws SplitStreamError when the amount is wrong (leaf mismatch)', async () => {
    const subject = client({
      getAccount: async () => new Account(FIXTURE_ADDRESS_A, '1'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    // Correct root but wrong amount → leaf is wrong → proof cannot match
    const wrongAmount = FIXTURE_AMOUNT_A + 1n;
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, wrongAmount, GOLDEN.proofA, {
        expectedRoot: GOLDEN.root3,
      }),
    ).rejects.toThrow(SplitStreamError);
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, wrongAmount, GOLDEN.proofA, {
        expectedRoot: GOLDEN.root3,
      }),
    ).rejects.toThrow(/proof verification failed/);
  });

  it('throws SplitStreamError when expectedRoot is not valid hex', async () => {
    const subject = client({
      getAccount: async () => new Account(FIXTURE_ADDRESS_A, '1'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, FIXTURE_AMOUNT_A, GOLDEN.proofA, {
        expectedRoot: 'not-a-root',
      }),
    ).rejects.toThrow(SplitStreamError);
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, FIXTURE_AMOUNT_A, GOLDEN.proofA, {
        expectedRoot: 'not-a-root',
      }),
    ).rejects.toThrow(/expectedRoot must be a 32-byte hex/);
  });

  it('skips verification when expectedRoot is omitted (backward compatible)', async () => {
    const subject = client({
      getAccount: async () => new Account(FIXTURE_ADDRESS_A, '1'),
      simulateTransaction: async () => simulationSuccess(xdr.ScVal.scvVoid()),
    });
    // No expectedRoot — no verification, should not throw
    await expect(
      subject.buildClaimTx(FIXTURE_ADDRESS_A, 7, FIXTURE_AMOUNT_A, ['00'.repeat(32)]),
    ).resolves.toBeDefined();
  });
});

describe('submitSigned', () => {
  const HASH = 'de'.repeat(32);
  const ENVELOPE = signedEnvelopeXdr();

  it('polls until the transaction is final', async () => {
    const getTransaction = vi
      .fn<rpc.Server['getTransaction']>()
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND } as never)
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.SUCCESS } as never);

    const subject = client({
      sendTransaction: async () =>
        ({ status: 'PENDING', hash: HASH, latestLedger: 1 }) as rpc.Api.SendTransactionResponse,
      getTransaction,
    });

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(getTransaction).toHaveBeenCalledTimes(2);
  });

  it('decodes the contract error when the transaction fails on-chain', async () => {
    const diagnostic = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: false,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: new xdr.ContractId(StrKey.decodeContract(VAULT_ID)),
        type: xdr.ContractEventType.contract,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({
            topics: [],
            data: xdr.ScVal.scvError(xdr.ScError.sceContract(6)),
          }),
        ),
      }),
    });

    const subject = client({
      sendTransaction: async () =>
        ({ status: 'PENDING', hash: HASH, latestLedger: 1 }) as rpc.Api.SendTransactionResponse,
      getTransaction: async () =>
        ({
          status: rpc.Api.GetTransactionStatus.FAILED,
          hash: HASH,
          diagnosticEventsXdr: [diagnostic],
        }) as never,
    });

    await expect(subject.submitSigned(ENVELOPE)).rejects.toMatchObject({
      code: 6,
      codeName: 'AlreadyClaimed',
    });
  });

  it('surfaces an immediate ERROR response from sendTransaction', async () => {
    const subject = client({
      sendTransaction: async () =>
        ({ status: 'ERROR', hash: HASH, latestLedger: 1 }) as rpc.Api.SendTransactionResponse,
    });
    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(/rejected the transaction/);
  });

  it('exhausts TRY_AGAIN_LATER retries with bounded delays, then reports the last hash', async () => {
    vi.useFakeTimers();
    try {
      const sendTransaction = vi.fn<rpc.Server['sendTransaction']>(
        async () =>
          ({
            status: 'TRY_AGAIN_LATER',
            hash: HASH,
            latestLedger: 1,
          }) as rpc.Api.SendTransactionResponse,
      );
      const subject = client(
        { sendTransaction },
        {
          submitRetryBaseDelayMs: 1_500,
          submitRetryMaxDelayMs: 1_500,
          random: () => 1,
        },
      );

      const outcome = subject.submitSigned(ENVELOPE).then(
        () => null,
        (error: unknown) => error,
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(sendTransaction).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_499);
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sendTransaction).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(sendTransaction).toHaveBeenCalledTimes(3);

      // No fourth attempt and no extra delay after the final rejection.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sendTransaction).toHaveBeenCalledTimes(3);
      expect(await outcome).toMatchObject({
        name: 'SplitStreamError',
        message: expect.stringContaining('TRY_AGAIN_LATER after 3 attempts'),
        details: `hash=${HASH}`,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a thrown transport error and reports it after exhausting attempts', async () => {
    const sendTransaction = vi.fn<rpc.Server['sendTransaction']>(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
    });
    const subject = client({ sendTransaction }, { sleep: async () => {} });

    await expect(subject.submitSigned(ENVELOPE)).rejects.toMatchObject({
      name: 'SplitStreamError',
      message: 'submitting the signed transaction: connect ECONNREFUSED 127.0.0.1:8000',
      details: 'connect ECONNREFUSED 127.0.0.1:8000',
    });
    expect(sendTransaction).toHaveBeenCalledTimes(3);
  });

  it.each(['DUPLICATE', 'PENDING'] as const)(
    'accepts a %s send status without retrying and polls until final',
    async (status) => {
      vi.useFakeTimers();
      try {
        const sendTransaction = vi.fn<rpc.Server['sendTransaction']>(
          async () =>
            ({ status, hash: HASH, latestLedger: 1 }) as rpc.Api.SendTransactionResponse,
        );
        const getTransaction = vi
          .fn<rpc.Server['getTransaction']>()
          .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND } as never)
          .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.SUCCESS } as never);
        const subject = client(
          { sendTransaction, getTransaction },
          { pollIntervalMs: 1_000, pollTimeoutMs: 5_000 },
        );

        const result = subject.submitSigned(ENVELOPE);
        await vi.advanceTimersByTimeAsync(0);
        expect(sendTransaction).toHaveBeenCalledTimes(1);
        expect(getTransaction).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1_000);
        await expect(result).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
        expect(sendTransaction).toHaveBeenCalledTimes(1);
        expect(getTransaction).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('gives up instead of hanging when a transaction never lands', async () => {
    const subject = client({
      sendTransaction: async () =>
        ({ status: 'PENDING', hash: HASH, latestLedger: 1 }) as rpc.Api.SendTransactionResponse,
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.NOT_FOUND, hash: HASH }) as never,
    });
    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(/timed out/);
  });

  it('rejects an envelope that is not a valid transaction', async () => {
    const subject = client({});
    await expect(subject.submitSigned('not-xdr')).rejects.toThrow(/could not decode/);
  });
});

describe('network passphrase verification', () => {
  it('checks getNetwork once and caches across concurrent and sequential calls', async () => {
    const getNetwork = vi.fn(async () => ({
      passphrase: Networks.TESTNET,
      protocolVersion: '22',
    }));
    const simulateTransaction = vi.fn(async () =>
      simulationSuccess(nativeToScVal(100n, { type: 'i128' })),
    );
    const getAccount = vi.fn(async () => new Account(CONTRIBUTOR, '1'));

    const subject = client({ getNetwork, simulateTransaction, getAccount });

    await Promise.all([subject.getBalance(CONTRIBUTOR), subject.getReserveBalance()]);
    await subject.buildWithdrawTx(CONTRIBUTOR);

    expect(getNetwork).toHaveBeenCalledTimes(1);
    expect(simulateTransaction).toHaveBeenCalledTimes(3);
  });

  it('fails before simulateTransaction or getAccount when RPC passphrase differs', async () => {
    const simulateTransaction = vi.fn();
    const getAccount = vi.fn();
    const subject = client({
      getNetwork: async () => ({
        passphrase: Networks.PUBLIC,
        protocolVersion: '22',
      }),
      simulateTransaction,
      getAccount,
    });

    await expect(subject.getBalance(CONTRIBUTOR)).rejects.toThrow(SplitStreamError);
    await expect(subject.getBalance(CONTRIBUTOR)).rejects.toThrow(
      new RegExp(`${Networks.TESTNET}.*${Networks.PUBLIC}`),
    );
    await expect(subject.buildWithdrawTx(CONTRIBUTOR)).rejects.toThrow(/network passphrase mismatch/);

    expect(simulateTransaction).not.toHaveBeenCalled();
    expect(getAccount).not.toHaveBeenCalled();
  });

  it('fails before sendTransaction when submitSigned encounters a passphrase mismatch', async () => {
    const sendTransaction = vi.fn();
    const subject = client({
      getNetwork: async () => ({
        passphrase: Networks.PUBLIC,
        protocolVersion: '22',
      }),
      sendTransaction,
    });

    await expect(subject.submitSigned(signedEnvelopeXdr())).rejects.toThrow(
      /network passphrase mismatch/,
    );
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it('surfaces getNetwork failures and retries on subsequent calls', async () => {
    const getNetwork = vi
      .fn<rpc.Server['getNetwork']>()
      .mockRejectedValueOnce(new Error('RPC unreachable'))
      .mockResolvedValueOnce({ passphrase: Networks.TESTNET, protocolVersion: '22' });
    const subject = client({
      getNetwork,
      simulateTransaction: async () => simulationSuccess(nativeToScVal(7, { type: 'u32' })),
    });

    await expect(subject.getTokenDecimals()).rejects.toThrow(/verifying RPC network passphrase/);
    await expect(subject.getTokenDecimals()).resolves.toBe(7);
    expect(getNetwork).toHaveBeenCalledTimes(2);
  });

  it('rejects an empty passphrase from getNetwork', async () => {
    const subject = client({
      getNetwork: async () => ({ passphrase: '', protocolVersion: '22' }),
    });
    await expect(subject.verifyNetwork()).rejects.toThrow(/did not report a network passphrase/);
  });

  it('skips getNetwork when verifyNetwork is false', async () => {
    const getNetwork = vi.fn();
    const subject = client(
      {
        getNetwork,
        simulateTransaction: async () => simulationSuccess(nativeToScVal(7, { type: 'u32' })),
      },
      { verifyNetwork: false },
    );

    await expect(subject.getTokenDecimals()).resolves.toBe(7);
    expect(getNetwork).not.toHaveBeenCalled();
  });
});

describe('sendWithRetry', () => {
  const HASH = 'ab'.repeat(32);
  const ENVELOPE = signedEnvelopeXdr();

  function successResponse(): rpc.Api.SendTransactionResponse {
    return { status: 'PENDING', hash: HASH, latestLedger: 1 } as rpc.Api.SendTransactionResponse;
  }

  function retryLaterResponse(): rpc.Api.SendTransactionResponse {
    return {
      status: 'TRY_AGAIN_LATER',
      hash: HASH,
      latestLedger: 1,
    } as rpc.Api.SendTransactionResponse;
  }

  function networkError(message = 'socket hang up', code = 'ECONNRESET'): Error {
    return Object.assign(new Error(message), { code });
  }

  function finalSuccess(): rpc.Server['getTransaction'] {
    return vi
      .fn<rpc.Server['getTransaction']>()
      .mockResolvedValue({ status: rpc.Api.GetTransactionStatus.SUCCESS } as never);
  }

  function recordingSleep(): {
    sleep: (ms: number) => Promise<void>;
    delays: number[];
  } {
    const delays: number[] = [];
    return {
      delays,
      sleep: async (ms: number) => {
        delays.push(ms);
      },
    };
  }

  it('submits successfully without retrying', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockResolvedValue(successResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it('retries a transient network failure and then succeeds', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(successResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(2);
    expect(delays).toHaveLength(1);
  });

  it('retries a network error carried in the cause chain', async () => {
    const fetchFailure = Object.assign(new TypeError('fetch failed'), {
      cause: networkError('connect ECONNREFUSED', 'ECONNREFUSED'),
    });
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValueOnce(fetchFailure)
      .mockResolvedValueOnce(successResponse());

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      { sleep: async () => {} },
    );

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  it('retries a generic network error without a transport code', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce(successResponse());

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      { sleep: async () => {} },
    );

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(2);
  });

  it('retries multiple consecutive transient failures and then succeeds', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValueOnce(networkError('read ECONNRESET'))
      .mockRejectedValueOnce(networkError('connect ETIMEDOUT', 'ETIMEDOUT'))
      .mockRejectedValueOnce(networkError('socket hang up'))
      .mockResolvedValueOnce(successResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      { sleep, submitRetryAttempts: 4 },
    );

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(4);
    expect(delays).toHaveLength(3);
  });

  it('retries TRY_AGAIN_LATER responses', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockResolvedValueOnce(retryLaterResponse())
      .mockResolvedValueOnce(retryLaterResponse())
      .mockResolvedValueOnce(successResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    expect(delays).toHaveLength(2);
  });

  it('shares the attempt budget across transport errors and TRY_AGAIN_LATER', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(retryLaterResponse())
      .mockRejectedValueOnce(networkError('connect ETIMEDOUT', 'ETIMEDOUT'))
      .mockResolvedValueOnce(successResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      { sleep, submitRetryAttempts: 4 },
    );

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(sendTransaction).toHaveBeenCalledTimes(4);
    expect(delays).toHaveLength(3);
  });

  it('grows retry delays exponentially when jitter is at its maximum', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(successResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      {
        sleep,
        random: () => 1,
        submitRetryAttempts: 4,
        submitRetryBaseDelayMs: 100,
        submitRetryMaxDelayMs: 1_000,
      },
    );

    await expect(subject.submitSigned(ENVELOPE)).resolves.toEqual({ hash: HASH, status: 'SUCCESS' });
    expect(delays).toEqual([100, 200, 400]);
  });

  it('applies jitter while staying within the maximum delay', async () => {
    const failingSend = () =>
      vi
        .fn<rpc.Server['sendTransaction']>()
        .mockRejectedValueOnce(networkError())
        .mockRejectedValueOnce(networkError())
        .mockRejectedValueOnce(networkError())
        .mockResolvedValueOnce(successResponse());

    const low = recordingSleep();
    const lowSubject = client(
      { sendTransaction: failingSend(), getTransaction: finalSuccess() },
      {
        sleep: low.sleep,
        random: () => 0,
        submitRetryAttempts: 4,
        submitRetryBaseDelayMs: 100,
        submitRetryMaxDelayMs: 1_000,
      },
    );
    await expect(lowSubject.submitSigned(ENVELOPE)).resolves.toEqual({
      hash: HASH,
      status: 'SUCCESS',
    });
    expect(low.delays).toEqual([50, 100, 200]);

    const capped = recordingSleep();
    const cappedSubject = client(
      { sendTransaction: failingSend(), getTransaction: finalSuccess() },
      {
        sleep: capped.sleep,
        random: () => 1,
        submitRetryAttempts: 4,
        submitRetryBaseDelayMs: 100,
        submitRetryMaxDelayMs: 150,
      },
    );
    await expect(cappedSubject.submitSigned(ENVELOPE)).resolves.toEqual({
      hash: HASH,
      status: 'SUCCESS',
    });
    expect(capped.delays).toEqual([100, 150, 150]);
    expect(Math.max(...capped.delays)).toBeLessThanOrEqual(150);
  });

  it('gives up after exhausting the retry-attempt limit on transport errors', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValue(networkError('socket hang up'));
    const { sleep, delays } = recordingSleep();

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      { sleep, submitRetryAttempts: 3 },
    );

    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(
      /submitting the signed transaction: socket hang up/,
    );
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    expect(delays).toHaveLength(2);
  });

  it('gives up after exhausting the retry-attempt limit on TRY_AGAIN_LATER', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockResolvedValue(retryLaterResponse());
    const { sleep, delays } = recordingSleep();

    const subject = client(
      { sendTransaction, getTransaction: finalSuccess() },
      { sleep, submitRetryAttempts: 3 },
    );

    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(
      /kept answering TRY_AGAIN_LATER after 3 attempts/,
    );
    expect(sendTransaction).toHaveBeenCalledTimes(3);
    expect(delays).toHaveLength(2);
  });

  it('fails immediately on decode errors', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValue(new Error('could not decode transaction envelope'));
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(
      /submitting the signed transaction: could not decode/,
    );
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it('fails immediately on validation errors', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValue(new Error('invalid transaction: bad sequence number'));
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(
      /submitting the signed transaction: invalid transaction/,
    );
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it('fails immediately on non-retryable transport errors', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValue(
        Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
      );
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow(/certificate has expired/);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it('does not retry a permanent SDK error', async () => {
    const sendTransaction = vi
      .fn<rpc.Server['sendTransaction']>()
      .mockRejectedValue(new SplitStreamError('invalid signed envelope'));
    const { sleep, delays } = recordingSleep();

    const subject = client({ sendTransaction, getTransaction: finalSuccess() }, { sleep });

    await expect(subject.submitSigned(ENVELOPE)).rejects.toThrow('invalid signed envelope');
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });
});
