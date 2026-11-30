import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

// This module must remain independently callable with only Node built-ins.
const filesLimit = 32;
const pathLimit = 192;
const manifestLimit = 4096;
const fileLimit = 128 * 1024;
const payloadLimit = 512 * 1024;
export const outputMagic = 'APOUT1\0';
export const outputHeaderSize = outputMagic.length + 32 + 1;
export const outputEntrySize = 1 + 32 + 32 + 4;
export const outputFrameLimit = outputHeaderSize + filesLimit * outputEntrySize + payloadLimit;

export const outputLimits = Object.freeze({ fileLimit, payloadLimit, filesLimit });

interface SourceFile {
  path: string;
  size: number;
  sha256: string;
}

export function outputDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function assertOutputText(bytes: Uint8Array): void {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('runner-output-not-text');
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) {
      throw new Error('runner-output-not-text');
    }
  }
}

function isDigest(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && !/[^0-9a-f]/.test(value);
}

export function outputSelection(
  manifest: Buffer,
  bundleId: string,
  writablePaths: readonly string[],
): { files: SourceFile[]; writable: Set<number> } {
  if (!Buffer.isBuffer(manifest) || manifest.length > manifestLimit || !isDigest(bundleId, 64)) {
    throw new Error('runner-output-input');
  }
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest));
  if (
    parsed?.version !== 1 ||
    !isDigest(parsed.sourceCommit, 40) ||
    !Array.isArray(parsed.files) ||
    parsed.files.length < 1 ||
    parsed.files.length > filesLimit
  ) {
    throw new Error('runner-output-manifest');
  }
  const files: SourceFile[] = [];
  const keys = new Set<string>();
  let total = 0;
  for (const entry of parsed.files) {
    const { path, size, sha256 } = entry ?? {};
    if (
      typeof path !== 'string' ||
      path.length > pathLimit ||
      path.split('/').length > 8 ||
      path
        .split('/')
        .some(
          (part: string) =>
            !/^[A-Za-z0-9_]/.test(part) || /[^A-Za-z0-9_.-]/.test(part) || part.endsWith('.'),
        ) ||
      !Number.isInteger(size) ||
      size < 0 ||
      size > fileLimit ||
      !isDigest(sha256, 64)
    ) {
      throw new Error('runner-output-manifest-file');
    }
    const key = path.toLowerCase();
    const previous = files.at(-1);
    if (
      (previous && previous.path >= path) ||
      [...keys].some(
        (other) => key === other || key.startsWith(`${other}/`) || other.startsWith(`${key}/`),
      )
    ) {
      throw new Error('runner-output-manifest-order');
    }
    keys.add(key);
    files.push({ path, size, sha256 });
    total += size;
  }
  if (
    total > payloadLimit ||
    !manifest.equals(
      Buffer.from(JSON.stringify({ version: 1, sourceCommit: parsed.sourceCommit, files })),
    )
  ) {
    throw new Error('runner-output-manifest-canonical');
  }
  if (
    !Array.isArray(writablePaths) ||
    !writablePaths.length ||
    writablePaths.length > files.length
  ) {
    throw new Error('runner-output-writable-set');
  }
  const writable = new Set<number>();
  for (const path of writablePaths) {
    const index = files.findIndex((file) => file.path === path);
    if (index < 0 || writable.has(index)) throw new Error('runner-output-writable-path');
    writable.add(index);
  }
  return { files, writable };
}

// Linux arm64 and x64 O_PATH. Inspect the inode before opening it for I/O.
const openPath = 0x200000 | constants.O_NOFOLLOW;

function fdPath(fd: number): string {
  return `/proc/self/fd/${fd}`;
}

function sameSnapshot(before: BigIntStats, after: BigIntStats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.nlink === after.nlink &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function readGuestFile(rootFd: number, root: BigIntStats, path: string): Buffer {
  const parts = path.split('/');
  const opened: { fd: number; binding: string; stat: BigIntStats }[] = [];
  try {
    let parent = rootFd;
    for (const [index, part] of parts.entries()) {
      const binding = `${fdPath(parent)}/${part}`;
      const fd = openSync(binding, openPath);
      let stat: BigIntStats;
      try {
        stat = fstatSync(fd, { bigint: true });
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      opened.push({ fd, binding, stat });
      const leaf = index === parts.length - 1;
      if (
        stat.dev !== root.dev ||
        (leaf
          ? !stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o7111n) !== 0n
          : !stat.isDirectory())
      ) {
        throw new Error('runner-output-guest-mode');
      }
      parent = fd;
    }
    const leaf = opened.at(-1);
    if (!leaf || leaf.stat.size < 0n || leaf.stat.size > BigInt(fileLimit)) {
      throw new Error('runner-output-file-size');
    }
    const fd = openSync(fdPath(leaf.fd), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const bytes = Buffer.alloc(Number(leaf.stat.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error('runner-output-guest-changed');
        offset += count;
      }
      if (
        readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0 ||
        !sameSnapshot(leaf.stat, fstatSync(fd, { bigint: true }))
      ) {
        throw new Error('runner-output-guest-changed');
      }
      for (const entry of opened.slice().reverse()) {
        if (!sameSnapshot(entry.stat, lstatSync(entry.binding, { bigint: true }))) {
          throw new Error('runner-output-guest-changed');
        }
      }
      if (!sameSnapshot(root, fstatSync(rootFd, { bigint: true }))) {
        throw new Error('runner-output-guest-changed');
      }
      assertOutputText(bytes);
      return bytes;
    } finally {
      closeSync(fd);
    }
  } finally {
    for (const { fd } of opened.reverse()) closeSync(fd);
  }
}

/** Call inside the isolated Linux guest with a launcher-owned root directory descriptor. */
export function captureGuestOutput(input: {
  rootFd: number;
  manifest: Buffer;
  bundleId: string;
  writablePaths: readonly string[];
}): Buffer {
  if (process.platform !== 'linux' || !['arm64', 'x64'].includes(process.arch)) {
    throw new Error('runner-output-guest-platform');
  }
  const { rootFd, manifest, bundleId, writablePaths } = input;
  const { files, writable } = outputSelection(manifest, bundleId, writablePaths);
  const root = fstatSync(rootFd, { bigint: true });
  if (!root.isDirectory()) throw new Error('runner-output-guest-root');
  const header = Buffer.concat([
    Buffer.from(outputMagic),
    Buffer.from(bundleId, 'hex'),
    Buffer.alloc(1),
  ]);
  const chunks: Buffer[] = [header];
  let count = 0;
  let total = 0;
  for (const [index, file] of files.entries()) {
    if (!writable.has(index)) continue;
    const bytes = readGuestFile(rootFd, root, file.path);
    const digest = outputDigest(bytes);
    if (digest === file.sha256) continue;
    total += bytes.length;
    if (total > payloadLimit) throw new Error('runner-output-total-size');
    const entry = Buffer.alloc(outputEntrySize);
    entry[0] = index;
    entry.write(file.sha256, 1, 32, 'hex');
    entry.write(digest, 33, 32, 'hex');
    entry.writeUInt32BE(bytes.length, 65);
    chunks.push(entry, bytes);
    count++;
  }
  header[outputHeaderSize - 1] = count;
  return Buffer.concat(chunks);
}
