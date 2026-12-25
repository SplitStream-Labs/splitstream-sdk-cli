# Contributing to splitstream-sdk-cli

## Git workflow — non-negotiable

Same as splitstream-core and splitstream-actions:

- **Never `git add .`** — stage exactly what belongs to the change.
- **One commit per logical unit** — a feature, a fix, a doc, not a grab-bag.
- **Push immediately** after each commit; keep the branch short-lived.
- **Conventional commit format**: `feat(...)`, `fix(...)`, `test(...)`,
  `docs(...)`, `chore(...)`, `refactor(...)`.

## Non-negotiables checklist

- [ ] `parseManifest` reads the field names `splitstream-actions` actually
      writes (`entries`, `stellar`, `issuesClosed`, `totalIssuesClosed`,
      `dustRemainder`, `merkleRoot`) — never an invented shape.
- [ ] The Merkle scheme matches the frozen cross-repo contract: leaves are
      `sha256(ScVal(Address).toXDR() || ScVal(i128).toXDR())`, leaves are
      ordered by ascending Stellar public-key bytes, internal nodes are the
      sorted pair `sha256(min||max)`, and an unpaired node is promoted
      unchanged. The cross-repo golden test must stay green.
- [ ] Token decimals are read from the token contract at runtime
      (`getTokenDecimals`) — never from the manifest.
- [ ] All monetary amounts are `bigint`/strings, never JS `number`.
- [ ] `simulate` counts distinct issues closed by merged PRs with a closing
      keyword; no labels, size buckets or churn fallbacks exist anywhere.
- [ ] The CLI never signs on mainnet with a locally stored key, and never reads
      a signing key from a flag or a config file.

## Layout

```
packages/sdk/src/types.ts        manifest parsing + domain types
packages/sdk/src/merkleProof.ts  frozen leaf hashing + sorted-pair tree
packages/sdk/src/client.ts       typed Soroban client (never signs)
packages/cli/src/contributions.ts  count-based ingest + payout formula
packages/cli/src/commands/       simulate, status, claim, report
packages/cli/src/report.ts       markdown transparency report
```

## Development

Requires **Node.js >= 20** (CI uses the version in `.nvmrc`).

```bash
npm install
npm run build          # builds the SDK, then the CLI
npm run typecheck      # type-checks both workspaces without emitting
npm test               # runs both workspaces' vitest suites
npm run test:coverage  # runs tests with v8 coverage and enforces thresholds
npm run pack:check     # verifies npm pack --dry-run tarball contents after build
npm run check:packages # rebuilds, packs, and smoke-tests both tarballs
npm run version:check  # checks SDK, CLI and latest CHANGELOG heading agree
npm run audit:check    # fails on unallowlisted high/critical dependency advisories
# Live Testnet smoke test (off by default; free reads only, nothing is signed)
SPLITSTREAM_TESTNET_E2E=1 npm test -w @splitstream/sdk
```

Run the CLI straight from the build output:

```bash
node packages/cli/dist/index.js --help
```

CI runs typecheck, tests, build and packaging checks on Node 20 and 24, with
separate npm download cache keys for each major. `.nvmrc` stays on 24 for local
development. Use a current patch release of the selected Node major.

Both workspaces have a `prepack` lifecycle: `npm pack` and `npm publish` clean,
typecheck, test and rebuild the package before creating its tarball. The CLI
also builds the workspace SDK first. Run these commands from this monorepo
with development dependencies installed; do not pass `--ignore-scripts` when
releasing. `npm run check:packages` starts with missing/stale build output,
packs both workspaces, verifies their runtime and type entrypoints, and installs
the tarballs in a temporary consumer to import the SDK and run CLI help. It
needs npm registry access and `tar`; it does not publish anything.

## Testing

- `packages/sdk/test/` covers manifest parsing, amount math, XDR plumbing, the
  RPC client (with a stubbed server) and the Merkle scheme.
- `packages/sdk/test/merkleGolden.test.ts` is a **cross-repo** test: it loads
  `test/fixtures/merkle.golden.json` (copied verbatim from
  `splitstream-actions`) and a real-shaped manifest fixture, and proves this
  repo's proof reconstruction verifies against the other repo's committed root.
  It must never be "fixed" by editing the fixture — if it fails, the
  implementation has diverged and on-chain claims would fail `InvalidProof`.
- `packages/cli/test/` covers the commands and the count-based rule.

## Manifest format — frozen

The manifest written by `splitstream-actions` is the source of truth. See the
README's "Cycles and manifests" section for the exact shape. Do not add fields
(no `version`, no `tokenDecimals`) without changing the writer first.

## Releasing

Releases are automated via `.github/workflows/release.yml` when a version tag (`v*`) is pushed (or via manual `workflow_dispatch`):

1. Bump both package versions (`packages/sdk/package.json` and `packages/cli/package.json`) and add the matching heading to `CHANGELOG.md`.
2. Run `npm run version:check` to confirm the SDK version, CLI version and latest released changelog heading are identical. The same check runs in CI and in the release workflow.
3. Commit and push a matching `v<version>` tag.
4. The workflow runs `npm ci`, `npm run typecheck`, `npm test`, `npm run version:check`, and `npm run build`, verifies the tag matches `packages/sdk/package.json`, and publishes `@splitstream/sdk` with `--provenance` using `NPM_TOKEN`.

## Dependency audit policy

`npm run audit:check` runs `npm audit --json` against `package-lock.json` and
is enforced in CI on every pull request and on a weekly schedule.

- **High and critical advisories fail CI.** Fix them with `npm audit fix`, or
  bump the affected direct dependency when no in-range fix exists.
- **Moderate and low advisories are reported but do not fail CI.** They are
  shown in the job log so they stay visible without blocking routine work.
- **Temporary exceptions go in `scripts/audit-allowlist.json`.** Each entry must
  contain `package`, `advisory` (a GHSA id, or `"*"` for every advisory in that
  package), `reason`, and `expires` (`YYYY-MM-DD`). Expired entries do not
  suppress anything and are reported in the job log, so remove or renew them.
- Never remove or downgrade the gate to make a PR pass. Fix the dependency, or
  add a scoped, expiring allowlist entry in the same PR with a clear reason.

## Package Manager & Node.js

- Root `package.json` pins `packageManager` (`npm@10.9.2`) for Corepack consistency (`corepack enable`).
- Minimum supported Node.js version is `>=20` (`engines.node`); CI runs on Node.js 24.
