import { createHash } from 'node:crypto';
import { gitOid, withGitObjects } from './git-objects.js';

export const SOURCE_BUNDLE_LIMITS = Object.freeze({
  files: 32,
  pathBytes: 192,
  pathDepth: 8,
  fileBytes: 128 * 1024,
  totalBytes: 512 * 1024,
  manifestBytes: 4096,
  commitBytes: 16 * 1024,
  treeBytes: 128 * 1024,
  totalTreeBytes: 512 * 1024,
});

export interface RunnerSourceRepository {
  /** Absolute path to a complete, daemon-owned SHA-1 Git object directory. */
  readonly objectDirectory: string;
}

export interface RunnerSourceInput {
  readonly repository: RunnerSourceRepository;
  readonly sourceCommit: string;
  readonly reviewedPaths: readonly string[];
}

export interface RunnerSourceBundle {
  /** Canonical UTF-8 JSON. File order also defines the layout of bytes. */
  readonly manifest: Buffer;
  /** Concatenated original file bytes, in manifest order. */
  readonly bytes: Buffer;
  /** Lowercase SHA-256 of the format prefix, manifest, and bytes. */
  readonly bundleId: string;
}

const limits = SOURCE_BUNDLE_LIMITS;
const reserved =
  /^(?:node_modules|vendor|bower_components|deps|third_party|cvs|rcs|sccs|con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const sourceExtension = /\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|go|rs|c|h|cpp|hpp|java|rb|md|txt)$/;
const blockedFile =
  /^(?:package-lock\.json|npm-shrinkwrap\.json|requirements.*\.txt|pipfile(?:\.lock)?|cargo\.lock|yarn\.lock|pnpm-lock\.yaml)$/i;

function validatePaths(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > limits.files) {
    throw new Error('runner-source-file-count');
  }
  const keys = new Set<string>();
  const reviewed: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || path.length > limits.pathBytes) {
      throw new Error('runner-source-invalid-path');
    }
    const parts = path.split('/');
    const file = parts.at(-1) ?? '';
    if (
      parts.length > limits.pathDepth ||
      parts.some(
        (part) =>
          !/^[A-Za-z0-9_]/.test(part) ||
          /[^A-Za-z0-9_.-]/.test(part) ||
          part.endsWith('.') ||
          reserved.test(part),
      ) ||
      !sourceExtension.test(file) ||
      blockedFile.test(file)
    ) {
      throw new Error('runner-source-invalid-path');
    }
    const key = path.toLowerCase();
    for (const other of keys) {
      if (key === other || key.startsWith(`${other}/`) || other.startsWith(`${key}/`)) {
        throw new Error('runner-source-ambiguous-path');
      }
    }
    keys.add(key);
    reviewed.push(path);
  }
  return reviewed.sort();
}

interface TreeEntry {
  name: string;
  mode: string;
  oid: string;
}

function parseTree(bytes: Buffer): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (let start = 0; start < bytes.length; ) {
    const end = bytes.indexOf(0, start);
    const separator = bytes.indexOf(32, start);
    const next = end + 21;
    if (end < 0 || separator < 0 || separator >= end - 1 || next > bytes.length) {
      throw new Error('runner-source-invalid-tree');
    }
    const mode = bytes.toString('latin1', start, separator);
    const name = bytes.toString('latin1', separator + 1, end);
    // Latin-1 preserves each raw byte. Only ASCII names can match a policy path.
    const key = name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    if (name.includes('/') || entries.has(key)) {
      throw new Error('runner-source-ambiguous-tree');
    }
    entries.set(key, { name, mode, oid: bytes.toString('hex', end + 1, next) });
    start = next;
  }
  return entries;
}

function checkSize(size: number, limit: number, error: string): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > limit) throw new Error(error);
}

/** Build the immutable source input from daemon policy and a resolved commit. */
export async function buildRunnerSourceBundle(
  input: RunnerSourceInput,
): Promise<RunnerSourceBundle> {
  const { sourceCommit, repository } = input;
  if (
    typeof sourceCommit !== 'string' ||
    sourceCommit.length !== 40 ||
    !gitOid.test(sourceCommit)
  ) {
    throw new Error('runner-source-invalid-commit');
  }
  const paths = validatePaths(input.reviewedPaths);
  return withGitObjects(repository.objectDirectory, async (git) => {
    const commitSize = await git.size(sourceCommit, 'commit');
    checkSize(commitSize, limits.commitBytes, 'runner-source-commit-size');
    const commit = await git.read(sourceCommit, 'commit', commitSize);
    const root = /^tree ([a-f0-9]{40})\n/.exec(commit.toString('latin1'))?.[1];
    if (!root) throw new Error('runner-source-invalid-commit-tree');

    const trees = new Map<string, Map<string, TreeEntry>>();
    let remainingTreeBytes = limits.totalTreeBytes;
    async function readTree(oid: string) {
      const cached = trees.get(oid);
      if (cached) return cached;
      const size = await git.size(oid, 'tree');
      checkSize(size, Math.min(limits.treeBytes, remainingTreeBytes), 'runner-source-tree-size');
      const tree = parseTree(await git.read(oid, 'tree', size));
      trees.set(oid, tree);
      remainingTreeBytes -= size;
      return tree;
    }

    const selected: { oid: string; file: { path: string; size: number; sha256: string } }[] = [];
    let totalBytes = 0;
    for (const path of paths) {
      let oid = root;
      const parts = path.split('/');
      for (const [index, part] of parts.entries()) {
        const entry = (await readTree(oid)).get(part.toLowerCase());
        if (!entry || entry.name !== part) throw new Error('runner-source-path-missing');
        const mode = index === parts.length - 1 ? '100644' : '40000';
        if (entry.mode !== mode) throw new Error('runner-source-path-mode');
        oid = entry.oid;
      }
      const size = await git.size(oid, 'blob');
      checkSize(size, limits.fileBytes, 'runner-source-file-size');
      checkSize(totalBytes + size, limits.totalBytes, 'runner-source-total-size');
      totalBytes += size;
      selected.push({ oid, file: { path, size, sha256: '0'.repeat(64) } });
    }

    const manifestData = { version: 1, sourceCommit, files: selected.map(({ file }) => file) };
    // Digest fields have fixed width, so this is the exact final manifest size.
    if (Buffer.byteLength(JSON.stringify(manifestData)) > limits.manifestBytes) {
      throw new Error('runner-source-manifest-size');
    }
    const bytes = Buffer.alloc(totalBytes);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let offset = 0;
    for (const { oid, file } of selected) {
      const blob = await git.read(oid, 'blob', file.size);
      let text: string;
      try {
        text = decoder.decode(blob);
      } catch {
        throw new Error('runner-source-not-text');
      }
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (
          (code < 32 && code !== 9 && code !== 10 && code !== 13) ||
          (code >= 127 && code <= 159)
        ) {
          throw new Error('runner-source-not-text');
        }
      }
      file.sha256 = createHash('sha256').update(blob).digest('hex');
      blob.copy(bytes, offset);
      offset += blob.length;
    }
    const manifest = Buffer.from(JSON.stringify(manifestData));
    const bundleId = createHash('sha256')
      .update('autopod-runner-source-v1\0')
      .update(manifest)
      .update(bytes)
      .digest('hex');
    return { manifest, bytes, bundleId };
  });
}
