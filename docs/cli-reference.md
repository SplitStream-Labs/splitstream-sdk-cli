# CLI reference

The CLI installs as `splitstream` and is built on Commander. Every command ends
up in one place that turns an exception into a single readable line; raw stack
traces appear only with `--verbose`.

```bash
splitstream <command> [options]
splitstream <command> --help
```

## Global options

| Flag | Meaning |
| --- | --- |
| `-v, --verbose` | Print stack traces and raw RPC detail on failure |
| `-V, --version` | Output the version number |
| `-h, --help` | Display help for a command |

`splitstream` with no command lists the commands and examples.

## Commands

| Command | Needs chain config | Purpose |
| --- | --- | --- |
| `simulate` | no | Dry-run payout calculations against merged PRs |
| `status` | yes | Vault reserve, recent cycle distributions, contributor position |
| `claim` | yes | Claim a cycle allocation, and optionally withdraw it |
| `report` | yes | Generate the per-cycle markdown transparency report |
| `verify` | only with `--rpc-url` | Validate a manifest and optionally compare its root with the vault |

Configuration precedence is flags, then `SPLITSTREAM_*` environment variables,
then a JSON config file. `status`, `claim` and `report` accept
`--rpc-url <url>`, `--network-passphrase <passphrase>`, `--vault <id>` and
`--token <id>` to override the environment for one invocation. `simulate` does
not, because it never touches the chain.

`verify` runs locally without chain configuration when given `--manifest
<path>` (or `--repo` with `--cycle`). It checks manifest syntax, issue totals,
per-entry payout arithmetic, pool/dust totals, and the recomputed Merkle root.
Pass `--rpc-url` to compare the manifest root with the on-chain root; the
network passphrase and contract IDs must also be configured.

A command that fails prints one line and exits non-zero.

## `splitstream simulate`

Dry run over merged pull requests. Counts the distinct issues each contributor
closed, estimates the pro-rata payout, and estimates the cost of the eventual
`post_cycle_root` call. Never contacts RPC and never signs.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--cycle <id>` | — | Cycle id to simulate |
| `--manifest <path>` | — | Read cycle id and pool from a manifest file |
| `--repo <owner/name...>` | `origin` remote | Repository to read merged PRs from; repeatable |
| `--ref <ref>` | `main` | Git ref to read manifests from when `--repo` is remote |
| `--since <iso>` | previous cycle manifest | Cycle window lower bound, ISO 8601 |
| `--pool <amount>` | manifest | Pool size in whole tokens; overrides the manifest |
| `--decimals <n>` | `7` | Token decimals for display and `--pool` parsing, 0–38 |
| `--map <path>` | — | JSON map of GitHub handle → Stellar address |
| `--max-prs <n>` | `300` | Maximum merged pull requests to consider |
| `--json` | off | Print the result as JSON instead of a table |
| `--explain` | off | Print JSON with per-contributor PR and closing-issue provenance |

`--repo` may be repeated or take several values (`--repo a/b c/d`). With no
`--repo` at all, the `origin` remote of the working directory is used, and the
command fails with a clear message if it cannot determine one.

`--cycle` must be a non-negative integer, `--max-prs` a positive integer, and
`--since` a valid ISO 8601 timestamp; anything else is rejected before any
network call.

`--explain` prints JSON and adds a `provenance` array. Each contributor item contains
`github`, `repos`, and `pullRequests`; each pull request includes its `repo`,
`number`, `url`, `author`, and `closingIssues` (issue `number` and GitHub `url`).
Without `--explain`, the JSON schema is unchanged.

## `splitstream status`

Vault reserve, recent cycle distributions, and — with `--contributor` — a single
contributor's balance, vesting and claimed/pending/challenge-window cycles. The
reserve block separates the token balance on hand from credited and vesting
liabilities, and shows `get_available_funds` (the sweepable surplus).

| Flag | Default | Meaning |
| --- | --- | --- |
| `--contributor <G...>` | — | Contributor address to report on |
| `--cycle <id>` | — | Show a single cycle instead of a range |
| `--cycles <n>` | `5` | How many recent cycles to show, 1–200 |
| `--manifest <path>` | — | Manifest supplying the last cycle summary |
| `--repo <owner/name>` | — | Repository to fetch the manifest from |
| `--ref <ref>` | `main` | Git ref to read manifests from |
| `--json` | off | Print the result as JSON instead of tables |
| `--rpc-url <url>` | env | Override `SPLITSTREAM_RPC_URL` |
| `--network-passphrase <passphrase>` | env | Override `SPLITSTREAM_NETWORK_PASSPHRASE` |
| `--vault <id>` | env | Override `SPLITSTREAM_VAULT_CONTRACT_ID` |
| `--token <id>` | env | Override `SPLITSTREAM_TOKEN_CONTRACT_ID` |

Cycle ranges are anchored on the highest cycle id that has a manifest in
`manifests/`, so discovering recent cycles needs no extra contract call. A
manifest is optional context here: without one, status still prints chain state
and says so, because contributor-level breakdowns are not available on-chain.

## `splitstream claim`

Claims a cycle allocation and optionally withdraws it, as two separately signed
transactions.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--cycle <id>` | **required** | Cycle to claim (`u64` on-chain) |
| `--manifest <path>` | — | Manifest file for the cycle |
| `--repo <owner/name>` | — | Repository to fetch the manifest from |
| `--ref <ref>` | `main` | Git ref to read manifests from |
| `--contributor <address\|handle>` | signing wallet | Who is claiming |
| `--wallet <kind>` | prompt | Signing method: `local` or `hardware` |
| `-y, --yes` | off | Skip the confirmation prompt |
| `--force` | off | Proceed despite a root or total mismatch, or an open challenge window |
| `-y, --yes` | off | Skip both confirmations and withdraw after claiming |
| `--force` | off | Proceed despite a root mismatch or an open challenge window |
| `--no-withdraw` | withdraw offered | Stop after `credit_claim` |
| `--json` | off | Print one JSON result on stdout; non-interactive, requires `--yes` |
| `--rpc-url <url>` | env | Override `SPLITSTREAM_RPC_URL` |
| `--network-passphrase <passphrase>` | env | Override `SPLITSTREAM_NETWORK_PASSPHRASE` |
| `--vault <id>` | env | Override `SPLITSTREAM_VAULT_CONTRACT_ID` |
| `--token <id>` | env | Override `SPLITSTREAM_TOKEN_CONTRACT_ID` |

`--wallet` accepts only `local` or `hardware`. Without it you are prompted.
`--contributor` takes an address or a GitHub handle; without it the claimant is
the local testnet key if one is configured, otherwise the connected Ledger
device, matched against the manifest before anything is signed.
With `--yes`, both confirmation prompts are skipped and the command submits
`withdraw` after `credit_claim`. Pass `--no-withdraw` to leave the credited
balance in the vault. Without `--yes`, declining the withdrawal prompt leaves
the credit in the vault and does not submit a withdrawal.

### `claim --json`

`--json` is for automation. It never prompts, so it requires `--yes`, and in this
mode `--yes` approves both the `credit_claim` and the `withdraw` transaction
(pass `--no-withdraw` to stop after `credit_claim`). Stdout carries exactly one
JSON document; the human-readable progress goes to stderr. A refused or failed
claim prints the same document with `"ok": false` and still exits non-zero.

```json
{
  "schemaVersion": 1,
  "ok": true,
  "status": "success",
  "plan": {
    "network": "testnet",
    "cycleId": 3,
    "contributor": "G...",
    "github": "ada",
    "amount": "50000000",
    "tokenDecimals": 7,
    "manifestSource": "manifests/cycle-3.json",
    "computedRoot": "…",
    "manifestRoot": "…",
    "rootMatches": true,
    "onChainRoot": "…",
    "onChainRootMatches": true,
    "claimsOpen": true,
    "claimsOpenAt": "2026-09-02T00:00:00.000Z"
  },
  "transactions": [
    { "step": "credit_claim", "hash": "…", "explorerUrl": "https://…" },
    { "step": "withdraw", "hash": "…", "explorerUrl": "https://…" }
  ],
  "error": null
}
```

- `amount` is a base-unit integer string, never a float.
- `status` is `success`, `refused` (a safety check stopped the claim before
  signing), `already_claimed`, or `error`.
- On failure `error` is `{ "code", "message" }`. Refusal codes are
  `ROOT_MISMATCH`, `ON_CHAIN_ROOT_MISMATCH`, `CYCLE_NOT_POSTED`,
  `CHALLENGE_WINDOW_OPEN` and `ALREADY_CLAIMED`; anything else is `ERROR`.
- `plan` is `null` when the failure happened before the plan was built.

## `splitstream report`

Generates the per-cycle markdown transparency report.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--cycle <id>` | **required** | Cycle to report on |
| `--manifest <path>` | — | Manifest file for the cycle |
| `--repo <owner/name>` | — | Repository to fetch the manifest from |
| `--ref <ref>` | `main` | Git ref to read manifests from |
| `--out <path>` | `SPLITSTREAM_REPORT.md` | Output path; missing parent directories are created and the file is written atomically |
| `--concurrency <n>` | `5` | Parallel contract reads, 1–20 |
| `--stdout` | off | Print the report instead of writing it to disk |
| `--rpc-url <url>` | env | Override `SPLITSTREAM_RPC_URL` |
| `--network-passphrase <passphrase>` | env | Override `SPLITSTREAM_NETWORK_PASSPHRASE` |
| `--vault <id>` | env | Override `SPLITSTREAM_VAULT_CONTRACT_ID` |
| `--token <id>` | env | Override `SPLITSTREAM_TOKEN_CONTRACT_ID` |

`--concurrency` bounds the in-flight contract reads used to check each
contributor's claim status; a value outside 1–20 is rejected before the run.

The cycle summary includes when and from where the manifest was loaded, the
root check against the vault (stating when the on-chain root was challenged and
replaced), and the claim counts and root status reported from the structured
run result.
## `splitstream verify`

Validates a manifest offline, including its arithmetic and a locally
recomputed Merkle root. A vault comparison is optional and read-only.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--manifest <path>` | — | Manifest JSON file to validate |
| `--repo <owner/name\|path>` | — | Load the cycle manifest from a remote repository or local checkout |
| `--ref <ref>` | `main` | Git ref to read manifests from |
| `--cycle <id>` | — | Expected cycle id; required with `--repo` |
| `--rpc-url <url>` | — | Opt in to comparing the manifest root with the on-chain root |
| `--network-passphrase <passphrase>` | env | Override `SPLITSTREAM_NETWORK_PASSPHRASE` |
| `--vault <id>` | env | Override `SPLITSTREAM_VAULT_CONTRACT_ID` |
| `--token <id>` | env | Override `SPLITSTREAM_TOKEN_CONTRACT_ID` |

Any failed check is printed in the results table and exits non-zero. The
on-chain check only runs when `--rpc-url` is passed; the other network settings
may come from flags, environment variables, or config. If a manifest is loaded
from a path, its cycle id is used unless `--cycle` is also provided to assert
an expected id.

## Examples

```bash
splitstream simulate --cycle 3 --pool 100000 --map handles.json
splitstream simulate --repo owner/name --manifest manifests/cycle-3.json --json
splitstream status --contributor GABC...XYZ
splitstream status --cycles 10 --json
splitstream claim --cycle 3 --manifest manifests/cycle-3.json
splitstream claim --cycle 3 --repo owner/name --wallet hardware
splitstream report --cycle 3 --manifest manifests/cycle-3.json
splitstream report --cycle 3 --stdout > report.md
splitstream verify --manifest manifests/cycle-3.json
```
