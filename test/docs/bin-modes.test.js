//@ts-check
/**
 * @file Every `bin` a manifest declares is committed executable, starts
 * with a node shebang and sits at its package's root, and no other file of
 * a package is committed executable. npm sets the executable bit on a
 * workspace's bin targets during `npm ci`, so a target committed without
 * it is changed by a clean install: the checkout is then no longer the
 * tag. npm's packer marks a bin executable only when it sits at the
 * package root (it compares the bin with the entry's path minus its first
 * directory), so a bin deeper in the package, like any other file, packs
 * with the mode the checkout gave it: 0755 from a Linux checkout, 0644
 * from a Windows one, which has no executable bit. A root bin and
 * non-executable files pack alike on every platform.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Every tracked manifest in the repository's workspaces, and the root's. */
function manifests() {
  const listed = execFileSync('git', ['ls-files', '-z', 'package.json', 'packages/*/package.json', 'components/*/package.json'], { cwd: ROOT, encoding: 'utf8' });
  return listed.split('\0').filter(Boolean);
}

/** The committed mode of a tracked file, `null` when it is not tracked. @param {string} rel */
function committedMode(rel) {
  const line = execFileSync('git', ['ls-files', '-s', '--', rel], { cwd: ROOT, encoding: 'utf8' }).trim();
  return line === '' ? null : line.split(' ')[0];
}

describe('bin targets', () => {
  /** @type {Array<{ manifest: string, name: string, target: string }>} */
  const bins = [];
  for (const manifest of manifests()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, manifest), 'utf8'));
    const declared = typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : (pkg.bin ?? {});
    for (const [name, target] of Object.entries(declared)) {
      bins.push({ manifest, name, target: path.posix.join(path.posix.dirname(manifest), target) });
    }
  }

  it('are declared somewhere, so this check checks something', () => {
    assert.ok(bins.length >= 3, `found ${bins.length}`);
  });

  for (const { manifest, name, target } of bins) {
    it(`${name} (${manifest}) is committed executable with a node shebang`, () => {
      assert.strictEqual(committedMode(target), '100755', `${target} must be committed as 100755 (git update-index --chmod=+x)`);
      assert.match(fs.readFileSync(path.join(ROOT, target), 'utf8').split('\n')[0], /^#!\/usr\/bin\/env node\b/);
    });
    it(`${name} (${manifest}) sits at its package root, where npm packs it executable on every platform`, () => {
      assert.strictEqual(path.posix.dirname(target), path.posix.dirname(manifest), `${target} must be a file beside ${manifest}`);
    });
  }

  it('are the only executable files of the packages, so an archive is the same from any checkout', () => {
    const listed = execFileSync('git', ['ls-files', '-s', '-z', '--', 'packages', 'components'], { cwd: ROOT, encoding: 'utf8' });
    const targets = new Set(bins.map((bin) => bin.target));
    const executable = listed.split('\0').filter(Boolean)
      .map((line) => ({ mode: line.split(' ')[0], file: line.split('\t')[1] }))
      .filter(({ mode, file }) => mode === '100755' && !targets.has(file))
      .map(({ file }) => file);
    assert.deepStrictEqual(executable, [], 'commit these as 100644 (git update-index --chmod=-x)');
  });
});
