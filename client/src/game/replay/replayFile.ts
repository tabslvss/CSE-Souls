/**
 * Opens a .csr replay file in the browser, from the server or from the player's own disk. Both are treated as
 * hostile: the size is capped before and after decompressing (so a small file can't expand into a huge one), and
 * shared/replayCodec.ts checks every value. Nothing is uploaded.
 */
import type { BossReplay } from '../../../../shared/replay';
import {
  decodeReplayPayload,
  MAX_REPLAY_FILE_BYTES,
  readReplayFileHeader,
  REPLAY_HEADER_BYTES,
  ReplayFormatError,
} from '../../../../shared/replayCodec';

export const DAMAGED_REPLAY = new ReplayFormatError().message;

/** Reads a stream to its end, stopping with ReplayFormatError as soon as it passes limit bytes. */
async function readLimited(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => undefined);
        throw new ReplayFormatError();
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** A whole .csr file as a recording. Throws ReplayFormatError for anything that is not a valid replay. */
export async function parseReplayFile(file: Uint8Array): Promise<BossReplay> {
  const length = readReplayFileHeader(file);
  let payload: Uint8Array;
  try {
    const compressed = new Blob([file.slice(REPLAY_HEADER_BYTES)]).stream();
    payload = await readLimited(compressed.pipeThrough(new DecompressionStream('gzip')), length);
  } catch {
    throw new ReplayFormatError();
  }
  if (payload.byteLength !== length) throw new ReplayFormatError();
  return decodeReplayPayload(payload);
}

/** A response body, capped at the largest replay file. */
export async function readReplayResponse(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_REPLAY_FILE_BYTES) throw new ReplayFormatError();
  if (!response.body) throw new ReplayFormatError();
  return readLimited(response.body, MAX_REPLAY_FILE_BYTES);
}

/** A file the player picked. Its size is checked before any of it is read. */
export async function readReplayDiskFile(file: File): Promise<BossReplay> {
  if (file.size > MAX_REPLAY_FILE_BYTES || file.size < REPLAY_HEADER_BYTES) throw new ReplayFormatError();
  return parseReplayFile(await readLimited(file.stream(), MAX_REPLAY_FILE_BYTES));
}
