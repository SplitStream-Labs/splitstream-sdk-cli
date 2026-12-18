# Changelog

All notable changes to `@splitstream/sdk` and `splitstream-cli` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
both packages use [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`splitstream claim --json`** prints one machine-readable result (plan,
  transaction hashes, status and error code) on stdout. It is non-interactive and
  requires `--yes`.

### Fixed

- **`report` writes atomically** and creates missing parent directories, so an
  interrupted write cannot leave a truncated report and `--out reports/cycle-3.md`
  no longer fails with a raw `ENOENT`.
- **`report` recomputes the Merkle root from the manifest rows** and flags a
  manifest whose entries were edited while `merkleRoot` was left unchanged.
- **`report` skips per-contributor `hasClaimed` reads** when the cycle has no
  posted root, so the "no root posted" warning is not buried under RPC errors.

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
