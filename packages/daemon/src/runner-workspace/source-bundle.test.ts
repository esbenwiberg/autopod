import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRunnerSourceBundle, SOURCE_BUNDLE_LIMITS as limits } from './source-bundle.js';

let fixture: string;
let checkout: string;
let bare: string;

function git(directory: string, args: string[], input?: string | Buffer): string {
  return execFileSync('git', ['-C', directory, ...args], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function write(path: string, data: string | Buffer, mode?: number): void {
  const file = join(checkout, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data, { mode });
}

function commit(): string {
  git(checkout, ['add', '--all']);
  git(checkout, ['commit', '-m', 'Fixture source']);
  return git(checkout, ['rev-parse', 'HEAD']);
}

function makeBare(): void {
  git(fixture, ['clone', '--bare', '--local', checkout, bare]);
}

function bundle(sourceCommit: string, reviewedPaths: readonly string[], gitDir = bare) {
  return buildRunnerSourceBundle({
    repository: { objectDirectory: join(gitDir, 'objects') },
    sourceCommit,
    reviewedPaths,
  });
}

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'runner-source-test-'));
  checkout = join(fixture, 'checkout');
  bare = join(fixture, 'fixture.git');
  git(fixture, ['init', '--object-format=sha1', '--template=', checkout]);
});

afterEach(() => {
  rmSync(fixture, { recursive: true, force: true });
});

describe('runner workspace source bundle', () => {
  it('pins real bare objects and includes only reviewed bytes in stable order', async () => {
    write('src/main.ts', 'export const value = "é";\r\n');
    write('README.md', 'Fixture\n');
    write('src/empty.ts', '');
    write('src/extra.ts', 'extra');
    write('.gitignore', 'ignored.ts\n');
    const first = commit();
    write('src/main.ts', 'export const value = "second";\n');
    const second = commit();
    makeBare();
    expect(git(bare, ['rev-parse', '--is-bare-repository'])).toBe('true');
    git(bare, ['gc']);
    const paths = ['src/main.ts', 'README.md', 'src/empty.ts'];
    const original = await bundle(first, paths);
    write('src/main.ts', 'dirty checkout');
    write('untracked.ts', 'untracked checkout');
    git(bare, ['replace', first, second]);
    // The source repository config must never be consulted.
    writeFileSync(join(bare, 'config'), '[syntactically broken\n');
    expect(await bundle(first, [...paths].reverse())).toEqual(original);
    expect(await bundle(first, paths, join(checkout, '.git'))).toEqual(original);
    await expect(bundle(first, ['untracked.ts'], join(checkout, '.git'))).rejects.toThrow(
      'runner-source-path-missing',
    );

    const readme = Buffer.from('Fixture\n');
    const source = Buffer.from('export const value = "é";\r\n');
    const expected = Buffer.concat([readme, source]);
    const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    expect(original.bytes).toEqual(expected);
    expect(JSON.parse(original.manifest.toString())).toEqual({
      version: 1,
      sourceCommit: first,
      files: [
        { path: 'README.md', size: readme.length, sha256: sha256(readme) },
        { path: 'src/empty.ts', size: 0, sha256: sha256(Buffer.alloc(0)) },
        { path: 'src/main.ts', size: source.length, sha256: sha256(source) },
      ],
    });
    expect(original.bundleId).toBe(
      sha256(
        Buffer.concat([Buffer.from('autopod-runner-source-v1\0'), original.manifest, expected]),
      ),
    );
    const changed = await bundle(second, paths);
    expect(changed.bytes.toString()).toBe('Fixture\nexport const value = "second";\n');
    expect(JSON.parse(changed.manifest.toString()).sourceCommit).toBe(second);
    expect(changed.bundleId).not.toBe(original.bundleId);
  });

  it('rejects unsafe or ambiguous policy paths and nonliteral commit inputs', async () => {
    const oid = '1'.repeat(40);
    for (const path of [
      '/main.ts',
      '../main.ts',
      './main.ts',
      'src//main.ts',
      'src/../main.ts',
      'src\\main.ts',
      'src/*.ts',
      ':(literal)main.ts',
      'main.ts\n',
      'main.ts\0',
      '.GIT/config.ts',
      '.config/main.ts',
      'node_modules/main.ts',
      'Vendor/main.ts',
      'CON.ts',
      'é.ts',
      'backup.tar',
      'requirements.txt',
      `${'x'.repeat(limits.pathBytes)}.ts`,
      `${'a/'.repeat(limits.pathDepth)}main.ts`,
    ]) {
      await expect(bundle(oid, [path])).rejects.toThrow('runner-source-invalid-path');
    }
    for (const paths of [
      ['a.ts', 'a.ts'],
      ['a.ts', 'A.ts'],
      ['a.ts', 'A.ts/main.ts'],
    ]) {
      await expect(bundle(oid, paths)).rejects.toThrow('runner-source-ambiguous-path');
    }
    for (const revision of ['HEAD', oid.slice(0, 7), `${oid}\n`, `${oid}^{tree}`]) {
      await expect(bundle(revision, ['a.ts'])).rejects.toThrow('runner-source-invalid-commit');
    }
    await expect(bundle(oid, [])).rejects.toThrow('runner-source-file-count');
    await expect(bundle(oid, Array(limits.files + 1).fill('a.ts'))).rejects.toThrow(
      'runner-source-file-count',
    );
  });

  it('rejects missing objects, nonregular modes, and non-text blobs', async () => {
    write('valid.ts', 'value');
    write('exec.ts', 'value', 0o755);
    write('bad.ts', Buffer.from([0xff]));
    write('binary.ts', Buffer.from([0x41, 0, 0x42]));
    write('folder.ts/entry.ts', 'value');
    symlinkSync('valid.ts', join(checkout, 'link.ts'));
    const base = commit();
    git(checkout, ['update-index', '--add', '--cacheinfo', `160000,${base},module.ts`]);
    git(checkout, ['commit', '-m', 'Gitlink fixture']);
    const head = git(checkout, ['rev-parse', 'HEAD']);
    makeBare();
    for (const path of [
      'link.ts',
      'exec.ts',
      'folder.ts',
      'module.ts',
      'link.ts/entry.ts',
      'module.ts/entry.ts',
    ]) {
      await expect(bundle(head, [path])).rejects.toThrow('runner-source-path-mode');
    }
    for (const path of ['bad.ts', 'binary.ts']) {
      await expect(bundle(head, [path])).rejects.toThrow('runner-source-not-text');
    }
    await expect(bundle(head, ['Valid.ts'])).rejects.toThrow('runner-source-path-missing');
    await expect(bundle('1'.repeat(40), ['valid.ts'])).rejects.toThrow(
      'runner-source-object-missing-or-wrong-type',
    );
    const tree = git(bare, ['rev-parse', `${head}^{tree}`]);
    await expect(bundle(tree, ['valid.ts'])).rejects.toThrow(
      'runner-source-object-missing-or-wrong-type',
    );
    writeFileSync(join(bare, 'objects', 'info', 'alternates'), join(checkout, '.git', 'objects'));
    await expect(bundle(head, ['valid.ts'])).rejects.toThrow('runner-source-alternates-forbidden');
  });

  it('rejects case-ambiguous tree entries even when an exact name exists', async () => {
    write('Main.ts', 'one');
    write('main.ts', 'two');
    const head = commit();
    makeBare();
    await expect(bundle(head, ['main.ts'])).rejects.toThrow('runner-source-ambiguous-tree');
  });

  it('enforces per-file, aggregate payload, manifest and commit limits', async () => {
    write('large.ts', 'a'.repeat(limits.fileBytes + 1));
    const full = Array.from({ length: 4 }, (_, i) => `full${i}.ts`);
    for (const path of full) write(path, 'b'.repeat(limits.fileBytes));
    write('extra.ts', 'c');
    const longPaths = Array.from({ length: 16 }, (_, i) => `${'x'.repeat(170)}-${i}.ts`);
    for (const path of longPaths) write(path, '');
    const head = commit();
    makeBare();
    expect((await bundle(head, full)).bytes.length).toBe(limits.totalBytes);
    await expect(bundle(head, ['large.ts'])).rejects.toThrow('runner-source-file-size');
    await expect(bundle(head, [...full, 'extra.ts'])).rejects.toThrow('runner-source-total-size');
    await expect(bundle(head, longPaths)).rejects.toThrow('runner-source-manifest-size');
    const tree = git(bare, ['rev-parse', `${head}^{tree}`]);
    const oversized = git(bare, ['commit-tree', tree], 'a'.repeat(limits.commitBytes));
    await expect(bundle(oversized, ['extra.ts'])).rejects.toThrow('runner-source-commit-size');
  });

  it('enforces individual and cumulative raw tree limits', async () => {
    makeBare();
    const blob = git(bare, ['hash-object', '-w', '--stdin'], 'value');
    function tree(prefix: string, count: number): string {
      const entries = Array.from({ length: count }, (_, i) =>
        Buffer.concat([
          Buffer.from(`100644 ${prefix}${String(i).padStart(4, '0')}.ts\0`),
          Buffer.from(blob, 'hex'),
        ]),
      );
      return git(bare, ['hash-object', '-t', 'tree', '-w', '--stdin'], Buffer.concat(entries));
    }
    const single = git(bare, ['commit-tree', tree('single', 4000)], 'Fixture');
    await expect(bundle(single, ['single0000.ts'])).rejects.toThrow('runner-source-tree-size');
    const names = ['a', 'b', 'c', 'd', 'e'];
    const root = git(
      bare,
      ['mktree'],
      names.map((name) => `040000 tree ${tree(name, 3200)}\t${name}\n`).join(''),
    );
    const cumulative = git(bare, ['commit-tree', root], 'Fixture');
    await expect(
      bundle(
        cumulative,
        names.map((name) => `${name}/${name}0000.ts`),
      ),
    ).rejects.toThrow('runner-source-tree-size');
  });
});
