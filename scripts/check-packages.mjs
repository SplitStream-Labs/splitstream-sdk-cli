import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'splitstream-packages-'));
const stale = '__stale_build__.js';
const run = (command, args, cwd = root) => exec(command, args, {
  cwd, maxBuffer: 16 * 1024 * 1024,
});

try {
  const archives = [];
  for (const workspace of ['sdk', 'cli']) {
    const directory = join(root, 'packages', workspace);
    const dist = join(directory, 'dist');
    // Exercise packaging with missing real output and a stale file. The
    // lifecycle must rebuild the former and discard the latter.
    await rm(dist, { recursive: true, force: true });
    await mkdir(dist);
    await writeFile(join(dist, stale), 'throw new Error("stale build");\n');
    await run('npm', [
      'pack', '--workspace', `./packages/${workspace}`, '--ignore-scripts=false',
      '--pack-destination', scratch,
    ]);
    const newArchives = (await readdir(scratch)).filter((name) =>
      name.endsWith('.tgz') && !archives.includes(join(scratch, name)));
    assert.equal(newArchives.length, 1, `expected one new tarball for ${workspace}`);
    const archive = join(scratch, newArchives[0]);
    const { stdout: listing } = await run('tar', ['-tzf', archive]);
    const files = new Set(listing.trim().split('\n').map((name) => name.replace(/^package\//, '')));
    for (const entry of ['dist/index.js', 'dist/index.d.ts']) {
      assert(files.has(entry), `${workspace} tarball is missing ${entry}`);
    }
    assert(!files.has(`dist/${stale}`), `${workspace} packed stale build output`);
    assert(![...files].some((file) => file.includes('.test.')), 'tests leaked into the package');
    archives.push(archive);
    const extracted = join(scratch, workspace);
    await mkdir(extracted);
    await run('tar', ['-xzf', archive, '-C', extracted]);
    // Validate actual archive contents, not just npm's file list.
    for (const entry of ['dist/index.js', 'dist/index.d.ts']) {
      assert((await readFile(join(extracted, 'package', entry))).length > 0, `empty ${entry}`);
    }
  }

  const consumer = join(scratch, 'consumer');
  await mkdir(consumer);
  await writeFile(join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...archives], consumer);
  await run(process.execPath, ['--input-type=module', '-e',
    'import { SplitStreamClient, parseManifest } from "@splitstream/sdk";' +
    'if (typeof SplitStreamClient !== "function" || typeof parseManifest !== "function") process.exit(1);',
  ], consumer);
  const { stdout } = await run(process.execPath, [
    join(consumer, 'node_modules/splitstream-cli/dist/index.js'), '--help',
  ], consumer);
  assert(stdout.includes('withdraw'), 'installed CLI is missing the withdraw command');
  console.log('Both fresh tarballs contain runtime/types, discard stale output, and run in an isolated consumer.');
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
