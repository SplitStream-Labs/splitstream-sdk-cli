# Changelog

All notable changes to `@splitstream/sdk` and `splitstream-cli` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
both packages use [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **`scValToHexOrNull` no longer turns numeric values into hex.** A `u32`,
  `u64` or `i128` used to be padded to 16 bytes, so a numeric root-like value
  silently became a plausible 32-character hex string. The helper now accepts
  only bytes and hex strings and throws on every other `ScVal`.
- **`simulate` validates and normalizes its address map.** Every `--map` entry
  is checked with the SDK's Stellar address validation, so an invalid value now
  fails with the offending handle and value instead of appearing as a mapped
  contributor. Map keys are normalized (trimmed, lowercased, leading `@`
  removed) by one helper shared with allocation estimation, conflicting
  duplicates are rejected instead of overwritten, and two handles pointing at
  the same Stellar address now fail before any payout is shown.
- **`estimatePostCycleRootCost` rejects invalid contributor counts.** It
  requires a non-negative safe integer, so negative, fractional, `NaN`,
  infinite and out-of-range counts no longer produce nonsensical fee estimates.

### Changed

- **`addressToScVal` validates the address first.** It accepts only a Stellar
  account (`G...`) or contract (`C...`) address and throws a `SplitStreamError`
  naming the argument for anything else: a typo, a bad checksum, or the wrong
  kind of key such as a muxed `M...` account. Before, these failed inside
  stellar-sdk at encode time, or were encoded when stellar-sdk accepted them. A
  secret seed passed by mistake is never echoed in the message. An optional
  second argument sets the argument name; the client passes `contributor` and
  `vaultContractId`.
- **Merkle proofs are built by leaf position.** `buildClaimProof` takes the
  contributor's position from an address index recorded while the tree is
  built, instead of scanning the leaves twice and matching leaf bytes.
  `merkleProofForLeaf` keeps its signature and now looks the leaf up in a
  per-tree index, built once, instead of a linear scan; with a repeated hash it
  still proves the first position.
- **`verifyMerkleProof` checks hash lengths.** The leaf, every proof element and
  the root must each be 32 bytes, or it throws a `SplitStreamError` naming the
  value. Before, a malformed proof could verify locally and then fail on-chain.
- **`buildMerkleTree` rejects duplicate addresses.** Passing the same Stellar
  address twice now throws a `SplitStreamError` listing the duplicates, matching
  `parseManifest`. `computeMerkleRoot` inherits the check.
- **`percentOf` validates `digits`.** It now throws a clear `Error` when
  `digits` is not an integer between 0 and 38, instead of a raw `RangeError`
  from `BigInt` or a misleading "token decimals" message.

### Added

- `merkleProofAtIndex(tree, index)` builds the proof for the leaf at a given
  position. It depends only on the position, so it stays correct when two
  leaves hash the same, and throws a `SplitStreamError` for an index outside the
  tree.
- `CycleId`, `U64_MAX` and `normalizeCycleId` are exported from the SDK. The
  CLI parses `--cycle` as a full `u64` and prints a large id as a decimal
  string in JSON output.
- Edge-case tests for `percentOf`, the byte helpers (`bytesToBase64`,
  `i128ToBytes`/`bytesToI128`, `hexToBytes`), and a snapshot of the
  `VAULT_METHODS`/`TOKEN_METHODS` entrypoint names checked against every
  client method.
- Regression tests for bigint cycle ids and for rejecting numeric root values.
- Dependabot configuration for the npm workspace and GitHub Actions.

## [0.2.0] - 2026-11-28

This release rebases both packages on the currently deployed `splitstream-core`
vault at `CB456KGXH4233BHW5BUEJMN6OJ4ZMWMPP3OXJU5HVQ2T2F7A7XHWLTAT`. The previous
`0.1.x` builds targeted an earlier draft of the contract, so their reads and
claims failed against the live Testnet deployment.

### Fixed

- **Cycles are `u64`.** Every read and transaction builder now encodes the cycle
  id as `u64`, so cycle ids are no longer truncated by a `u32` argument.
- **`get_cycle_info` replaces the removed `get_cycle_root`.** The SDK decodes the
  full `CycleInfo` record (`root`, `total_amount`, `posted_at`, `claims_started`,
  `replaced`) and derives `claimsOpenAt` from the 86,400-second challenge window.
  `getCycleRoot` remains as a compatibility alias.
- **Error codes match the deployed contract** (1 `NotInitialized` through
  19 `CycleTotalExceeded`), including `ClaimsNotYetOpen`, `InsufficientFreeFunds`
  and `CycleTotalExceeded`, so a failed transaction reports its real reason.
- **Liability reads** (`get_total_credited`, `get_vesting_reserved`,
  `get_available_funds`) are exposed on the client; `status` now separates the
  vault's on-hand token balance from the funds that are actually free to sweep.

### Added

- `claim` verifies the manifest against the vault before signing: it compares the
  recomputed root with the manifest root **and** with the on-chain root, and it
  refuses to submit while the 24-hour challenge window is still open. `--force`
  overrides each check and says so loudly.
- `status` reports cycle state (unposted, in challenge window, claims open,
  final/replaced) and surfaces malformed manifests instead of failing silently.
- `report` checks the manifest root against the on-chain root and records a
  warning in the generated markdown when they differ or when no root is posted.
- An opt-in live Testnet smoke test: `SPLITSTREAM_TESTNET_E2E=1 npm test -w @splitstream/sdk`.
  It only simulates reads, and its token assertions also need
  `SPLITSTREAM_TOKEN_CONTRACT_ID`.

### Changed

- README and the reference docs point at the current deployed vault address and
  document the `u64`/`get_cycle_info` ABI, the challenge window, and the split
  between on-hand and free funds.

### Upgrade notes

- Callers that passed a cycle id as a JS `number` keep working; ids above
  `2^32 - 1` are now representable.
- Code that assumed `getCycleRoot` mapped to an on-chain entrypoint should move
  to `getCycleInfo`, which surfaces the cycle's state and not just its root.
- Nothing about signing changed: the SDK still never signs, local keys remain
  testnet-only, and mainnet claims require a hardware wallet.
