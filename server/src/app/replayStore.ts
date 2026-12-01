import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { BossReplay } from '../../../shared/replay.js';
import { encodeReplayPayload, MAX_REPLAY_FILE_BYTES, replayFileHeader } from '../../../shared/replayCodec.js';
import { pool } from '../shared/db.js';
import { log } from '../shared/logger.js';

const gzipAsync = promisify(gzip);
/** Replays are deleted this long after their fight ended. The list and the routes also hide older ones at once. */
export const REPLAY_RETENTION_SQL = "interval '24 hours'";
export const REPLAY_RETENTION_MS = 24 * 60 * 60 * 1000;
/** A safety cap on storage for a very busy day; normally the 24 hour rule removes replays first. */
const MAX_STORED_REPLAYS = 500;

/** The .csr file for a recording: header, then the gzip compressed payload (shared/replayCodec.ts). */
export async function packReplay(replay: BossReplay): Promise<Buffer> {
  const payload = encodeReplayPayload(replay);
  const compressed = await gzipAsync(payload, { level: 9 });
  return Buffer.concat([replayFileHeader(payload.length), compressed]);
}

let pending = 0;
/** Bounded saves cannot build an unbounded queue if Postgres is down. */
export async function saveReplay(replay: BossReplay): Promise<void> {
  if (pending >= 3) {
    log('error', 'replay_save_queue_full', {});
    return;
  }
  pending += 1;
  try {
    const file = await packReplay(replay);
    if (file.length > MAX_REPLAY_FILE_BYTES) {
      log('error', 'boss_replay_too_large', { bytes: file.length });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string }>(
        `INSERT INTO boss_replays (started_at, duration_ms, outcome, boss_name, participants, data)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [replay.startedAt, replay.durationMs, replay.outcome, replay.bossName,
          JSON.stringify(replay.participants.map((p) => p.username)), file],
      );
      await client.query('DELETE FROM boss_replays WHERE id IN (SELECT id FROM boss_replays ORDER BY id DESC OFFSET $1)',
        [MAX_STORED_REPLAYS]);
      await client.query('COMMIT');
      log('info', 'boss_replay_saved', { id: result.rows[0].id, outcome: replay.outcome, bytes: file.length });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    log('error', 'boss_replay_save_failed', { message: String(error) });
  } finally { pending -= 1; }
}

/** Deletes every replay whose fight ended over 24 hours ago. */
export async function deleteExpiredReplays(): Promise<void> {
  try {
    const result = await pool.query(`DELETE FROM boss_replays WHERE ended_at < now() - ${REPLAY_RETENTION_SQL}`);
    if (result.rowCount) log('info', 'boss_replays_expired', { count: result.rowCount });
  } catch (error) {
    log('error', 'boss_replay_expire_failed', { message: String(error) });
  }
}

/** Runs deleteExpiredReplays now and every 10 minutes. */
export function startReplayRetention(): void {
  void deleteExpiredReplays();
  setInterval(() => void deleteExpiredReplays(), 10 * 60 * 1000).unref();
}
