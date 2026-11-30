import { createHash } from 'node:crypto';
import {
  assertOutputText,
  outputDigest,
  outputEntrySize,
  outputFrameLimit,
  outputHeaderSize,
  outputLimits,
  outputMagic,
  outputSelection,
} from './guest-output.js';
import type { RunnerSourceBundle } from './source-bundle.js';

export interface CheckedOutputContext {
  readonly source: RunnerSourceBundle;
  readonly writablePaths: readonly string[];
}

export interface CandidateFileDelta {
  readonly path: string;
  readonly oldSha256: string;
  readonly newSha256: string;
  readonly oldBytes: Buffer;
  readonly newBytes: Buffer;
}

export interface CheckedOutput {
  readonly bundleId: string;
  readonly files: readonly CandidateFileDelta[];
}

/** Verify one already bounded frame and materialize an in-memory replacement delta. */
export function verifyGuestOutput(frame: Buffer, context: CheckedOutputContext): CheckedOutput {
  if (
    !Buffer.isBuffer(frame) ||
    frame.length < outputHeaderSize ||
    frame.length > outputFrameLimit ||
    !frame.subarray(0, outputMagic.length).equals(Buffer.from(outputMagic))
  ) {
    throw new Error('runner-output-frame');
  }
  const { source, writablePaths } = context;
  const { files, writable } = outputSelection(source.manifest, source.bundleId, writablePaths);
  if (frame.toString('hex', outputMagic.length, outputHeaderSize - 1) !== source.bundleId) {
    throw new Error('runner-output-bundle');
  }
  if (
    !Buffer.isBuffer(source.bytes) ||
    source.bytes.length > outputLimits.payloadLimit ||
    createHash('sha256')
      .update('autopod-runner-source-v1\0')
      .update(source.manifest)
      .update(source.bytes)
      .digest('hex') !== source.bundleId
  ) {
    throw new Error('runner-output-trusted-source');
  }
  let sourceOffset = 0;
  const originals = files.map((file) => {
    const bytes = source.bytes.subarray(sourceOffset, sourceOffset + file.size);
    sourceOffset += file.size;
    if (bytes.length !== file.size || outputDigest(bytes) !== file.sha256) {
      throw new Error('runner-output-trusted-file');
    }
    return bytes;
  });
  if (sourceOffset !== source.bytes.length) throw new Error('runner-output-trusted-size');

  const count = frame.readUInt8(outputHeaderSize - 1);
  if (count > writable.size) throw new Error('runner-output-file-count');
  let offset = outputHeaderSize;
  let total = 0;
  let previous = -1;
  const replacements = [];
  for (let entry = 0; entry < count; entry++) {
    if (frame.length - offset < outputEntrySize) throw new Error('runner-output-truncated');
    const index = frame.readUInt8(offset);
    const file = files[index];
    const oldBytes = originals[index];
    if (!file || !oldBytes || !writable.has(index) || index <= previous) {
      throw new Error('runner-output-file-index');
    }
    previous = index;
    const oldSha256 = frame.toString('hex', offset + 1, offset + 33);
    const newSha256 = frame.toString('hex', offset + 33, offset + 65);
    const size = frame.readUInt32BE(offset + 65);
    offset += outputEntrySize;
    total += size;
    if (
      size > outputLimits.fileLimit ||
      total > outputLimits.payloadLimit ||
      size > frame.length - offset
    ) {
      throw new Error('runner-output-payload-size');
    }
    if (oldSha256 !== file.sha256 || newSha256 === oldSha256) {
      throw new Error('runner-output-edit-digest');
    }
    const newBytes = frame.subarray(offset, offset + size);
    if (outputDigest(newBytes) !== newSha256) throw new Error('runner-output-payload-digest');
    assertOutputText(newBytes);
    replacements.push({
      path: file.path,
      oldSha256,
      newSha256,
      oldBytes,
      newBytes,
    });
    offset += size;
  }
  if (offset !== frame.length) throw new Error('runner-output-trailing-data');
  return {
    bundleId: source.bundleId,
    files: replacements.map((file) => ({
      ...file,
      oldBytes: Buffer.from(file.oldBytes),
      newBytes: Buffer.from(file.newBytes),
    })),
  };
}

/** Consume a binary transport with a fixed memory ceiling, requiring EOF after one frame. */
export async function readCheckedOutput(
  chunks: AsyncIterable<Uint8Array>,
  context: CheckedOutputContext,
): Promise<CheckedOutput> {
  let bytes: Buffer | undefined;
  let size = 0;
  for await (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array) || chunk.byteLength > outputFrameLimit - size) {
      throw new Error('runner-output-frame-size');
    }
    if (chunk.byteLength === 0) continue;
    bytes ??= Buffer.alloc(outputFrameLimit);
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return verifyGuestOutput(bytes?.subarray(0, size) ?? Buffer.alloc(0), context);
}
