# splitstream-cli

Terminal cockpit for simulating, inspecting, claiming, and reporting on [SplitStream](https://github.com/SplitStream-Labs/splitstream-sdk-cli) contributor payouts on Stellar Soroban.

Built on [`@splitstream/sdk`](https://www.npmjs.com/package/@splitstream/sdk). Signing always happens locally on testnet (`SPLITSTREAM_DEV_SECRET_KEY`) or on a Ledger hardware wallet — never on mainnet with a local key, and never from a flag or config file.

## Install

```bash
npm install -g splitstream-cli
```

Requires **Node.js >= 20**.

## Commands

```bash
splitstream simulate --cycle 3 --pool 100000 --map handles.json
splitstream status --contributor GABC...XYZ
splitstream claim --cycle 3 --manifest manifests/cycle-3.json
splitstream report --cycle 3 --manifest manifests/cycle-3.json
```

| Command | Purpose |
| --- | --- |
| `simulate` | Dry-run pro-rata payouts from merged PRs and estimate `post_cycle_root` cost (offline; no RPC) |
| `status` | Inspect vault reserves, recent cycle records, and a contributor's balance/vesting/claims |
| `claim` | Reconstruct the Merkle proof and run the two-step `credit_claim` + `withdraw` pull payment |
| `report` | Generate a plain-markdown cycle transparency report |

Run `splitstream <command> --help` for all flags, or read the [CLI reference](https://splitstream.gitbook.io/splitstream-sdk-cli/cli-reference).

## License

MIT
