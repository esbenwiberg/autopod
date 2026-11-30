import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCheckedOutput, verifyGuestOutput } from './checked-output.js';
import {
  captureGuestOutput,
  outputDigest,
  outputEntrySize,
  outputFrameLimit,
  outputHeaderSize,
  outputLimits,
} from './guest-output.js';
import { buildRunnerSourceBundle, type RunnerSourceBundle } from './source-bundle.js';

const paths = ['README.md', 'src/empty.ts', 'src/main.ts'];
const writablePaths = paths.slice(1);
const original = 'export const original = true;\n';
const changed = Buffer.from('\uFEFFexport const changed = "é";\r\n');
let fixture: string;
let checkout: string;
let guest: string;
let rootFd: number | undefined;
let source: RunnerSourceBundle;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', checkout, ...args], {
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
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function capture(approved = writablePaths): Buffer {
  if (rootFd === undefined) throw new Error('Missing fixture root descriptor');
  return captureGuestOutput({
    rootFd,
    manifest: source.manifest,
    bundleId: source.bundleId,
    writablePaths: approved,
  });
}

function verify(frame: Buffer, approved = writablePaths) {
  return verifyGuestOutput(frame, { source, writablePaths: approved });
}

async function* stream(...chunks: Uint8Array[]) {
  yield* chunks;
}

describe.skipIf(process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch))(
  'runner workspace checked output',
  () => {
    beforeEach(async () => {
      fixture = mkdtempSync(join(tmpdir(), 'runner-output-test-'));
      checkout = join(fixture, 'checkout');
      guest = join(fixture, 'guest');
      mkdirSync(join(checkout, 'src'), { recursive: true });
      mkdirSync(guest);
      writeFileSync(join(checkout, 'src/main.ts'), original);
      writeFileSync(join(checkout, 'src/empty.ts'), '');
      writeFileSync(join(checkout, 'README.md'), 'reviewed context\n');
      writeFileSync(join(checkout, 'extra.txt'), 'unrelated bytes\n');
      git('init', '--object-format=sha1', '--template=');
      git('add', '--all');
      git('commit', '-m', 'Fixture source');
      source = await buildRunnerSourceBundle({
        repository: { objectDirectory: join(checkout, '.git/objects') },
        sourceCommit: git('rev-parse', 'HEAD'),
        reviewedPaths: paths,
      });
      const { files }: { files: { path: string; size: number }[] } = JSON.parse(
        source.manifest.toString(),
      );
      mkdirSync(join(guest, 'src'));
      let offset = 0;
      for (const file of files) {
        writeFileSync(join(guest, file.path), source.bytes.subarray(offset, offset + file.size));
        offset += file.size;
      }
      rootFd = openSync(guest, constants.O_RDONLY | constants.O_DIRECTORY);
    });

    afterEach(() => {
      if (rootFd !== undefined) closeSync(rootFd);
      rootFd = undefined;
      rmSync(fixture, { recursive: true, force: true });
    });

    it('replays standalone capture and materializes a replacement delta onto a separate candidate', async () => {
      expect(verify(capture()).files).toEqual([]);
      writeFileSync(join(guest, 'src/main.ts'), changed);
      writeFileSync(join(guest, 'src/empty.ts'), 'now populated\n');
      writeFileSync(join(guest, 'README.md'), 'outside writable scope');
      writeFileSync(join(guest, 'new.ts'), 'outside reviewed source');
      const frame = capture();
      expect(capture([...writablePaths].reverse())).toEqual(frame);
      const standalone = join(fixture, 'guest-output.ts');
      cpSync(new URL('./guest-output.ts', import.meta.url), standalone);
      if (rootFd === undefined) throw new Error('Missing fixture root descriptor');
      const replay = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { captureGuestOutput } from ${JSON.stringify(standalone)};
           const [manifest, bundleId, paths] = process.argv.slice(1);
           process.stdout.write(captureGuestOutput({
             rootFd: 3, manifest: Buffer.from(manifest), bundleId, writablePaths: JSON.parse(paths)
           }));`,
          source.manifest.toString(),
          source.bundleId,
          JSON.stringify(writablePaths),
        ],
        { stdio: ['ignore', 'pipe', 'pipe', rootFd], env: {} },
      );
      expect(replay).toEqual(frame);

      const frozen = Buffer.from(source.bytes);
      const delta = verify(frame);
      expect(
        await readCheckedOutput(stream(frame.subarray(0, 5), frame.subarray(5)), {
          source,
          writablePaths,
        }),
      ).toEqual(delta);
      expect(delta.bundleId).toBe(source.bundleId);
      expect(delta.files.map(({ path }) => path)).toEqual(writablePaths);
      const candidate = join(fixture, 'candidate');
      mkdirSync(join(candidate, 'src'), { recursive: true });
      for (const path of [...paths, 'extra.txt']) {
        cpSync(join(checkout, path), join(candidate, path));
      }
      for (const edit of delta.files) {
        expect(readFileSync(join(candidate, edit.path))).toEqual(edit.oldBytes);
        writeFileSync(join(candidate, edit.path), edit.newBytes);
      }
      expect(readFileSync(join(candidate, 'src/main.ts'))).toEqual(changed);
      expect(readFileSync(join(candidate, 'src/empty.ts'), 'utf8')).toBe('now populated\n');
      expect(readFileSync(join(candidate, 'README.md'), 'utf8')).toBe('reviewed context\n');
      expect(readFileSync(join(candidate, 'extra.txt'), 'utf8')).toBe('unrelated bytes\n');
      expect(source.bytes).toEqual(frozen);
      expect(git('status', '--porcelain')).toBe('');
      frame.fill(0);
      expect(delta.files[1]?.newBytes).toEqual(changed);
    });

    it('rejects stale, unauthorized, malformed and ambiguous proposals without mutation', async () => {
      const frozen = Buffer.from(source.bytes);
      const manifest = Buffer.from(source.manifest);
      writeFileSync(join(guest, 'src/main.ts'), changed);
      const frame = capture();
      const corrupt = (offset: number, mutate: (copy: Buffer, offset: number) => void) => {
        const copy = Buffer.from(frame);
        mutate(copy, offset);
        return copy;
      };
      const flip = (copy: Buffer, offset: number) => {
        copy[offset] = copy.readUInt8(offset) ^ 1;
      };
      const duplicate = Buffer.concat([frame, frame.subarray(outputHeaderSize)]);
      duplicate[outputHeaderSize - 1] = 2;
      for (const invalid of [
        corrupt(0, flip),
        corrupt(7, flip),
        corrupt(outputHeaderSize + 1, flip),
        corrupt(outputHeaderSize + 33, flip),
        corrupt(outputHeaderSize + 65, (copy, offset) => copy.writeUInt32BE(0xffffffff, offset)),
        corrupt(outputHeaderSize, (copy, offset) => {
          copy[offset] = 0;
        }),
        frame.subarray(0, -1),
        Buffer.concat([frame, Buffer.from([0])]),
        Buffer.alloc(outputFrameLimit + 1),
        duplicate,
      ]) {
        expect(() => verify(invalid)).toThrow();
      }
      expect(() => verify(frame, ['src/empty.ts'])).toThrow('runner-output-file-index');
      expect(() => verify(frame, ['src/main.ts', 'src/Main.ts'])).toThrow(
        'runner-output-writable-path',
      );
      expect(() => capture(['../src/main.ts'])).toThrow('runner-output-writable-path');
      const stale = { ...source, bytes: Buffer.from(source.bytes) };
      stale.bytes[0] = 0;
      expect(() => verifyGuestOutput(frame, { source: stale, writablePaths })).toThrow(
        'runner-output-trusted-source',
      );
      const oversized = readCheckedOutput(stream(frame, Buffer.alloc(outputFrameLimit)), {
        source,
        writablePaths,
      });
      await expect(oversized).rejects.toThrow('runner-output-frame-size');
      for (const invalidBytes of [Buffer.from([0]), Buffer.from([0xff])]) {
        writeFileSync(join(guest, 'src/main.ts'), invalidBytes);
        expect(() => capture()).toThrow();
        const entry = Buffer.from(frame.subarray(0, outputHeaderSize + outputEntrySize));
        entry.write(outputDigest(invalidBytes), outputHeaderSize + 33, 32, 'hex');
        entry.writeUInt32BE(invalidBytes.length, outputHeaderSize + 65);
        expect(() => verify(Buffer.concat([entry, invalidBytes]))).toThrow();
      }
      expect(source.bytes).toEqual(frozen);
      expect(source.manifest).toEqual(manifest);
      expect(git('status', '--porcelain')).toBe('');
    });

    it('pins the guest root and rejects missing, linked, executable and oversized output', () => {
      const leaf = join(guest, 'src/main.ts');
      const unrelated = join(checkout, 'extra.txt');
      rmSync(leaf);
      expect(() => capture()).toThrow();
      symlinkSync(unrelated, leaf);
      expect(() => capture()).toThrow('runner-output-guest-mode');
      rmSync(leaf);
      linkSync(unrelated, leaf);
      expect(() => capture()).toThrow('runner-output-guest-mode');
      rmSync(leaf);
      writeFileSync(leaf, changed);
      chmodSync(leaf, 0o755);
      expect(() => capture()).toThrow('runner-output-guest-mode');
      chmodSync(leaf, 0o644);
      writeFileSync(leaf, Buffer.alloc(outputLimits.fileLimit + 1, 0x61));
      expect(() => capture()).toThrow('runner-output-file-size');
      writeFileSync(leaf, changed);
      renameSync(join(guest, 'src'), join(guest, 'moved'));
      symlinkSync(join(checkout, 'src'), join(guest, 'src'));
      expect(() => capture()).toThrow('runner-output-guest-mode');
      rmSync(join(guest, 'src'));
      renameSync(join(guest, 'moved'), join(guest, 'src'));
      renameSync(guest, join(fixture, 'original-guest'));
      symlinkSync(checkout, guest);
      expect(verify(capture()).files[0]?.newBytes).toEqual(changed);
      expect(git('status', '--porcelain')).toBe('');
    });
  },
);
