import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Verifies the published tarball contents of every workspace package using
 * `npm pack --dry-run --json`.
 *
 * Run after `npm run build`:
 *   npm run pack:check
 */

const PACKAGES = [
  {
    workspace: '@splitstream/sdk',
    dir: 'packages/sdk',
    requiredFiles: [
      'package.json',
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/client.js',
      'dist/client.d.ts',
      'dist/types.js',
      'dist/types.d.ts',
      'dist/merkleProof.js',
      'dist/merkleProof.d.ts',
      'dist/errors.js',
      'dist/errors.d.ts',
      'dist/amounts.js',
      'dist/amounts.d.ts',
      'dist/bytes.js',
      'dist/bytes.d.ts',
      'dist/xdr.js',
      'dist/xdr.d.ts',
    ],
  },
  {
    workspace: 'splitstream-cli',
    dir: 'packages/cli',
    requiredFiles: [
      'package.json',
      'README.md',
      'LICENSE',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/commands/claim.js',
      'dist/commands/claim.d.ts',
      'dist/commands/report.js',
      'dist/commands/report.d.ts',
      'dist/commands/simulate.js',
      'dist/commands/simulate.d.ts',
      'dist/commands/status.js',
      'dist/commands/status.d.ts',
    ],
  },
];

/** Patterns that must never appear in a published tarball. */
const FORBIDDEN_PATTERNS = [
  { label: 'source map', pattern: /\.map$/i },
  { label: 'test directory', pattern: /(^|\/)(test|tests|__tests__|fixtures)\//i },
  { label: 'test file', pattern: /\.(test|spec)\.[cm]?[jt]sx?$/i },
  { label: 'raw TypeScript source', pattern: /^src\//i },
  { label: 'non-declaration .ts file', pattern: /(?<!\.d)\.ts$/i },
  { label: 'tsconfig file', pattern: /(^|\/)tsconfig(\..+)?\.json$/i },
  { label: 'vitest config', pattern: /(^|\/)vitest\.config\./i },
  { label: 'coverage output', pattern: /(^|\/)coverage\//i },
  { label: 'environment file', pattern: /(^|\/)\.env(\..+)?$/i },
  { label: 'tsbuildinfo cache', pattern: /\.tsbuildinfo$/i },
];

function normalizePkgTarget(target) {
  return target.replace(/^\.\//, '');
}

function collectDeclaredTargets(pkgJson) {
  const targets = new Set();
  if (typeof pkgJson.main === 'string') targets.add(normalizePkgTarget(pkgJson.main));
  if (typeof pkgJson.types === 'string') targets.add(normalizePkgTarget(pkgJson.types));
  if (typeof pkgJson.bin === 'string') {
    targets.add(normalizePkgTarget(pkgJson.bin));
  } else if (pkgJson.bin && typeof pkgJson.bin === 'object') {
    for (const value of Object.values(pkgJson.bin)) {
      if (typeof value === 'string') targets.add(normalizePkgTarget(value));
    }
  }
  const walkExports = (node) => {
    if (typeof node === 'string') {
      targets.add(normalizePkgTarget(node));
    } else if (node && typeof node === 'object') {
      for (const value of Object.values(node)) {
        walkExports(value);
      }
    }
  };
  if (pkgJson.exports) walkExports(pkgJson.exports);
  return [...targets];
}

function runNpmPackDryRun(workspace) {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const stdout = execFileSync(npmBin, ['pack', '--dry-run', '--json', '--ignore-scripts', '-w', workspace], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed) || parsed.length === 0 || !Array.isArray(parsed[0]?.files)) {
    throw new Error(`Unexpected npm pack --dry-run --json output for ${workspace}`);
  }
  return parsed[0];
}

let hasFailure = false;

for (const pkg of PACKAGES) {
  const pkgJsonPath = resolve(pkg.dir, 'package.json');
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const packResult = runNpmPackDryRun(pkg.workspace);
  const packedPaths = new Set(packResult.files.map((entry) => entry.path));
  const errors = [];

  // 1. Required files + declared package.json entrypoints
  const allRequired = new Set([...pkg.requiredFiles, ...collectDeclaredTargets(pkgJson)]);
  for (const required of allRequired) {
    if (!packedPaths.has(required)) {
      errors.push(`missing required file: ${required}`);
    }
  }

  // 2. Compiled JS and declaration parity under dist/
  const distJs = [...packedPaths].filter((p) => p.startsWith('dist/') && p.endsWith('.js'));
  const distDts = [...packedPaths].filter((p) => p.startsWith('dist/') && p.endsWith('.d.ts'));
  if (distJs.length === 0) {
    errors.push('no compiled dist/**/*.js files found in tarball');
  }
  if (distDts.length === 0) {
    errors.push('no TypeScript declaration dist/**/*.d.ts files found in tarball');
  }
  for (const jsPath of distJs) {
    const expectedDts = jsPath.replace(/\.js$/, '.d.ts');
    if (!packedPaths.has(expectedDts)) {
      errors.push(`missing declaration for ${jsPath}: expected ${expectedDts}`);
    }
  }
  for (const dtsPath of distDts) {
    const expectedJs = dtsPath.replace(/\.d\.ts$/, '.js');
    if (!packedPaths.has(expectedJs)) {
      errors.push(`orphan declaration without compiled JS: ${dtsPath}`);
    }
  }

  // 3. Forbidden files must not be packed
  for (const filePath of packedPaths) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.pattern.test(filePath)) {
        errors.push(`forbidden ${rule.label} packed: ${filePath}`);
      }
    }
  }

  if (errors.length > 0) {
    hasFailure = true;
    console.error(`FAIL ${pkg.workspace} (${packedPaths.size} files):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
  } else {
    console.log(
      `PASS ${pkg.workspace}: ${packedPaths.size} files (${packResult.unpackedSize} bytes unpacked, ${packResult.size} bytes packed)`,
    );
  }
}

if (hasFailure) {
  process.exit(1);
}
