import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, symlink } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { Logger } from 'pino';
import { extract } from 'tar-stream';
import type { DirectoryExtractionOptions } from '../interfaces/container-manager.js';
import { assertDirectoryExtractionCurrent } from './directory-extraction-ownership.js';
import type { SandboxApiClient } from './sandbox-api-client.js';

// Each readFile response is buffered by the data-plane client. Never download an
// unbounded archive, or use buffered exec stdout to transport binary contents.
const CHUNK_BYTES = 8 * 1024 * 1024;
const CHUNK_PREFETCH = 4;

/**
 * Full workspace export avoids one remote request per dependency/source file.
 * `excludes` follow the ContainerManager contract: bare names match any path
 * segment, slashed entries match that relative path and its descendants.
 */
export async function exportSandboxWorkspace(
  client: SandboxApiClient,
  sandboxId: string,
  root: string,
  staging: string,
  options?: DirectoryExtractionOptions,
  logger?: Pick<Logger, 'warn'>,
  excludes?: string[],
): Promise<void> {
  const remote = `/tmp/.autopod-export-${randomUUID()}`;
  const excludeArgs = tarExcludeArgs(excludes);
  try {
    assertDirectoryExtractionCurrent(options);
    options?.onExportStep?.('archive creation');
    const result = await client.exec(
      sandboxId,
      [
        'sh',
        '-c',
        // Excludes arrive as argv (never interpolated into the script) after the
        // three fixed operands, and precede the archive members as tar requires.
        'set -e; r="$1"; d="$2"; b="$3"; shift 3; mkdir -m 700 -- "$d"; tar -czf "$d/archive" "$@" -C "$r" .; split -b "$b" -d -a 8 "$d/archive" "$d/part-"; rm -- "$d/archive"',
        'autopod-workspace-export',
        root,
        remote,
        String(CHUNK_BYTES),
        ...excludeArgs,
      ],
      { timeoutMs: 120_000 },
    );
    // GNU tar can exit zero while warning that sockets were omitted. A full
    // workspace snapshot must not silently lose entries the old copy rejected.
    if (result.exitCode !== 0 || result.stderr.trim().length > 0) {
      throw new Error(
        `Sandbox workspace archive failed (exit ${result.exitCode}): ${result.stderr}`,
      );
    }
    assertDirectoryExtractionCurrent(options);
    options?.onExportStep?.('part listing');
    const listing = await client.listFiles(sandboxId, remote);
    const parts = listing.entries.map((entry) => entry.name).sort();
    if (
      !parts.length ||
      parts.some((name, index) => name !== `part-${String(index).padStart(8, '0')}`)
    ) {
      throw new Error('Sandbox workspace archive has missing or unexpected parts');
    }
    options?.onExportStep?.('download and unpack');
    const unpack = extract();
    const links: Array<{ name: string; relative: string; target: string }> = [];
    const directories: Array<{ name: string; mode: number }> = [];
    const seen = new Set<string>();
    const files = new Set<string>();
    const pendingEntries = new Set<Promise<void>>();
    unpack.on('entry', (header, stream, next) => {
      // Destroying the extractor also destroys its active child entry. Attach
      // before any ownership/path checks or awaits, including for skipped entries
      // which never get a file pipeline, so that error rejects this export only.
      stream.on('error', (error: Error) => unpack.destroy(error));
      const entry = (async () => {
        assertDirectoryExtractionCurrent(options);
        const name = archiveRelativePath(header.name);
        if (seen.has(name)) throw new Error('Duplicate sandbox archive entry');
        // tar implementations differ in pattern matching; enforce the contract here
        // too so an excluded subtree never reaches staging.
        if (name && isExcludedPath(name, excludes)) {
          stream.resume();
          return;
        }
        seen.add(name);
        const target = join(staging, name);
        if (header.type === 'directory') {
          await mkdir(target, { recursive: true });
          directories.push({ name: target, mode: (header.mode ?? 0o755) & 0o777 });
          stream.resume();
        } else if (header.type === 'symlink' && name && header.linkname) {
          // Create links only after all file writes, so archive members cannot
          // redirect extraction outside staging through an earlier symlink.
          links.push({ name: target, relative: name, target: header.linkname });
          stream.resume();
        } else if (header.type === 'file' && name) {
          await mkdir(dirname(target), { recursive: true });
          await pipeline(stream, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
          await chmod(target, (header.mode ?? 0o644) & 0o777);
          files.add(name);
        } else if (header.type === 'link' && name && header.linkname) {
          // Hardlinks are materialised as copies (what GNU-only `--hard-dereference`
          // did), so bsdtar and busybox tar work too. The source must be a regular
          // file this archive already wrote; symlinks do not exist in staging yet.
          const source = archiveRelativePath(header.linkname);
          if (!files.has(source)) throw new Error('Sandbox archive hardlink to unknown file');
          await mkdir(dirname(target), { recursive: true });
          await copyFile(join(staging, source), target, constants.COPYFILE_EXCL);
          await chmod(target, (header.mode ?? 0o644) & 0o777);
          files.add(name);
          stream.resume();
        } else {
          throw new Error(`Unsupported sandbox archive entry type: ${header.type}`);
        }
      })()
        .then(() => next())
        .catch((error: Error) => {
          unpack.destroy(error);
        });
      pendingEntries.add(entry);
      void entry.then(() => pendingEntries.delete(entry));
    });
    const reads = new AbortController();
    const signal = options?.signal ? AbortSignal.any([options.signal, reads.signal]) : reads.signal;
    const pending = new Map<number, Promise<Buffer>>();
    const abortReads = (error: unknown) => reads.abort(error);
    async function* chunks() {
      // Pipeline in archive order, with bounded read-ahead to overlap Azure
      // request latency with unpacking. Observe errors even for out-of-order reads.
      const enqueue = (index: number) => {
        const part = parts[index];
        if (part === undefined) return;
        signal.throwIfAborted();
        assertDirectoryExtractionCurrent(options);
        const read = client.readFile(sandboxId, `${remote}/${part}`, signal);
        pending.set(index, read);
        void read.catch(abortReads);
      };
      for (let i = 0; i < CHUNK_PREFETCH; i++) enqueue(i);
      for (let i = 0; i < parts.length; i++) {
        const content = await pending.get(i);
        signal.throwIfAborted();
        assertDirectoryExtractionCurrent(options);
        if (!content || content.length === 0 || content.length > CHUNK_BYTES) {
          throw new Error('Invalid sandbox archive chunk size');
        }
        yield content;
        pending.delete(i);
        enqueue(i + CHUNK_PREFETCH);
      }
    }
    const gunzip = createGunzip();
    // A downstream failure must unblock the generator even when it is awaiting a GET.
    gunzip.once('error', abortReads);
    unpack.once('error', abortReads);
    try {
      await pipeline(Readable.from(chunks()), gunzip, unpack, { signal });
    } catch (error) {
      abortReads(error);
      throw signal.reason;
    } finally {
      await Promise.allSettled(pending.values());
      // Pipeline destruction can precede an entry's pending mkdir/write/chmod.
      // Do not let a caller remove staging while those callbacks still own it.
      await Promise.all(pendingEntries);
    }
    assertDirectoryExtractionCurrent(options);
    const linkPaths = new Set(links.map((link) => link.relative));
    for (const name of seen) {
      for (let parent = posix.dirname(name); parent !== '.'; parent = posix.dirname(parent)) {
        if (linkPaths.has(parent)) throw new Error('Sandbox archive writes through a symlink');
      }
    }
    for (const link of links) {
      await mkdir(dirname(link.name), { recursive: true });
      await symlink(link.target, link.name);
    }
    // Apply restrictive directory modes after children have been written.
    for (const directory of directories.reverse()) await chmod(directory.name, directory.mode);
  } finally {
    // Keep the source workspace intact on all failures and late completions.
    // Cleanup failure must not mask the original export failure.
    try {
      const cleanup = await client.exec(sandboxId, ['rm', '-rf', '--', remote], {
        timeoutMs: 30_000,
      });
      if (cleanup.exitCode !== 0) {
        logger?.warn(
          { sandboxId, remote, exitCode: cleanup.exitCode },
          'Sandbox export temporary archive cleanup failed',
        );
      }
    } catch (err) {
      logger?.warn({ err, sandboxId, remote }, 'Sandbox export temporary archive cleanup failed');
    }
  }
}

function normalizeExcludePath(pathname: string): string {
  return pathname.split('/').filter(Boolean).join('/');
}

export function isExcludedPath(relPath: string, excludes?: string[]): boolean {
  if (!excludes?.length) return false;
  const normalizedRel = normalizeExcludePath(relPath);
  const segments = normalizedRel.split('/');
  return excludes.some((exclude) => {
    const normalizedExclude = normalizeExcludePath(exclude);
    if (!normalizedExclude) return false;
    if (!normalizedExclude.includes('/')) {
      return segments.includes(normalizedExclude);
    }
    return normalizedRel === normalizedExclude || normalizedRel.startsWith(`${normalizedExclude}/`);
  });
}

function tarExcludeArgs(excludes?: string[]): string[] {
  const args: string[] = [];
  for (const exclude of excludes ?? []) {
    const normalized = normalizeExcludePath(exclude);
    // Literal paths only: tar would treat glob characters as patterns, diverging
    // from isExcludedPath, and a leading dash or control character is never a path.
    if (
      !normalized ||
      normalized.startsWith('-') ||
      /[*?[\\\]\p{Cc}]/u.test(normalized) ||
      normalized.split('/').includes('..')
    ) {
      throw new Error(`Unsupported sandbox export exclude: ${JSON.stringify(exclude)}`);
    }
    // Bare names match any segment in GNU tar, bsdtar and busybox alike. bsdtar
    // does not anchor slashed patterns (`./a/b` also drops `x/a/b`), so those are
    // filtered from the unpacked stream only: correct everywhere, just not pruned.
    if (!normalized.includes('/')) args.push(`--exclude=${normalized}`);
  }
  return args;
}

function archiveRelativePath(name: string): string {
  if (posix.isAbsolute(name) || name.includes('\\') || name.split('/').includes('..')) {
    throw new Error('Unsafe sandbox archive entry path');
  }
  const relative = posix.normalize(name).replace(/^\.\//, '').replace(/\/$/, '');
  return relative === '.' ? '' : relative;
}
