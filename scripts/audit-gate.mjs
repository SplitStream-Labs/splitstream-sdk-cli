import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Dependency vulnerability gate.
 *
 * Runs `npm audit --json` against the lockfile and fails on any high or
 * critical advisory that is not covered by a valid entry in
 * `scripts/audit-allowlist.json`.
 *
 * Policy:
 *   - high and critical advisories block CI;
 *   - moderate and low advisories are reported but do not fail the gate;
 *   - an allowlist entry must name the package, the advisory (GHSA id, or "*"
 *     for a whole package), a reason and an expiry date (YYYY-MM-DD);
 *   - expired entries do not suppress anything and are reported.
 *
 *   npm run audit:check
 */

const ROOT = resolve(import.meta.dirname, '..');
const ALLOWLIST_PATH = resolve(ROOT, 'scripts/audit-allowlist.json');
const BLOCKING_SEVERITIES = new Set(['high', 'critical']);

function loadAllowlist() {
  if (!existsSync(ALLOWLIST_PATH)) return [];
  const parsed = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error('scripts/audit-allowlist.json must contain a JSON array');
  }
  const today = new Date().toISOString().slice(0, 10);
  return parsed.map((entry, index) => {
    if (
      !entry ||
      typeof entry.package !== 'string' ||
      typeof entry.advisory !== 'string' ||
      typeof entry.reason !== 'string' ||
      typeof entry.expires !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires)
    ) {
      throw new Error(
        `scripts/audit-allowlist.json entry ${index} needs package, advisory, reason and expires (YYYY-MM-DD)`,
      );
    }
    return { ...entry, expired: entry.expires < today };
  });
}

function runAudit() {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let stdout;
  try {
    stdout = execFileSync(npmBin, ['audit', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    stdout = error.stdout;
    if (!stdout) {
      throw new Error(`npm audit failed without JSON output: ${error.stderr || error.message}`);
    }
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error(`npm audit returned unparseable output: ${String(stdout).slice(0, 500)}`);
  }
  if (report.error) {
    throw new Error(`npm audit failed: ${report.error.summary ?? JSON.stringify(report.error)}`);
  }
  if (!report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    throw new Error('npm audit returned no vulnerabilities map');
  }
  return report;
}

function advisoryIds(vulnerability) {
  const ids = [];
  const titles = [];
  for (const via of vulnerability.via ?? []) {
    if (typeof via === 'string') continue;
    const ghsa = /GHSA-[a-z0-9-]+/i.exec(via.url ?? '')?.[0];
    ids.push(ghsa ?? `source:${String(via.source ?? via.title ?? 'unknown')}`);
    titles.push(via.title ?? ghsa ?? 'unknown advisory');
  }
  return { ids, titles };
}

const allowlist = loadAllowlist();
const report = runAudit();

const blocking = [];
const advisory = [];

for (const [name, vulnerability] of Object.entries(report.vulnerabilities)) {
  const severity = String(vulnerability.severity ?? 'unknown').toLowerCase();
  const { ids, titles } = advisoryIds(vulnerability);
  const entry = { name, severity, ids, titles };
  if (BLOCKING_SEVERITIES.has(severity)) {
    blocking.push(entry);
  } else {
    advisory.push(entry);
  }
}

for (const entry of allowlist.filter((item) => item.expired)) {
  console.warn(
    `WARN allowlist entry for ${entry.package} (${entry.advisory}) expired on ${entry.expires}; it no longer suppresses anything`,
  );
}

const activeAllowlist = allowlist.filter((entry) => !entry.expired);
const failures = [];

for (const vulnerability of blocking) {
  const covering = activeAllowlist.filter(
    (entry) =>
      entry.package === vulnerability.name &&
      (entry.advisory === '*' || vulnerability.ids.includes(entry.advisory)),
  );
  const covered =
    covering.some((entry) => entry.advisory === '*') ||
    (vulnerability.ids.length > 0 &&
      vulnerability.ids.every((id) => covering.some((entry) => entry.advisory === id)));
  if (!covered) {
    failures.push(vulnerability);
  }
}

if (advisory.length > 0) {
  console.log(
    `Non-blocking advisories (below "high"): ${advisory
      .map((entry) => `${entry.name} (${entry.severity})`)
      .join(', ')}`,
  );
}

if (failures.length > 0) {
  console.error('Dependency audit FAILED: unallowlisted high/critical advisories found:');
  for (const failure of failures) {
    const detail = failure.titles.length > 0 ? ` - ${failure.titles.join('; ')}` : '';
    console.error(
      `  - ${failure.name} [${failure.severity}] ${failure.ids.join(', ') || '(transitive)'}${detail}`,
    );
  }
  console.error(
    'Run `npm audit fix` (or update the dependency). Temporary exceptions belong in scripts/audit-allowlist.json with a reason and expiry.',
  );
  process.exit(1);
}

const allowedBlocking = blocking.length - failures.length;
console.log(
  `Dependency audit OK: 0 unallowlisted high/critical advisories` +
    (allowedBlocking > 0 ? ` (${allowedBlocking} allowlisted)` : ''),
);
