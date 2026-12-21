import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Verifies that both workspace packages and the latest released CHANGELOG
 * heading carry the same version.
 *
 *   npm run version:check
 */

const ROOT = resolve(import.meta.dirname, '..');

function readPackageVersion(dir) {
  const pkgPath = resolve(ROOT, dir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
    throw new Error(`${dir}/package.json has no version string`);
  }
  return pkg.version.trim();
}

function readLatestChangelogVersion() {
  const changelogPath = resolve(ROOT, 'CHANGELOG.md');
  const lines = readFileSync(changelogPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const bracketed = /^##\s+\[([^\]]+)\]\s*(?:-.*)?$/.exec(line);
    const plain = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*(?:-.*)?$/.exec(line);
    const value = (bracketed?.[1] ?? plain?.[1])?.trim();
    if (!value) continue;
    if (/^unreleased$/i.test(value)) continue;
    return value.replace(/^v/, '');
  }
  throw new Error('CHANGELOG.md has no released version heading (expected e.g. "## [0.2.0] - YYYY-MM-DD")');
}

const sdkVersion = readPackageVersion('packages/sdk');
const cliVersion = readPackageVersion('packages/cli');
const changelogVersion = readLatestChangelogVersion();

const mismatches = [];
if (sdkVersion !== cliVersion) {
  mismatches.push(`packages/sdk/package.json is ${sdkVersion}, packages/cli/package.json is ${cliVersion}`);
}
if (sdkVersion !== changelogVersion) {
  mismatches.push(`packages/sdk/package.json is ${sdkVersion}, latest CHANGELOG.md heading is ${changelogVersion}`);
}
if (cliVersion !== changelogVersion) {
  mismatches.push(`packages/cli/package.json is ${cliVersion}, latest CHANGELOG.md heading is ${changelogVersion}`);
}

if (mismatches.length > 0) {
  console.error('Version sync check FAILED:');
  for (const mismatch of mismatches) {
    console.error(`  - ${mismatch}`);
  }
  console.error('Bump packages/sdk/package.json, packages/cli/package.json and CHANGELOG.md together.');
  process.exit(1);
}

console.log(
  `Version sync OK: ${sdkVersion} (@splitstream/sdk, splitstream-cli, latest CHANGELOG.md heading)`,
);
