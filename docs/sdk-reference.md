# SDK reference

`@splitstream/sdk` is a thin, typed client over the deployed `splitstream-core`
vault, plus the manifest, Merkle, amount and XDR helpers the CLI is built from.
It is browser-safe: no `node:crypto`, no `commander`, no `inquirer`.

Design rules the package holds to:

- **The SDK never signs.** The `build*` methods return unsigned transactions;
  you sign them and hand them back to `submitSigned`.
- **Token amounts are `bigint` end to end.** Decimal strings appear only at
  display and parse boundaries.
- **Nothing is defaulted about the network.** Every network identity is a
  required option.

## `SplitStreamClient`

```ts
import { SplitStreamClient } from '@splitstream/sdk';

const client = new SplitStreamClient({
  rpcUrl: process.env.SPLITSTREAM_RPC_URL!,
  networkPassphrase: process.env.SPLITSTREAM_NETWORK_PASSPHRASE!,
  vaultContractId: process.env.SPLITSTREAM_VAULT_CONTRACT_ID!,
  tokenContractId: process.env.SPLITSTREAM_TOKEN_CONTRACT_ID!,
});
```

| Option | Required | Meaning |
| --- | --- | --- |
| `rpcUrl` | yes | Soroban RPC endpoint; must be an absolute http(s) URL |
| `networkPassphrase` | yes | Must match `rpcUrl`'s network |
| `vaultContractId` | yes | Deployed vault contract id (`C...`) |
| `tokenContractId` | yes | Payout token contract id (`C...`) |
| `server` | no | Inject an already-constructed `rpc.Server` (a test seam) |
| `serverOptions` | no | Options passed to `rpc.Server` when the client constructs its own server |
| `pollIntervalMs` | no | Poll interval while waiting for a submitted transaction; default `2000` |
| `pollTimeoutMs` | no | Give up after this long; default `60000` |
| `simulationSource` | no | `G...` account used as the source for read simulations; default all-zero account |
| `transactionTimeoutSecs` | no | Transaction validity window (seconds) passed to `TransactionBuilder.setTimeout`; must be a positive integer; default `30` |
| `verifyNetwork` | no | Verify `networkPassphrase` against the RPC server's `getNetwork()` before the first chain call; default `true` |
| `submitRetryAttempts` | no | Submission attempts, including the first; default `3` |
| `submitRetryBaseDelayMs` | no | Base delay for the bounded exponential backoff; default `500` |
| `submitRetryMaxDelayMs` | no | Upper bound on any single retry delay; default `8000` |
| `sleep` | no | Replace the retry timer (a test seam) |
| `random` | no | Jitter source in `[0, 1]` (a test seam) |

`serverOptions` has the installed Stellar SDK's `rpc.Server.Options` type. It
accepts `headers` (`Record<string, string>`), `timeout` (whole milliseconds per
request; `0` or unset means no limit), and `allowHttp` (default `false`). For a
private RPC endpoint, configure authentication and a request timeout like this:

```ts
const client = new SplitStreamClient({
  rpcUrl: 'https://private-rpc.example.com',
  networkPassphrase: process.env.SPLITSTREAM_NETWORK_PASSPHRASE!,
  vaultContractId: process.env.SPLITSTREAM_VAULT_CONTRACT_ID!,
  tokenContractId: process.env.SPLITSTREAM_TOKEN_CONTRACT_ID!,
  serverOptions: {
    headers: { Authorization: `Bearer ${process.env.RPC_TOKEN}` },
    timeout: 10_000,
  },
});
```

Set `allowHttp: true` only for HTTP endpoints such as a local development node.
These options apply only when `server` is not supplied.

The constructor validates all four required values up front and throws
`SplitStreamError` when one is missing or malformed, so a misconfigured client
fails immediately rather than at the first call.

### Read methods

Reads run a read-only simulation and decode the return value. They never need a
funded account. Each simulation transaction uses `simulationSource` as its
source; it defaults to the all-zero Stellar account. Set `simulationSource` to a
valid `G...` account when a read must be simulated from a specific source or
matched to the source the application uses. `build*` methods are unaffected and
continue to use the contributor's account.

| Method | Returns |
| --- | --- |
| `getBalance(contributor)` | Claimable balance in the vault, base units (`bigint`) |
| `getCycleInfo(cycleId)` | The vault's `CycleInfo`, or `null` if unposted |
| `getCycleRoot(cycleId)` | Published Merkle root, lowercase hex, or `null` if unposted |
| `hasClaimed(cycleId, contributor)` | Whether that contributor has pulled that cycle |
| `getVesting(contributor)` | `VestingInfo`, or `null` when there is no schedule |
| `getTokenDecimals()` | Decimals read from the token contract |
| `getTokenSymbol()` | Symbol read from the token contract (e.g. `USDC`) |
| `getReserveBalance()` | The vault's total token balance, including liabilities |
| `getTotalCredited()` | Sum of outstanding contributor pull-payment balances |
| `getVestingReserved()` | Outstanding vesting liability (`sum(total - claimed)`) |
| `getAvailableFunds()` | Tokens above liabilities — the most `execute_sweep` can move |
| `verifyNetwork()` | Queries `getNetwork()` and throws if the RPC passphrase differs from `networkPassphrase` |

`CycleInfo` mirrors the on-chain record: `root`, `totalAmount`, `postedAt`,
`claimsStarted`, `replaced` and the derived `claimsOpenAt` (`postedAt +
86_400s`). A posted root is not claimable until that 24-hour challenge window
elapses; `isClaimWindowOpen(info)` answers that question, and the contract
remains the authority (`ClaimsNotYetOpen`). Cycle ids are `u64` and the client
accepts `number | bigint`, encoding them as `u64`. Pass a `bigint` for an id
above `Number.MAX_SAFE_INTEGER`; an unsafe `number` is rejected rather than
rounded.

Addresses are validated as `G...` accounts before a call is made. No read
method enumerates contributors: the contract does not expose a contributor list.

### Unsigned transactions

| Method | Builds |
| --- | --- |
| `buildClaimTx(contributor, cycleId, amount, proof)` | `credit_claim` |
| `buildWithdrawTx(contributor)` | `withdraw` |
| `buildClaimVestedTx(contributor)` | `claim_vested` |

Each returns an assembled `Transaction` built from the contributor's account,
simulated and assembled (footprint and resource fees included) — and **unsigned**.
`buildClaimTx` rejects a negative amount before it touches the network. An empty
proof is valid for a single-leaf cycle: the leaf is its own root, so
`buildClaimProof` returns `[]` and the transaction carries an empty proof vector.
Only proof elements that are not full 32-byte hashes are rejected.

### Submitting

```ts
const tx = await client.buildClaimTx(address, 3, amount, proof); // unsigned
const signedXdr = await myWallet.sign(tx);                       // you sign it
const { hash, status } = await client.submitSigned(signedXdr);
```

`submitSigned` decodes the envelope against the client's network passphrase,
sends it, and polls until the transaction is final. Submission retries both
transient transport failures and `TRY_AGAIN_LATER` responses with bounded
exponential backoff plus jitter (three attempts by default), then fails with a
clear message rather than hanging. Decode, validation and other permanent
errors propagate immediately without a retry. A transaction that fails on-chain
raises `SplitStreamError` with the contract's numeric code decoded into its name
when the diagnostics carry one.

`VAULT_METHODS` and `TOKEN_METHODS` are exported as the entrypoint names the
client calls, so the wire surface is auditable from one place.

## Errors

`SplitStreamError` carries `code` (the numeric contract error, when the failure
came from the contract), `codeName` (its decoded name), `details` (the raw RPC,
XDR or decode-error message) and `cause` when one is supplied.
`getCycleInfo` and `getVesting` report malformed on-chain records as
`SplitStreamError`, with the original `ManifestParseError` in `cause`.
`contractError`, `parseContractErrorCode`,
`splitstreamErrorName` and `toSplitStreamError` are exported for callers that
need to classify a failure themselves.

Soroban reports contract failures as `Error(Contract, #N)` in diagnostics, so
the SDK carries a local copy of the vault's error enum —
`SPLITSTREAM_CONTRACT_ERRORS`. Anything not in the table is reported as
`UnknownSplitStreamError(<n>)` rather than guessed at. The table must be updated
in the same change that renumbers the contract: a stale table prints a
*misspelled* name, which is worse than an unknown code.

| Code | Name | Code | Name |
| ---: | --- | ---: | --- |
| 1 | `NotInitialized` | 11 | `NoSweepPending` |
| 2 | `AlreadyInitialized` | 12 | `InvalidAmount` |
| 3 | `Unauthorized` | 13 | `ClaimsNotYetOpen` |
| 4 | `CycleAlreadyPosted` | 14 | `ChallengeWindowClosed` |
| 5 | `CycleNotFound` | 15 | `RootAlreadyReplaced` |
| 6 | `AlreadyClaimed` | 16 | `ClaimsAlreadyStarted` |
| 7 | `InvalidProof` | 17 | `NoVestingSchedule` |
| 8 | `InsufficientBalance` | 18 | `InsufficientFreeFunds` |
| 9 | `InvalidShareTotal` | 19 | `CycleTotalExceeded` |
| 10 | `SweepNotReady` | | |

That table is a copy of the vault's enum, so it is owned by
[splitstream-core] — not by this repo.

## Manifests

```ts
import { parseManifest, findManifestEntry } from '@splitstream/sdk';

const manifest = parseManifest(JSON.parse(jsonText));
const entry = findManifestEntry(manifest, 'GABC...XYZ'); // address, or a handle
```

`parseManifest` validates and normalizes a raw manifest into a `Manifest`:
`cycleId`, `generatedAt`, `poolAmount`, `totalIssuesClosed`, `entries`,
`dustRemainder` and `merkleRoot`. It throws `ManifestParseError` naming the
offending field when something is wrong, and it refuses duplicate contributor
addresses. Amounts must be integer strings of base units: a JSON number beyond
the safe integer range is rejected rather than silently rounded.

Entry fields are `github`, `stellar`, `issuesClosed` and `amount`. `stellar` is
the `G...` account and `issuesClosed` is the count that produced the payout —
there is no `address` and no `points`. `merkleRoot` is canonical; `root` is
accepted only as a read-compatibility alias.

The manifest's shape, the payout rule and the Merkle leaf/tree format are all
owned by [splitstream-actions] — see its
[Manifest reference][actions-manifest]. This package parses that format and
reconstructs those proofs; it does not define them. `isValidStellarAddress`,
`isValidContractId`, `isValidRpcUrl`, `parseVesting` and `findManifestEntry` are exported
alongside the types (`Manifest`, `ManifestEntry`, `RawManifest`, `VestingInfo`,
`CycleInfo`), plus `parseCycleInfo`, `isClaimWindowOpen` and
`CLAIM_CHALLENGE_WINDOW_SECS`.

## Merkle proofs

`buildClaimProof(manifest, identifier)` is the one call contributors need: it
finds the entry, hashes its leaf, builds the tree and returns a `ClaimProof` with
`proof` (sibling hashes, lowercase hex), `leaf`, `leafIndex`, `computedRoot`,
`manifestRoot` and `rootMatches`.

The rest of the surface exists so the scheme can be checked locally:
`merkleLeaf`, `hashPair`, `buildMerkleTree`, `merkleProofForLeaf`,
`manifestToLeafInputs`, `computeMerkleRoot`, `computeManifestRoot` and
`verifyMerkleProof`. `hashPair` accepts only two 32-byte `Uint8Array` values and
throws `SplitStreamError` for any other length, so an invalid node can never
silently produce a root that disagrees with the contract.

`merkleProofAtIndex(tree, index)` is exported too: it builds a proof from the
leaf's position in `tree.leaves`, so it never depends on comparing hashes, and
throws a `SplitStreamError` for an index outside the tree.
`merkleProofForLeaf(tree, leaf)` is the same proof for callers holding the leaf
hash: it finds the position through a per-tree index built on the first call,
and if a hash repeats it proves the first position. `buildClaimProof` uses the
position recorded for the contributor's address while the tree is built.

`verifyMerkleProof` throws a `SplitStreamError` unless the leaf, every sibling
and the root are each exactly 32 bytes, the same `BytesN<32>` the vault accepts.
`buildMerkleTree` (and so `computeMerkleRoot`) throws one if the same Stellar
address appears twice, as `parseManifest` does, because a proof lookup could not
tell the two leaves apart.

The scheme is a port, and the port must stay byte-exact — a different leaf
pre-image, leaf order or odd-node rule fails every claim with `InvalidProof` even
though the manifest is correct. It is the frozen cross-repo contract shared with
[splitstream-actions] (which builds the root) and [splitstream-core] (which
verifies it):

```
leaf(stellar, amount) = SHA-256( ScVal(Address(stellar)).toXDR() || ScVal(i128(amount)).toXDR() )

Address XDR (44 bytes): u32(SCV_ADDRESS=18) | u32(SC_ADDRESS_TYPE_ACCOUNT=0) | u32(publickey ED25519=0) | ed25519(32)
i128 XDR    (20 bytes): u32(SCV_I128=10) | int64 hi | uint64 lo

node(a, b)             = SHA-256( min(a, b) || max(a, b) )
```

Leaves are ordered by ascending Stellar public-key bytes — not by leaf hash and
not by manifest row order — so the root is reproducible from the manifest alone.
An unpaired node is promoted unchanged (it is not hashed with itself), which is
why a proof may be shorter than the tree is tall.

SHA-256 comes from `@stellar/stellar-sdk`'s `hash`, which is pure JS, so this
path works in a browser too.

## Amounts

Amounts are `bigint` base units everywhere; these helpers exist for the display
and parse boundaries.

| Helper | Behaviour |
| --- | --- |
| `formatTokenAmount(value, decimals)` | Base units → decimal string, trailing zeros trimmed |
| `formatTokenAmountWithSeparators(value, decimals)` | The same, with thousands separators |
| `parseTokenAmount(input, decimals)` | Decimal string → base units; rejects excess precision instead of rounding |
| `percentOf(part, total, digits)` | Truncated percentage, pure integer arithmetic |
| `truncateAddress(address, leading, trailing)` | Shortens an address for table output |

Decimals must be an integer between 0 and 38. There is no `Number` conversion
anywhere in the amount path, so values above `Number.MAX_SAFE_INTEGER` survive
intact.

## Bytes and XDR

The byte helpers work on `Uint8Array` (never Node's `Buffer`):
`bytesToHex`, `hexToBytes`, `bytesEqual`, `compareBytes`, `concatBytes`,
`i128ToBytes`, `bytesToI128`, `bytesToBase64`, plus the
`ED25519_PUBLIC_KEY_BYTES` and `MERKLE_HASH_BYTES` constants. `i128ToBytes` and
`bytesToI128` throw `SplitStreamError` for out-of-range values and byte arrays
that are not 16 bytes.

The XDR helpers keep the rest of the package out of the XDR classes:
`addressToScVal`, `u32ToScVal`, `u64ToScVal`, `i128ToScVal`, `bytesToScVal`, `proofToScVal`,
`scValToNativeValue`, `scValToBigInt`, `scValToBool`, `scValToString`, `scValToHexOrNull`,
`isVoidScVal` and `findContractErrorCode`. `proofToScVal` accepts an empty proof
(single-leaf tree) and rejects a sibling hash that is not a full 32 bytes
locally, rather than letting the contract reject it.

`addressToScVal(address, name?)` accepts only a Stellar account (`G...`) or
contract (`C...`) address. Anything else, including a valid key of the wrong
kind such as a muxed `M...` account, throws a `SplitStreamError` that starts
with `name` (default `address`). A secret seed passed by mistake is not echoed
in the message.

`i128ToScVal(value)` requires a bigint in the range `-(2^127)` to `2^127 - 1`
and throws a `SplitStreamError` naming that range for any other value.

`findContractErrorCode(events, contractId?)` returns the first `SCE_CONTRACT`
error code. When `contractId` (`C...`) is given, it scans only events emitted by
that contract, so an error from another contract is not reported as a vault
error.

[splitstream-core]: https://splitstream.gitbook.io/splitstream-core/
[splitstream-actions]: https://splitstream.gitbook.io/splitstream-actions/
[actions-manifest]: https://splitstream.gitbook.io/splitstream-actions/manifest-reference
