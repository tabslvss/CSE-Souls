-- Boss replays become one compressed binary file per fight (shared/replayCodec.ts), kept for 24 hours.
-- Recordings in the old JSON format are dropped rather than converted: they expire within a day anyway.
DROP TABLE IF EXISTS boss_replay_chunks;
DROP TABLE IF EXISTS boss_replays;
CREATE TABLE boss_replays (
  id BIGSERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('victory', 'reset', 'limit')),
  boss_name TEXT NOT NULL,
  participants JSONB NOT NULL,
  data BYTEA NOT NULL CHECK (octet_length(data) <= 8388608)
);
CREATE INDEX boss_replays_ended_at ON boss_replays (ended_at);
