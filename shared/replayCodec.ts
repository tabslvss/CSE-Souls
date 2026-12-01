/**
 * The compact replay format (.csr): one file per boss encounter, holding every fighter in it.
 *
 * Container (what the server stores and sends, and what a player downloads):
 *   bytes 0-3  'CSRP' magic
 *   byte  4    REPLAY_FILE_VERSION
 *   bytes 5-8  payload length in bytes, unsigned 32-bit little endian
 *   rest       the payload, gzip compressed
 *
 * Payload: a stream of unsigned varints (LEB128) and zigzag signed varints. Nothing in it is free text except the
 * usernames, which must match the signup rule. It holds:
 *   header  map version, start time, length, outcome, boss kind, boss health, arena
 *   roster  each fighter once: id, username, class, look, level, stats. Frames and events point at fighters by id.
 *   frames  10 per second. Every KEYFRAME_EVERY frames (3 s) a keyframe stores each value whole; frames in between
 *           store a bit mask of the values that changed and only their differences.
 *   events  time since the previous event, kind, a bit mask of optional fields, then the fields in schema order.
 * Every number is stored as a whole number: positions in cm, angles in 1/10000 rad (int16), times in ms or
 * hundredths of a second, health in tenths.
 *
 * decodeReplayPayload treats the bytes as hostile: every count is capped, every value is range checked, events must
 * be a known kind, names must match the signup rule, and objects are built only from the fixed schema here, so no
 * unknown or prototype key can get in. Anything wrong throws ReplayFormatError.
 */
import { BossMove, BossShotForm } from './boss.js';
import { APPEARANCE_LIMITS, CLASSES, MAX_STAT, normalizeAppearance, STAT_KEYS, type Appearance, type Stats } from './classes.js';
import { HEAVIES, WEAPON_STYLES } from './combat.js';
import { CREATURES, CreatureState } from './creatures.js';
import type { BossSnapshot, CreatureSnapshot, GameEvent, PlayerInfo, PlayerSnapshot } from './protocol.js';
import { REPLAY_VERSION, type BossReplay, type ReplayEvent, type ReplayFrame, type ReplayOutcome } from './replay.js';

export const REPLAY_FILE_VERSION = 1;
export const REPLAY_FILE_EXTENSION = '.csr';
export const REPLAY_MAGIC = [0x43, 0x53, 0x52, 0x50] as const; // 'CSRP'
export const REPLAY_HEADER_BYTES = 9;
/** Largest file accepted, compressed. */
export const MAX_REPLAY_FILE_BYTES = 8 * 1024 * 1024;
/** Largest payload accepted once decompressed, so a small file can't expand into a huge one. */
export const MAX_REPLAY_PAYLOAD_BYTES = 24 * 1024 * 1024;
export const MAX_REPLAY_ROSTER = 24;
export const MAX_REPLAY_DURATION_MS = 16 * 60 * 1000;
export const MAX_REPLAY_FRAMES = 10_000;
export const MAX_REPLAY_PLAYER_ENTRIES = 120_000;
export const MAX_REPLAY_EVENTS = 200_000;
const MAX_MARKS = 256;
/** A full keyframe every 30 frames: 3 seconds at 10 frames a second. */
export const KEYFRAME_EVERY = 30;
const USERNAME = /^[A-Za-z0-9]{3,20}$/;
const OUTCOMES: readonly ReplayOutcome[] = ['victory', 'reset', 'limit'];
const SHOT_FORMS = ['homing', 'crescent', 'wave', 'pierce'] as const;
const APPEARANCE_KEYS = Object.keys(APPEARANCE_LIMITS) as Array<keyof Appearance>;

export class ReplayFormatError extends Error {
  constructor() {
    super('This replay file is damaged or not a CSE Souls replay.');
  }
}
const bad = (): never => {
  throw new ReplayFormatError();
};

/* ---------- Bytes ---------- */

class Writer {
  private buffer = new Uint8Array(1 << 16);
  length = 0;
  byte(value: number): void {
    if (this.length === this.buffer.length) {
      const grown = new Uint8Array(this.buffer.length * 2);
      grown.set(this.buffer);
      this.buffer = grown;
    }
    this.buffer[this.length++] = value;
  }
  uint(value: number): void {
    let v = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(value)));
    while (v >= 0x80) {
      this.byte((v % 0x80) + 0x80);
      v = Math.floor(v / 0x80);
    }
    this.byte(v);
  }
  int(value: number): void {
    this.uint(value >= 0 ? value * 2 : -value * 2 - 1);
  }
  finish(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }
}

class Reader {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  byte(): number {
    if (this.pos >= this.bytes.length) bad();
    return this.bytes[this.pos++];
  }
  uint(max = Number.MAX_SAFE_INTEGER): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 8; i += 1) {
      const b = this.byte();
      result += (b & 0x7f) * scale;
      if (b < 0x80) {
        if (result > max) bad();
        return result;
      }
      scale *= 0x80;
    }
    return bad();
  }
  int(): number {
    const v = this.uint();
    return v % 2 === 0 ? v / 2 : -(v + 1) / 2;
  }
  get done(): boolean {
    return this.pos === this.bytes.length;
  }
}

/* ---------- Quantizing ---------- */

/** i: whole number, c: hundredths (cm), d: tenths, m: thousandths (ms), a: angle in 1/10000 rad wrapped to ±π. */
type Q = 'i' | 'c' | 'd' | 'm' | 'a';
const SCALE: Record<Q, number> = { i: 1, c: 100, d: 10, m: 1000, a: 10000 };
interface Field { q: Q; lo: number; hi: number }

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
/** A value as the stored whole number, held inside the field's range so the decoder always accepts it. */
function quantize(value: unknown, field: Field): number {
  let v = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (field.q === 'a') v = wrapAngle(v);
  const s = SCALE[field.q];
  return Math.max(Math.ceil(field.lo * s), Math.min(Math.floor(field.hi * s), Math.round(v * s)));
}
function checked(stored: number, field: Field): number {
  const s = SCALE[field.q];
  if (stored < Math.ceil(field.lo * s) || stored > Math.floor(field.hi * s)) bad();
  return stored / s;
}

const POS = 20_000;
const f = (q: Q, lo: number, hi: number): Field => ({ q, lo, hi });
const pos = f('c', -POS, POS);
const ang = f('a', -Math.PI, Math.PI);
const time = f('c', -60, 3600);
const vec = f('c', -1000, 1000);
const bit = f('i', 0, 1);
const count = (n: number): Field => f('i', 0, n - 1);

/** PlayerSnapshot fields 1 to 29 (0 is the id, kept as the roster index). Order as in shared/protocol.ts. */
const PLAYER_ROW: readonly Field[] = [
  pos, pos, ang, f('d', -1000, 100_000), f('i', 0, 3), time, time, f('i', 0, 2 ** 31), vec, vec, time,
  f('d', -100_000, 1_000_000), f('d', -1000, 100_000), time, vec, vec, time, f('i', 0, 1000), time, time, f('i', 0, 1),
  time, f('i', 0, 3), time, time, pos, pos, f('i', 0, 2), time,
];
const CREATURE_STATES = Object.keys(CreatureState).length;
/** CreatureSnapshot, then the frame's hp and stance. */
const BOSS_ROW: readonly Field[] = [
  f('i', 0, 2 ** 31), count(CREATURES.length), pos, pos, ang, count(CREATURE_STATES), f('i', 0, 10_000),
  f('d', -10_000_000, 10_000_000), f('d', -10_000_000, 10_000_000),
];
/** BossSnapshot; the last two (crater) are used only when the frame says the boss has cratered. */
const BAR_ROW: readonly Field[] = [
  f('i', 0, 2 ** 31), count(CREATURES.length), f('i', 0, 10_000_000), f('i', 0, 10_000_000), f('i', 0, 255),
  f('i', 0, 10_000), f('i', 0, 1000), f('i', 0, 10), pos, pos,
];

function writeRow(w: Writer, row: number[], prev: number[] | undefined): void {
  if (!prev) {
    for (const value of row) w.int(value);
    return;
  }
  let mask = 0;
  for (let i = 0; i < row.length; i += 1) if (row[i] !== prev[i]) mask += 2 ** i;
  w.uint(mask);
  for (let i = 0; i < row.length; i += 1) if (row[i] !== prev[i]) w.int(row[i] - prev[i]);
}
function readRow(r: Reader, fields: readonly Field[], prev: number[] | undefined): number[] {
  const row = new Array<number>(fields.length);
  if (!prev) {
    for (let i = 0; i < fields.length; i += 1) row[i] = r.int();
  } else {
    let mask = r.uint(2 ** fields.length - 1);
    for (let i = 0; i < fields.length; i += 1) {
      const changed = mask % 2 === 1;
      mask = Math.floor(mask / 2);
      row[i] = changed ? prev[i] + r.int() : prev[i];
    }
  }
  for (let i = 0; i < fields.length; i += 1) checked(row[i], fields[i]);
  return row;
}
const values = (row: number[], fields: readonly Field[]): number[] => row.map((v, i) => v / SCALE[fields[i].q]);

/* ---------- Events ---------- */

interface EventField extends Field { n: string; opt?: true; list?: true; form?: true }
const ef = (n: string, field: Field, extra: Partial<EventField> = {}): EventField => ({ n, ...field, ...extra });
const ID = f('i', 0, 2 ** 31);
const id = (n: string, opt = false) => ef(n, ID, opt ? { opt: true } : {});
const P = (n: string) => ef(n, pos);
const A = (n: string) => ef(n, ang);
const S = (n: string) => ef(n, f('m', 0, 600));
const D = (n: string) => ef(n, f('c', 0, 1000));
const DMG = ef('dmg', f('d', -1, 10_000_000));
const STYLE = ef('style', count(WEAPON_STYLES.length));
const MOVE = ef('m', count(Object.keys(BossMove).length));
const HEAVY = (n: string, opt = false) => ef(n, count(HEAVIES.length), opt ? { opt: true } : {});
const ONE = (n: string) => ef(n, f('i', 1, 1), { opt: true });
const B = (n: string) => ef(n, bit);

/** The event kinds a replay may hold, and their fields in stored order. Index is the stored kind. */
const EVENT_SCHEMA: ReadonlyArray<readonly [GameEvent['k'], readonly EventField[]]> = [
  ['hit', [id('by'), id('c'), P('x'), P('z'), DMG, STYLE, B('kill'), B('stagger'), HEAVY('hv', true), ONE('fc')]],
  ['heavy', [id('by'), HEAVY('h'), P('x'), P('z'), A('yaw'), ef('c', f('c', 0, 1)), ONE('f'), ef('l', f('c', 0, 1000), { opt: true })]],
  ['swing', [id('by'), P('x'), P('z'), A('yaw'), STYLE]],
  ['bite', [id('c'), id('v'), P('x'), P('z'), DMG]],
  ['shot', [id('id'), id('by'), P('x'), P('z'), A('yaw'), D('speed'), D('range'), STYLE,
    ef('form', count(SHOT_FORMS.length), { opt: true, form: true }), id('target', true),
    ef('turn', f('m', -100, 100), { opt: true }), ef('width', f('c', 0, 1000), { opt: true }), HEAVY('hv', true), ONE('f')]],
  ['shotEnd', [id('id'), P('x'), P('z'), B('hit'), D('splash'), STYLE]],
  ['meteor', [id('id'), id('by'), P('x'), P('z'), S('delay'), D('radius'), STYLE]],
  ['meteorEnd', [id('id'), id('by'), P('x'), P('z'), D('radius'), STYLE]],
  ['dust', [P('x'), P('z'), ef('n', f('i', 0, 1_000_000)), id('to')]],
  ['bossTell', [id('c'), MOVE, P('x'), P('z'), A('yaw'), P('tx'), P('tz'), S('t'), id('v', true)]],
  ['bossHit', [id('c'), MOVE, P('x'), P('z'), A('yaw')]],
  ['bossShot', [id('id'), id('c'), P('x'), P('z'), A('yaw'), D('speed'), D('range'), D('r'),
    ef('f', count(Object.keys(BossShotForm).length), { opt: true }), id('tg', true), ef('tr', f('m', -100, 100), { opt: true })]],
  ['bossShotEnd', [id('id'), P('x'), P('z'), B('hit'), id('v'), ONE('fk')]],
  ['bossAim', [id('c'), MOVE, P('tx'), P('tz')]],
  ['bossMarks', [id('c'), MOVE, ef('p', pos, { list: true }), S('d'), S('s'), D('r')]],
  ['bossPulse', [id('c'), MOVE, P('x'), P('z'), D('r')]],
  ['bossLaunch', [id('c'), MOVE, P('x'), P('z'), P('tx'), P('tz'), S('t'), D('r'), D('r2')]],
  ['bossSpawn', [id('c'), P('x'), P('z')]],
  ['bossRoar', [id('c'), P('x'), P('z')]],
  ['fogEnter', [id('v'), P('x'), P('z')]],
  ['bossDmg', [id('c'), MOVE, id('v'), DMG]],
  ['bossBreak', [id('c'), P('x'), P('z')]],
  ['crit', [id('by'), id('c'), P('x'), P('z'), A('yaw'), ef('w', count(3)), ef('cls', count(CLASSES.length))]],
  ['critHit', [id('by'), id('c'), P('x'), P('z'), DMG, B('kill')]],
  ['bossRise', [id('c')]],
  ['duelHit', [id('v'), P('x'), P('z'), A('yaw'), DMG]],
  ['death', [id('v')]],
  ['respawn', [id('v')]],
  ['drink', [id('v')]],
];
const EVENT_KIND = new Map(EVENT_SCHEMA.map(([k], index) => [k as string, index]));

function writeEvent(w: Writer, event: GameEvent): void {
  const source = event as unknown as Record<string, unknown>;
  const [, fields] = EVENT_SCHEMA[EVENT_KIND.get(event.k)!];
  const optional = fields.filter((field) => field.opt);
  if (optional.length) {
    let mask = 0;
    optional.forEach((field, i) => {
      if (source[field.n] !== undefined) mask += 2 ** i;
    });
    w.uint(mask);
  }
  for (const field of fields) {
    const raw = source[field.n];
    if (field.opt && raw === undefined) continue;
    if (field.list) {
      const list = (Array.isArray(raw) ? raw : []).slice(0, MAX_MARKS);
      w.uint(list.length);
      for (const item of list) w.int(quantize(item, field));
    } else if (field.form) {
      w.int(Math.max(0, SHOT_FORMS.indexOf(raw as (typeof SHOT_FORMS)[number])));
    } else {
      w.int(quantize(raw, field));
    }
  }
}

function readEvent(r: Reader): GameEvent {
  const [k, fields] = EVENT_SCHEMA[r.uint(EVENT_SCHEMA.length - 1)];
  const optional = fields.filter((field) => field.opt).length;
  let mask = optional ? r.uint(2 ** optional - 1) : 0;
  // A fresh object with only the schema's keys, set one by one.
  const event: Record<string, unknown> = { k };
  for (const field of fields) {
    if (field.opt) {
      const present = mask % 2 === 1;
      mask = Math.floor(mask / 2);
      if (!present) continue;
    }
    if (field.list) {
      const length = r.uint(MAX_MARKS);
      const list: number[] = [];
      for (let i = 0; i < length; i += 1) list.push(checked(r.int(), field));
      event[field.n] = list;
    } else if (field.form) {
      event[field.n] = SHOT_FORMS[checked(r.int(), field)];
    } else {
      event[field.n] = checked(r.int(), field);
    }
  }
  return event as unknown as GameEvent;
}

/* ---------- Whole replay ---------- */

const ROSTER_FIELDS = {
  level: f('i', 1, 1000),
  stat: f('i', 0, MAX_STAT),
};

/** The recording as a payload. Values outside the format's ranges are clamped, so the result always decodes. */
export function encodeReplayPayload(replay: BossReplay): Uint8Array {
  const w = new Writer();
  const kind = Math.max(0, CREATURES.findIndex((c) => c.name === replay.bossName));
  w.uint(replay.mapVersion);
  w.uint(Date.parse(replay.startedAt) || 0);
  const duration = Math.min(MAX_REPLAY_DURATION_MS, Math.max(0, Math.round(replay.durationMs)));
  w.uint(duration);
  w.uint(Math.max(0, OUTCOMES.indexOf(replay.outcome)));
  w.uint(kind);
  w.uint(Math.min(10_000_000, replay.maxHealth));
  w.int(quantize(replay.arena.x, pos));
  w.int(quantize(replay.arena.z, pos));
  w.int(quantize(replay.arena.radius, f('c', 0, 1000)));

  const roster = replay.participants.filter((p) => USERNAME.test(p.username)).slice(0, MAX_REPLAY_ROSTER);
  const slot = new Map(roster.map((p, i) => [p.id, i]));
  w.uint(roster.length);
  for (const p of roster) {
    w.uint(p.id);
    w.uint(p.username.length);
    for (let i = 0; i < p.username.length; i += 1) w.byte(p.username.charCodeAt(i));
    w.uint(Math.max(0, CLASSES.findIndex((c) => c.id === p.classId)));
    for (const key of APPEARANCE_KEYS) w.uint(Math.max(0, Math.min(APPEARANCE_LIMITS[key] - 1, p.appearance[key] | 0)));
    w.uint(quantize(p.level, ROSTER_FIELDS.level));
    for (const key of STAT_KEYS) w.uint(quantize(p.stats[key], ROSTER_FIELDS.stat));
  }

  const frames = replay.frames.filter((frame) => frame.ms <= duration).slice(0, MAX_REPLAY_FRAMES);
  w.uint(frames.length);
  let lastMs = 0;
  let entries = 0;
  let prevPlayers = new Map<number, number[]>();
  let prevBoss: number[] | undefined;
  let prevBar: number[] | undefined;
  frames.forEach((frame, index) => {
    const key = index % KEYFRAME_EVERY === 0;
    const ms = Math.max(lastMs, Math.round(frame.ms));
    w.uint(ms - lastMs);
    lastMs = ms;
    const bar = frame.b;
    const cratered = !!bar && bar.length >= 10;
    w.uint((key ? 1 : 0) + (bar ? 2 : 0) + (cratered ? 4 : 0));
    const boss = [...frame.boss, frame.hp, frame.stance].map((v, i) => quantize(v, BOSS_ROW[i]));
    writeRow(w, boss, key ? undefined : prevBoss);
    prevBoss = boss;
    if (bar) {
      const row = BAR_ROW.map((field, i) => quantize(i < 8 || cratered ? bar[i] : 0, field));
      writeRow(w, row, key ? undefined : prevBar);
      prevBar = row;
    } else prevBar = undefined;
    const seen = new Set<number>();
    const players = frame.players.filter((p) => {
      const s = slot.get(p[0]);
      if (s === undefined || seen.has(s)) return false;
      seen.add(s);
      return true;
    }).slice(0, Math.max(0, MAX_REPLAY_PLAYER_ENTRIES - entries));
    entries += players.length;
    w.uint(players.length);
    const now = new Map<number, number[]>();
    for (const p of players) {
      const s = slot.get(p[0])!;
      const row = PLAYER_ROW.map((field, i) => quantize(p[i + 1], field));
      w.uint(s);
      writeRow(w, row, key ? undefined : prevPlayers.get(s));
      now.set(s, row);
    }
    prevPlayers = now;
  });

  const events = replay.events.filter((e) => EVENT_KIND.has(e.event.k) && e.ms <= duration).slice(0, MAX_REPLAY_EVENTS);
  w.uint(events.length);
  lastMs = 0;
  for (const { ms, event } of events) {
    const at = Math.max(lastMs, Math.round(ms));
    w.uint(at - lastMs);
    lastMs = at;
    w.uint(EVENT_KIND.get(event.k)!);
    writeEvent(w, event);
  }
  return w.finish();
}

/** Reads a payload, checking every value. Throws ReplayFormatError for anything that is not a valid recording. */
export function decodeReplayPayload(bytes: Uint8Array): BossReplay {
  if (bytes.length > MAX_REPLAY_PAYLOAD_BYTES) bad();
  const r = new Reader(bytes);
  const mapVersion = r.uint(1_000_000);
  const started = r.uint(4_102_444_800_000); // before the year 2100
  const durationMs = r.uint(MAX_REPLAY_DURATION_MS);
  const outcome = OUTCOMES[r.uint(OUTCOMES.length - 1)];
  const bossKind = CREATURES[r.uint(CREATURES.length - 1)];
  const maxHealth = r.uint(10_000_000);
  const arena = { x: checked(r.int(), pos), z: checked(r.int(), pos), radius: checked(r.int(), f('c', 0, 1000)) };

  const rosterSize = r.uint(MAX_REPLAY_ROSTER);
  const participants: PlayerInfo[] = [];
  const ids = new Set<number>();
  for (let i = 0; i < rosterSize; i += 1) {
    const pid = r.uint(2 ** 31);
    if (ids.has(pid)) bad();
    ids.add(pid);
    const length = r.uint(20);
    let username = '';
    for (let c = 0; c < length; c += 1) username += String.fromCharCode(r.byte());
    if (!USERNAME.test(username)) bad();
    const classDef = CLASSES[r.uint(CLASSES.length - 1)];
    const appearance = {} as Appearance;
    for (const key of APPEARANCE_KEYS) appearance[key] = r.uint(APPEARANCE_LIMITS[key] - 1);
    const level = checked(r.uint(), ROSTER_FIELDS.level);
    const stats = {} as Stats;
    for (const key of STAT_KEYS) stats[key] = checked(r.uint(), ROSTER_FIELDS.stat);
    participants.push({
      id: pid, username, avatarUrl: null, classId: classDef.id,
      appearance: normalizeAppearance(classDef.id, appearance), level, stats,
    });
  }

  const frameCount = r.uint(MAX_REPLAY_FRAMES);
  if (frameCount === 0) bad();
  const frames: ReplayFrame[] = [];
  let ms = 0;
  let entries = 0;
  let prevPlayers = new Map<number, number[]>();
  let prevBoss: number[] | undefined;
  let prevBar: number[] | undefined;
  for (let index = 0; index < frameCount; index += 1) {
    ms += r.uint(MAX_REPLAY_DURATION_MS);
    if (ms > durationMs) bad();
    const flags = r.uint(7);
    const key = (flags & 1) === 1;
    if (key !== (index % KEYFRAME_EVERY === 0)) bad();
    if (!key && !prevBoss) bad();
    const boss = readRow(r, BOSS_ROW, key ? undefined : prevBoss);
    prevBoss = boss;
    const bossValues = values(boss, BOSS_ROW);
    const frame: ReplayFrame = {
      ms,
      players: [],
      boss: bossValues.slice(0, 7) as CreatureSnapshot,
      hp: bossValues[7],
      stance: bossValues[8],
    };
    if (flags & 2) {
      const bar = readRow(r, BAR_ROW, key ? undefined : prevBar);
      prevBar = bar;
      const v = values(bar, BAR_ROW);
      frame.b = (flags & 4 ? v : v.slice(0, 8)) as BossSnapshot;
    } else {
      if (flags & 4) bad();
      prevBar = undefined;
    }
    const playerCount = r.uint(rosterSize);
    entries += playerCount;
    if (entries > MAX_REPLAY_PLAYER_ENTRIES) bad();
    const now = new Map<number, number[]>();
    for (let i = 0; i < playerCount; i += 1) {
      const s = r.uint(rosterSize - 1);
      if (now.has(s)) bad();
      const row = readRow(r, PLAYER_ROW, key ? undefined : prevPlayers.get(s));
      now.set(s, row);
      frame.players.push([participants[s].id, ...values(row, PLAYER_ROW)] as PlayerSnapshot);
    }
    prevPlayers = now;
    frames.push(frame);
  }

  const eventCount = r.uint(MAX_REPLAY_EVENTS);
  const events: ReplayEvent[] = [];
  ms = 0;
  for (let i = 0; i < eventCount; i += 1) {
    ms += r.uint(MAX_REPLAY_DURATION_MS);
    if (ms > durationMs) bad();
    events.push({ ms, event: readEvent(r) });
  }
  if (!r.done) bad();
  return {
    version: REPLAY_VERSION, mapVersion, startedAt: new Date(started).toISOString(), durationMs, outcome,
    bossName: bossKind.name, maxHealth, arena, participants, frames, events,
  };
}

/** The 9 byte file header in front of the compressed payload. */
export function replayFileHeader(payloadLength: number): Uint8Array {
  const header = new Uint8Array(REPLAY_HEADER_BYTES);
  header.set(REPLAY_MAGIC, 0);
  header[4] = REPLAY_FILE_VERSION;
  new DataView(header.buffer).setUint32(5, payloadLength, true);
  return header;
}

/** Checks the header and returns the payload length it states. The compressed payload starts at REPLAY_HEADER_BYTES. */
export function readReplayFileHeader(file: Uint8Array): number {
  if (file.length < REPLAY_HEADER_BYTES + 18 || file.length > MAX_REPLAY_FILE_BYTES) bad();
  for (let i = 0; i < REPLAY_MAGIC.length; i += 1) if (file[i] !== REPLAY_MAGIC[i]) bad();
  if (file[4] !== REPLAY_FILE_VERSION) bad();
  const length = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(5, true);
  if (length === 0 || length > MAX_REPLAY_PAYLOAD_BYTES) bad();
  return length;
}
