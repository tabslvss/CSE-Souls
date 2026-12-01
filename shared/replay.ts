import type { BossSnapshot, CreatureSnapshot, GameEvent, PlayerInfo, PlayerSnapshot } from './protocol.js';

export type ReplayOutcome = 'victory' | 'reset' | 'limit';
export interface ReplayFrame {
  ms: number;
  players: PlayerSnapshot[];
  boss: CreatureSnapshot;
  hp: number;
  stance: number;
  /**
   * Version 2 on: the boss bar exactly as fighters got it in their snapshot (max health, packed stance, stun left,
   * fighters, phase and the awakening's crater), so the viewer can show the phase 2 look, the stun and the crater.
   * Left out by version 1, and while the boss is down.
   */
  b?: BossSnapshot;
}
export interface ReplayEvent { ms: number; event: GameEvent }
/**
 * 1: frames and events. 2: frames also carry the boss bar (b). A viewer reads both; anything it doesn't know of a
 * newer version it leaves out.
 */
export type ReplayVersion = 1 | 2;
export const REPLAY_VERSION: ReplayVersion = 2;
export function isSupportedReplayVersion(version: unknown): version is ReplayVersion {
  return version === 1 || version === 2;
}
export interface BossReplay {
  version: ReplayVersion;
  mapVersion: number;
  startedAt: string;
  durationMs: number;
  outcome: ReplayOutcome;
  bossName: string;
  maxHealth: number;
  arena: { x: number; z: number; radius: number };
  participants: PlayerInfo[];
  frames: ReplayFrame[];
  events: ReplayEvent[];
}
export interface ReplaySummary {
  id: string;
  startedAt: string;
  durationMs: number;
  outcome: ReplayOutcome;
  bossName: string;
  participants: string[];
  /** When the server deletes it: 24 hours after the fight ended. */
  deletesAt: string;
}

/** Binary search keeps seeking cheap even for a long recording. */
export function replayFrameIndex(frames: readonly ReplayFrame[], ms: number): number {
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (frames[mid].ms <= ms) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
