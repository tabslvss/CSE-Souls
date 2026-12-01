import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ARENA_FOG } from '../../../shared/arena';
import { BOSS_MOVES, BOSS_STANCE, BossShotForm, bossMoveName, type BossMoveName } from '../../../shared/boss';
import { WEAPON_STYLES, weaponFor } from '../../../shared/combat';
import { CREATURES } from '../../../shared/creatures';
import { BOSS_GRACE_ID } from '../../../shared/layout';
import type { BossSnapshot, GameEvent, PlayerSnapshot } from '../../../shared/protocol';
import { replayFrameIndex, type BossReplay, type ReplayFrame } from '../../../shared/replay';
import { animationFor, deriveStats } from '../../../shared/sim';
import { getSettings, outputScaleFor, SHAKE_SCALE, subscribeSettings, type Settings } from '../settings';
import { sound, type LoopHandle } from '../sound';
import { worldPhase } from '../scene/worldClock';
import { releaseSharedAssets } from './characters';
import { CreatureField, preloadCreatureModel } from './creatures';
import { FogGateView } from './fogGate';
import { AWAKEN_IMPACT_FRAMES } from './fx/bossAwaken';
import { CameraFx } from './fx/camera';
import { CriticalFx } from './fx/critical';
import { GameFx } from './fx/effects';
import { landHit, meteorBlast, takeHit, type FeelParts } from './fx/feel';
import { GraceField } from './graces';
import { ImpactSequencer, setImpactFramesEnabled } from './impactFrames';
import type { RemoteFrame } from './net';
import { PsxRenderer } from './psxRenderer';
import { ReplayCast, type ReplayAvatar } from './replay/replayCast';
import { createWorld } from './world';

/*
 * The replay viewer. It draws a recorded boss fight with the game's own parts: the world and PS1 renderer, the
 * players' real models and weapons, the boss with its look, and every effect module, fed the recorded events the
 * way GameClient feeds the live ones (GameClient.onGameEvent). Nothing here talks to the server.
 *
 * Everything runs on the playback clock: pause stops it, speed scales it. Seeking back (or far ahead) clears the
 * effects, then plays the few seconds before the target silently and fast, so warnings, spells and poses that
 * began before it are on screen exactly as they were.
 */

/** Creature bodies are drawn this far behind their newest snapshot (creatures.ts INTERPOLATION_DELAY_MS). */
const CREATURE_DELAY_MS = 110;
/** How much of the fight before a seek target is replayed silently to rebuild what was on screen. */
const WARM_MS = 6000;
/** A stance break or a long windup before that is reached back to as well, up to this far. */
const WARM_MAX_MS = 16000;
/** Forward jumps up to this long are played through silently instead of starting over. */
const FORWARD_SKIP_MS = 8000;
/** Anything further than this from the last drawn moment is a seek, not playback. */
const JUMP_MS = 400;
/** The size of one silent step while catching up. */
const WARM_STEP_MS = 50;
const HIT_MAX_HEIGHT = 2.4;
const EFFECT_HEIGHT = 1.2;
const BOSS_FEEL_METERS = 36;
const CRIT_NUMBER_MS = 1800;
const LANTERN_COLOR = 0xffdcb0;
const LANTERN_POWER = 9;
const LANTERN_RANGE = 18;
const LANTERN_HEIGHT = 3;
const FOLLOW_HEIGHT = 1.3;
const BOSS_SHAKE: Record<BossMoveName, number> = {
  swipe: 0.25, charge: 0.3, leap: 1, fireballs: 0, stomp: 0.75, gravityWell: 0.5, binaryRain: 0.3, ascend: 1.4, meteorDive: 1.2, forkBomb: 0.2,
};

/** Who the camera follows: a player's id, or 0 for the free camera. */
export type ReplayFollow = number;

/** One recorded player at a moment, blended between frames the way net.ts blends other players. */
function frameAt(a: PlayerSnapshot, b: PlayerSnapshot, t: number, out: RemoteFrame): RemoteFrame {
  // Positions blend; timers and counters come from whichever frame is nearer, so a swing starts within 50 ms.
  const near = t < 0.5 ? a : b;
  const teleport = Math.hypot(b[1] - a[1], b[2] - a[2]) > 8;
  const k = teleport ? (t < 0.5 ? 0 : 1) : t;
  out.time = 0;
  out.x = a[1] + (b[1] - a[1]) * k;
  out.z = a[2] + (b[2] - a[2]) * k;
  out.yaw = a[3] + Math.atan2(Math.sin(b[3] - a[3]), Math.cos(b[3] - a[3])) * k;
  out.moving = near[5];
  out.dodgeTime = near[6];
  out.attackTime = near[7];
  out.attackCount = near[8];
  out.deadTime = near[17];
  out.staggerTime = near[14];
  out.drinkTime = near[19];
  out.jumpTime = b[20] > a[20] ? b[20] : a[20] + (b[20] - a[20]) * t;
  out.resting = near[21];
  // A critical's travel lands between two frames, so it stays on until both say it's over (as net.ts does).
  out.criticalTime = Math.max(Number.isFinite(a[22]) ? a[22] : 0, Number.isFinite(b[22]) ? b[22] : 0);
  out.arena = Number.isFinite(near[23]) ? near[23] : 0;
  out.fogTime = Number.isFinite(near[24]) ? near[24] : 0;
  out.pullTime = Number.isFinite(near[25]) ? near[25] : 0;
  out.heavy = Number.isFinite(near[28]) ? near[28] : 0;
  out.charge = Number.isFinite(near[29]) ? near[29] : 0;
  return out;
}

function blankFrame(): RemoteFrame {
  return {
    time: 0, x: 0, z: 0, yaw: 0, moving: 0, dodgeTime: 0, attackTime: 0, attackCount: 0, deadTime: 0, staggerTime: 0,
    drinkTime: 0, jumpTime: 0, resting: 0, criticalTime: 0, fogTime: 0, arena: 0, pullTime: 0, heavy: 0, charge: 0,
  };
}

/** What the page draws over the picture: the boss bar and each player's health. */
export interface ReplayHud {
  boss: { name: string; share: number; stance: number; stunned: boolean; stun: number; phase: number; fighters: number; dead: boolean } | null;
  players: { id: number; name: string; health: number; maxHealth: number; dead: boolean; present: boolean }[];
}

/** The boss bar at a moment: from the recorded bar (version 2), or worked out from the frame (version 1). */
export function replayHud(replay: BossReplay, ms: number): ReplayHud {
  const frames = replay.frames;
  if (!frames.length) return { boss: null, players: [] };
  const frame = frames[replayFrameIndex(frames, ms)];
  const kind = CREATURES[frame.boss[1]];
  const bar = frame.b;
  let boss: ReplayHud['boss'] = null;
  if (bar) {
    const max = Math.max(1, bar[3]);
    const stunLeft = Number.isFinite(bar[5]) ? bar[5] / 10 : 0;
    boss = {
      name: kind?.name ?? replay.bossName,
      share: Math.max(0, Math.min(100, (bar[2] / max) * 100)),
      stance: Math.max(0, Math.min(100, (bar[4] / 255) * 100)),
      stunned: stunLeft > 0,
      stun: Math.min(100, (stunLeft / BOSS_STANCE.stunSeconds) * 100),
      phase: bar[7] === 2 ? 2 : 1,
      fighters: Number.isFinite(bar[6]) ? bar[6] : 1,
      dead: false,
    };
  } else {
    const dead = frame.hp <= 0;
    // Version 1 kept the boss's base health, not the one scaled for the number of fighters: the percent is right.
    const share = Number.isFinite(frame.boss[6]) ? frame.boss[6] : (frame.hp / Math.max(1, replay.maxHealth)) * 100;
    boss = {
      name: kind?.name ?? replay.bossName,
      share: dead ? 0 : Math.max(0, Math.min(100, share)),
      stance: Math.max(0, Math.min(100, (frame.stance / BOSS_STANCE.max) * 100)),
      stunned: false,
      stun: 0,
      phase: 1,
      fighters: frame.players.length,
      dead,
    };
  }
  if (frame.hp <= 0 || frame.boss[6] <= 0) {
    boss.dead = true;
    boss.share = 0;
  }
  const players = replay.participants.map((info) => {
    const entry = frame.players.find((p) => p[0] === info.id);
    const maxHealth = deriveStats(info.stats, weaponFor(info.classId, info.appearance.variant)).maxHealth;
    return {
      id: info.id,
      name: info.username,
      health: entry ? Math.max(0, entry[12]) : 0,
      maxHealth,
      dead: !!entry && entry[17] > 0,
      present: !!entry,
    };
  });
  return { boss, players };
}

export class ReplayScene {
  private readonly canvas = document.createElement('canvas');
  private readonly psx: PsxRenderer;
  private readonly world;
  private readonly camera = new THREE.PerspectiveCamera(58, 1, 0.1, 1000);
  private readonly controls: OrbitControls;
  private readonly fx: GameFx;
  private readonly cameraFx = new CameraFx();
  private readonly feel: FeelParts;
  private readonly creatures: CreatureField;
  private readonly critFx: CriticalFx;
  private readonly fogGate: FogGateView;
  private readonly graces: GraceField;
  private readonly cast: ReplayCast;
  private readonly lantern = new THREE.PointLight(LANTERN_COLOR, LANTERN_POWER, LANTERN_RANGE, 1.5);
  private readonly resize: ResizeObserver;
  private readonly unsubscribeSettings: () => void;
  private readonly bossId: number;
  /** When the boss awakened (its Root Access crash), for a version 1 recording with no phase in its frames. */
  private readonly awakenAt: { ms: number; x: number; z: number } | null;
  private readonly critNumbers = new Map<number, HTMLElement>();
  private readonly scratch = blankFrame();
  private readonly critSpot = { x: 0, y: 0, z: 0 };
  private readonly impactFocus = { x: 0.5, y: 0.5 };
  private readonly weakSpot = { x: 0, y: 0, z: 0 };
  private readonly weakPointAt = () => {
    this.creatures.copyBossHead(this.stunnedBoss, this.weakSpot);
    return this.weakSpot;
  };
  private readonly savedPosition = new THREE.Vector3();
  private readonly savedQuaternion = new THREE.Quaternion();
  private readonly followAt = new THREE.Vector3();
  private readonly look = new THREE.Vector3();

  /** The playback time everything has been brought up to, in ms. */
  private ms = 0;
  /** Index of the next event to play, and of the next frame the boss's body has not been given. */
  private eventCursor = 0;
  private creatureCursor = 0;
  /** The clock the boss's body reads (CreatureField.now). */
  private creatureClock = 0;
  private fogUp: boolean | null = null;
  private stunnedBoss = 0;
  private stunLoop: LoopHandle | null = null;
  private silent = false;
  private audible = false;
  private busy = false;
  private ready = false;
  private disposed = false;
  private lastReal = 0;
  private follow: ReplayFollow = 0;
  private followFresh = true;
  /** Called when the boss falls or the fight opens, for the page's title cards. */
  onTitle: ((kind: 'boss' | 'victory', at: number) => void) | null = null;

  constructor(private readonly host: HTMLElement, private readonly plates: HTMLElement, private readonly replay: BossReplay) {
    this.canvas.className = 'replay-canvas';
    host.prepend(this.canvas);
    this.psx = new PsxRenderer(this.canvas);
    // The sky as it was when the fight happened.
    this.world = createWorld({ fixedPhase: worldPhase(Date.parse(replay.startedAt) || Date.now()) });
    this.fx = new GameFx(this.world.scene, this.camera);
    this.feel = { fx: this.fx, camera: this.cameraFx, vhs: this.psx.vhs };
    this.creatures = new CreatureField(this.world.scene, this.fx, this.camera, this.canvas, plates);
    this.creatures.now = () => this.creatureClock;
    this.fx.arcane.findTarget = (id, out) => this.creatures.copyLivingChest(id, out);
    this.creatures.onBossImpact = (x, z, power) => this.bossShake(x, z, power);
    this.critFx = new CriticalFx({ scene: this.world.scene, camera: this.camera, fx: this.fx, cameraFx: this.cameraFx, psx: this.psx });
    this.fogGate = new FogGateView(this.world.scene, this.camera);
    this.graces = new GraceField(this.world.scene, this.world.graces);
    this.world.scene.add(this.lantern);
    this.cast = new ReplayCast({
      scene: this.world.scene, camera: this.camera, canvas: this.canvas, plates, fx: this.fx, feel: this.feel,
      critFx: this.critFx, creatures: this.creatures, psx: this.psx, bossId: () => this.bossId,
    });
    this.bossId = replay.frames[0]?.boss[0] ?? 0;
    const crash = replay.events.find(({ event }) => event.k === 'bossHit' && bossMoveName(event.m) === 'ascend');
    this.awakenAt = crash && crash.event.k === 'bossHit' ? { ms: crash.ms, x: crash.event.x, z: crash.event.z } : null;

    const { x, z } = replay.arena;
    this.camera.position.set(x + 26, 18, z + 30);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.target.set(x, 2, z);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.minDistance = 2.5;
    this.controls.maxDistance = 90;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.addEventListener('start', () => {
      this.followFresh = false;
    });

    this.resize = new ResizeObserver(() => this.fit());
    this.resize.observe(host);
    this.fit();
    this.applySettings(getSettings());
    this.unsubscribeSettings = subscribeSettings((settings) => this.applySettings(settings));
  }

  private applySettings(settings: Readonly<Settings>): void {
    this.psx.setRenderScale(settings.renderScale);
    this.psx.setOutputScale(outputScaleFor(settings.quality));
    if (this.camera.fov !== settings.fov) {
      this.camera.fov = settings.fov;
      this.camera.updateProjectionMatrix();
    }
    this.cameraFx.setShakeScale(SHAKE_SCALE[settings.screenShake]);
    setImpactFramesEnabled(settings.impactFrames);
  }

  private fit(): void {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.psx.setSize(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  /** Loads every model the fight needs, then sets the scene to its first moment. */
  async load(): Promise<void> {
    const kind = CREATURES[this.replay.frames[0]?.boss[1] ?? -1];
    await Promise.all([
      this.world.ready,
      kind ? preloadCreatureModel(kind.model ?? kind.id).catch(() => undefined) : Promise.resolve(),
      ...this.replay.participants.map((info) => this.cast.add(info)),
    ]);
    if (this.disposed) return;
    // The shaders a stance break and a critical need, built now and not in the middle of the fight.
    this.critFx.prewarm(this.psx.renderer);
    this.psx.prewarm();
    await this.rebuild(0);
    this.ready = true;
  }

  /** The camera follows this player (0 for the free camera). */
  setFollow(id: ReplayFollow): void {
    this.follow = id;
    this.followFresh = true;
  }

  /** Called on pause: any looping sound stops with the picture. */
  pauseSound(): void {
    this.stopLoops();
  }

  private stopLoops(): void {
    sound.stopLoops();
    this.stunLoop = null;
  }

  /**
   * Draws the fight at ms. playing and rate say how the page's clock is moving, for sound: it plays only at normal
   * speed. Call once per animation frame.
   */
  draw(ms: number, playing: boolean, rate: number): void {
    if (this.disposed) return;
    const now = performance.now();
    const realSeconds = Math.min(0.1, this.lastReal > 0 ? (now - this.lastReal) / 1000 : 0);
    this.lastReal = now;
    if (!this.ready) return;
    if (!this.busy) {
      const target = Math.max(0, Math.min(this.replay.durationMs, ms));
      const ahead = target - this.ms;
      if (ahead < -1 || ahead > FORWARD_SKIP_MS) {
        void this.rebuild(target);
      } else if (ahead > JUMP_MS) {
        this.catchUp(target);
      } else if (ahead > 0) {
        this.audible = playing && rate === 1;
        this.step(target, ahead / 1000);
      } else {
        // Paused: the world holds still, but the camera and screen effects still settle.
        this.audible = false;
        this.step(this.ms, 0);
      }
    }
    // While a seek rebuilds the scene, the last picture stays up rather than a half-built one.
    if (!this.busy) this.render(realSeconds);
  }

  /** Clears everything and rebuilds the moment target from a few seconds before it, silently. */
  private async rebuild(target: number): Promise<void> {
    this.busy = true;
    try {
      const frames = this.replay.frames;
      const events = this.replay.events;
      // Back far enough to catch a stance break still in effect, or a long windup still running.
      let start = Math.max(0, target - WARM_MS);
      let broke = -1;
      for (let i = 0; i < events.length && events[i].ms <= target; i += 1) {
        const { event, ms } = events[i];
        if (event.k === 'bossBreak') broke = ms;
        else if (event.k === 'bossRise' || event.k === 'bossTell') broke = -1;
        if (event.k === 'bossTell' && ms < start && ms + event.t * 1000 + 1500 > target) start = ms;
      }
      if (broke >= 0) start = Math.min(start, broke);
      start = Math.max(0, Math.max(start - 50, target - WARM_MAX_MS));

      this.stopLoops();
      this.endStun();
      this.cast.reset();
      this.fx.boss.reset(this.bossId);
      this.fx.boss.clearShots();
      this.fx.clearProjectiles();
      this.creatures.forget(this.bossId);
      this.cameraFx.clear();
      this.psx.impact.cancel();
      this.clearCritNumbers();
      this.followFresh = true;

      this.ms = start;
      this.eventCursor = 0;
      while (this.eventCursor < events.length && events[this.eventCursor].ms < start) this.eventCursor += 1;
      // The frame at or before start, so the body is placed and blended from the right spot.
      this.creatureCursor = replayFrameIndex(frames, start);
      this.feedCreatures(start);
      this.applyBossBar(frames[replayFrameIndex(frames, start)], true);
      this.syncFog(frames[replayFrameIndex(frames, start)], false);
      // The boss's model is already downloaded: it attaches to the new body on the next turn.
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      if (this.disposed) return;
      this.catchUp(target);
    } finally {
      if (!this.disposed) this.busy = false;
    }
  }

  /** Plays from the current moment to target in small silent steps. */
  private catchUp(target: number): void {
    this.silent = true;
    this.cast.silent = true;
    this.audible = false;
    try {
      while (this.ms < target) {
        const next = Math.min(target, this.ms + WARM_STEP_MS);
        this.step(next, (next - this.ms) / 1000);
      }
    } finally {
      this.silent = false;
      this.cast.silent = false;
    }
  }

  /** Brings everything from this.ms to ms: the boss's snapshots, the events, the players, and every effect. */
  private step(ms: number, seconds: number): void {
    const enabled = sound.enabled;
    if (!this.audible) sound.enabled = false;
    try {
      this.advance(ms, seconds);
    } finally {
      sound.enabled = enabled;
    }
  }

  private advance(ms: number, seconds: number): void {
    const frames = this.replay.frames;
    const events = this.replay.events;
    this.feedCreatures(ms);
    const index = replayFrameIndex(frames, ms);
    const a = frames[index];
    const b = frames[Math.min(index + 1, frames.length - 1)];
    const t = b.ms > a.ms ? Math.max(0, Math.min(1, (ms - a.ms) / (b.ms - a.ms))) : 0;
    this.applyBossBar(a, false);
    this.syncFog(a, !this.silent);
    while (this.eventCursor < events.length && events[this.eventCursor].ms <= ms) {
      this.onEvent(events[this.eventCursor].event);
      this.eventCursor += 1;
    }
    this.ms = ms;
    this.creatureClock = ms + CREATURE_DELAY_MS;

    for (const avatar of this.cast.avatars.values()) {
      const pa = a.players.find((p) => p[0] === avatar.id);
      if (!pa) {
        this.cast.hide(avatar);
        continue;
      }
      const pb = b.players.find((p) => p[0] === avatar.id) ?? pa;
      const frame = frameAt(pa, pb, t, this.scratch);
      this.cast.update(avatar, frame, animationFor(frame), seconds, seconds);
      if (frame.fogTime > 0) this.fogGate.walkerAt(avatar.id, frame.x, frame.z, frame.fogTime);
      if (frame.pullTime > 0) this.fx.boss.dragged(frame.x, frame.z, this.wellX, this.wellZ);
    }
    this.creatures.update(seconds, seconds, seconds);
    this.critFx.update(seconds, seconds);
    const bossYaw = this.creatures.yawOf(this.bossId);
    if (bossYaw !== null) this.fx.boss.aim(this.bossId, bossYaw);
    this.fx.update(seconds);
    this.fogGate.update(seconds, this.camera.position.x, this.camera.position.z, 0);
    this.graces.update(seconds, this.controls.target.x, this.controls.target.z);
  }

  private wellX = 0;
  private wellZ = 0;

  /** Gives the boss's body every recorded snapshot up to one frame past ms, each stamped with its own time. */
  private feedCreatures(ms: number): void {
    const frames = this.replay.frames;
    while (this.creatureCursor < frames.length && frames[this.creatureCursor].ms <= ms + CREATURE_DELAY_MS) {
      const frame = frames[this.creatureCursor];
      this.creatureClock = frame.ms;
      this.creatures.applySnapshot([frame.boss]);
      this.creatureCursor += 1;
    }
    this.creatureClock = ms + CREATURE_DELAY_MS;
  }

  /** GameClient.onBoss: the phase 2 look and the crater, from the recorded bar or the recorded crash. */
  private applyBossBar(frame: ReplayFrame, force: boolean): void {
    const bar: BossSnapshot | undefined = frame.b;
    const alive = frame.boss[6] > 0 && frame.hp > 0;
    if (!alive) return;
    let phase = 1;
    let crater: { x: number; z: number } | null = null;
    if (bar) {
      phase = bar[7] === 2 ? 2 : 1;
      if (Number.isFinite(bar[8]) && Number.isFinite(bar[9])) crater = { x: bar[8] as number, z: bar[9] as number };
    } else if (this.awakenAt && frame.ms >= this.awakenAt.ms) {
      phase = 2;
      crater = this.awakenAt;
    }
    // The crash itself turns phase 2 on (with its burst); the bar only keeps it there, as in the game.
    if (phase === 2 || force) {
      this.creatures.setBossPhase(this.bossId, phase);
      this.fx.boss.setPhase(this.bossId, phase);
    }
    if (crater) this.fx.boss.crater(this.bossId, crater.x, crater.z);
  }

  /** The golden mist in the gate, up while the fight is on (GameClient.syncArena). */
  private syncFog(frame: ReplayFrame, animate: boolean): void {
    if (!frame.players.length) return;
    const up = frame.players.some((p) => Number.isFinite(p[23]) && (p[23] & ARENA_FOG) !== 0);
    if (up === this.fogUp) return;
    const first = this.fogUp === null;
    this.fogUp = up;
    this.fogGate.setUp(up, animate && !first);
    this.graces.setDormant(BOSS_GRACE_ID, up, animate && !first);
  }

  /** The player whose view the screen effects follow: the one the camera follows, if any. */
  private isPov(id: number): boolean {
    return !this.silent && this.follow !== 0 && id === this.follow;
  }

  /** GameClient.onGameEvent, for a spectator. Keep the two in step. */
  private onEvent(event: GameEvent): void {
    const { fx, creatures, cast } = this;
    switch (event.k) {
      case 'hit': {
        const attacker = cast.avatars.get(event.by);
        const dirYaw = attacker ? Math.atan2(event.x - attacker.x, event.z - attacker.z) : 0;
        const height = Math.min(HIT_MAX_HEIGHT, creatures.chestHeight(event.c));
        const kind = creatures.kindOf(event.c);
        landHit(this.feel, { x: event.x, y: height, z: event.z }, dirYaw, event.style, { kill: event.kill === 1, mine: this.isPov(event.by) });
        creatures.onHit(event.c, event.dmg, dirYaw, false, event.kill === 1);
        if (event.hv !== undefined) fx.heavy.hit(event, height, false);
        if (event.kill === 1 && kind?.behavior === 'boss') this.onBossFell(event.c);
        break;
      }
      case 'bossTell': {
        const move = bossMoveName(event.m);
        if (!move) break;
        creatures.bossTell(event.c, event.m, event.x, event.z, event.yaw, event.tx, event.tz, event.t);
        const follow = typeof event.v === 'number' && event.v > 0 ? this.follower(event.v) : undefined;
        fx.boss.tell(event.c, move, event.x, event.z, event.yaw, event.tx, event.tz, event.t, follow);
        sound.bossTell(move, { x: event.x, z: event.z });
        if (move === 'meteorDive') sound.bossDive({ x: event.x, z: event.z }, event.t, BOSS_MOVES.meteorDive.crouchSeconds);
        break;
      }
      case 'bossHit': {
        const move = bossMoveName(event.m);
        if (!move) break;
        if (move === 'gravityWell') {
          this.wellX = event.x;
          this.wellZ = event.z;
        }
        creatures.bossHit(event.c, event.m, event.x, event.z, event.yaw);
        fx.boss.hit(event.c, move, event.x, event.z, event.yaw, creatures.bossSize(event.c));
        sound.bossHitFor(move, { x: event.x, z: event.z });
        const shake = BOSS_SHAKE[move];
        if (shake > 0) this.bossShake(event.x, event.z, shake);
        if (move === 'ascend') {
          // The crash: the dithered impact frames everyone in the arena saw.
          if (!this.silent && this.nearCamera(event.x, event.z, 45)) {
            this.critSpot.x = event.x;
            this.critSpot.y = 0.5;
            this.critSpot.z = event.z;
            if (!ImpactSequencer.screenFocus(this.critSpot, this.camera, this.impactFocus)) {
              this.impactFocus.x = 0.5;
              this.impactFocus.y = 0.5;
            }
            this.psx.impact.play(AWAKEN_IMPACT_FRAMES.frames, { focus: this.impactFocus, accent: AWAKEN_IMPACT_FRAMES.accent });
          }
          creatures.setBossPhase(event.c, 2);
        }
        break;
      }
      case 'bossLaunch':
        if (![event.x, event.z, event.tx, event.tz, event.t].every(Number.isFinite)) break;
        creatures.bossLaunch(event.c, event.x, event.z, event.tx, event.tz, event.t);
        fx.boss.launch(event.c, event.x, event.z, event.tx, event.tz, event.t, event.r, event.r2);
        sound.bossAwakenLaunch({ x: event.x, z: event.z });
        sound.bossAwakenFall({ x: event.tx, z: event.tz }, event.t);
        break;
      case 'bossAim': {
        const move = bossMoveName(event.m);
        if (!move || !Number.isFinite(event.tx) || !Number.isFinite(event.tz)) break;
        creatures.bossAim(event.c, event.tx, event.tz);
        fx.boss.aimAt(event.c, move, event.tx, event.tz);
        break;
      }
      case 'bossMarks':
        if (!Array.isArray(event.p)) break;
        fx.boss.marks(event.c, event.p, event.d, event.s, event.r, (x, z) => sound.glyphImpact({ x, z }));
        break;
      case 'bossPulse': {
        const move = bossMoveName(event.m);
        if (!move) break;
        fx.boss.pulse(event.c, move, event.x, event.z, event.r);
        creatures.bossPulse(event.c, event.m);
        sound.bossPulse(move, { x: event.x, z: event.z }, event.r);
        this.bossShake(event.x, event.z, event.r > 0 ? 0.8 : 0.1);
        break;
      }
      case 'bossSpawn':
        creatures.bossSpawn(event.c, event.x, event.z);
        fx.boss.spawn(event.c, event.x, event.z);
        sound.bossRespawn({ x: event.x, z: event.z });
        break;
      case 'bossRoar':
        creatures.bossRoar(event.c);
        sound.bossRoarOpen({ x: event.x, z: event.z });
        fx.boss.roar(event.x, event.z, creatures.yawOf(event.c) ?? 0);
        this.bossShake(event.x, event.z, 0.4);
        if (!this.silent) this.onTitle?.('boss', this.ms);
        break;
      case 'fogEnter':
        this.fogGate.enter(event.x, event.z, false);
        break;
      case 'bossBreak':
        this.onBossBreak(event.c, event.x, event.z);
        break;
      case 'bossRise':
        cast.cancelCriticalsOn(event.c);
        creatures.bossRise(event.c);
        if (this.stunnedBoss === event.c) this.endStun();
        break;
      case 'crit': {
        const attacker = cast.avatars.get(event.by);
        if (attacker) attacker.critBoss = event.c;
        break;
      }
      case 'critHit': {
        const attacker = cast.avatars.get(event.by);
        const dirYaw = attacker?.crit.on ? attacker.crit.yaw : (attacker?.yaw ?? 0);
        const dealt = Number.isFinite(event.dmg) ? Math.max(0, Math.round(event.dmg)) : 0;
        creatures.onHit(event.c, dealt, dirYaw, false, event.kill === 1);
        if (!this.silent) this.critNumber(event.c, dealt, this.isPov(event.by));
        if (event.kill === 1) this.onBossFell(event.c);
        break;
      }
      case 'bossShot': {
        const follow = typeof event.tg === 'number' && event.tg > 0 ? this.follower(event.tg) : null;
        fx.boss.shot(event.id, event.x, event.z, event.yaw, event.speed, event.range, event.r, event.f ?? BossShotForm.Fire, follow, event.tr ?? 0);
        break;
      }
      case 'bossShotEnd': {
        const split = event.fk === 1;
        fx.boss.shotEnd(event.id, event.x, event.z, split);
        if (split) sound.forkSplit({ x: event.x, z: event.z });
        else sound.bossFireImpact({ x: event.x, z: event.z });
        break;
      }
      case 'bossDmg': {
        const victim = cast.avatars.get(event.v);
        const boss = creatures.chestOf(event.c);
        const fromYaw = victim && boss ? Math.atan2(victim.x - boss.x, victim.z - boss.z) : (creatures.yawOf(event.c) ?? 0);
        if (victim) {
          cast.flashAvatar(victim);
          fx.hit({ x: victim.x, y: EFFECT_HEIGHT, z: victim.z }, fromYaw, 'heavy', {});
          if (this.isPov(event.v)) takeHit(this.feel, fromYaw, Math.min(1, event.dmg / victim.derived.maxHealth));
          else sound.playGame('hit-player', { x: victim.x, z: victim.z, volume: 0.7 });
        }
        break;
      }
      case 'swing':
        break;
      case 'duelHit':
      case 'bite': {
        const creatureYaw = event.k === 'duelHit' ? event.yaw : (creatures.yawOf(event.c) ?? 0);
        fx.hit({ x: event.x, y: EFFECT_HEIGHT, z: event.z }, creatureYaw, 'blade', {});
        const victim = cast.avatars.get(event.v);
        if (victim) cast.flashAvatar(victim);
        sound.playGame('hit-player', { x: event.x, z: event.z, volume: 0.7 });
        break;
      }
      case 'heavy':
        fx.heavy.release(event, false);
        break;
      case 'shot': {
        if (event.form === 'wave' || event.form === 'pierce') {
          fx.heavy.shot(event);
        } else if (event.form === 'homing') {
          const shooter = cast.avatars.get(event.by);
          const from = new THREE.Vector3(event.x, EFFECT_HEIGHT, event.z);
          if (shooter?.visible) shooter.model.weaponTip(from);
          const bright = event.hv !== undefined ? (event.f === 1 ? 1.3 : 1) : 0;
          fx.arcane.bolt(event.id, event.x, event.z, from, event.yaw, event.speed, event.range, event.target ?? 0, event.turn ?? 0, bright);
        } else if (event.form === 'crescent') {
          fx.arcane.crescent(event.id, event.x, event.z, event.yaw, event.speed, event.range, event.width ?? 1);
        } else {
          const style = WEAPON_STYLES[event.style] ?? 'arrow';
          fx.spawnProjectile(event.id, { x: event.x, y: EFFECT_HEIGHT, z: event.z }, event.yaw, event.speed, event.range, style);
        }
        break;
      }
      case 'meteor': {
        const caster = cast.avatars.get(event.by);
        fx.arcane.meteorCast(event.id, event.x, event.z, event.delay, event.radius, caster?.x ?? event.x, caster?.z ?? event.z);
        sound.meteorFalling({ x: event.x, z: event.z }, event.delay);
        break;
      }
      case 'meteorEnd': {
        const distance = this.silent ? Infinity : Math.hypot(this.controls.target.x - event.x, this.controls.target.z - event.z);
        meteorBlast(this.feel, event.id, event.x, event.z, event.radius, distance, false);
        break;
      }
      case 'shotEnd':
        if (fx.heavy.shotEnd(event.id, event.x, event.z, event.hit === 1)) break;
        fx.endProjectile(event.id, { x: event.x, y: EFFECT_HEIGHT, z: event.z }, event.hit === 1, event.style);
        if (event.hit === 0 && WEAPON_STYLES[event.style] === 'magic') sound.playGame('magic-impact', { x: event.x, z: event.z, volume: 0.6 });
        break;
      case 'dust': {
        const earner = cast.avatars.get(event.to);
        fx.dustBurst({ x: event.x, y: 0.8, z: event.z }, Math.min(90, 14 + event.n * 8), earner ? earner.collector : null);
        break;
      }
      case 'death': {
        const avatar = cast.avatars.get(event.v);
        if (avatar) {
          cast.endCritical(avatar, true);
          sound.playGame('player-death', { x: avatar.x, z: avatar.z, volume: 0.6 });
          if (this.isPov(event.v)) {
            this.psx.vhs.glitch(1);
            this.psx.vhs.damageFlash(1);
          }
        }
        break;
      }
      case 'respawn': {
        const avatar = cast.avatars.get(event.v);
        if (avatar) {
          fx.respawn({ x: avatar.x, y: 0, z: avatar.z });
          sound.playGame('respawn', { x: avatar.x, z: avatar.z });
        }
        break;
      }
      case 'drink': {
        const drinker = cast.avatars.get(event.v);
        if (drinker) {
          sound.playGame('potion-drink', { x: drinker.x, z: drinker.z });
          sound.playGame('respawn', { x: drinker.x, z: drinker.z, volume: 0.3 });
        }
        break;
      }
    }
  }

  /** Where a player is drawn right now, for a warning or a shot that follows them. */
  private follower(id: number): () => { x: number; z: number } | null {
    const spot = { x: 0, z: 0 };
    return () => {
      const avatar = this.cast.avatars.get(id);
      if (!avatar || !avatar.visible) return null;
      spot.x = avatar.x;
      spot.z = avatar.z;
      return spot;
    };
  }

  private nearCamera(x: number, z: number, meters: number): boolean {
    return Math.hypot(this.controls.target.x - x, this.controls.target.z - z) < meters;
  }

  /** GameClient.bossShake, felt from where the camera looks instead of from your own character. */
  private bossShake(x: number, z: number, power: number): void {
    if (this.silent) return;
    const near = Math.max(0, 1 - Math.hypot(this.controls.target.x - x, this.controls.target.z - z) / BOSS_FEEL_METERS) * power;
    if (near <= 0.02) return;
    this.cameraFx.shake(0.15 + near * 0.6);
    this.cameraFx.fovKick(near * 2.5);
    this.psx.vhs.glitch(0.15 + near * 0.55);
    this.psx.vhs.echo(near * 0.4);
    this.psx.vhs.impact(near);
  }

  private onBossBreak(id: number, x: number, z: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    this.creatures.bossBreak(id);
    this.fx.boss.clear(id);
    this.critSpot.x = x;
    this.critSpot.y = 0;
    this.critSpot.z = z;
    this.critFx.bossBreak(this.critSpot, this.creatures.bossSize(id));
    sound.playGame('boss-stance-break', { x, z, duck: 0.8 });
    this.bossShake(x, z, 0.5);
    this.stunLoop?.stop(0.2);
    this.stunLoop = this.audible ? sound.startLoop('boss-stunned-loop', { x, z }) : null;
    this.stunnedBoss = id;
    this.critFx.weakPoint.show(this.weakPointAt);
  }

  private endStun(): void {
    if (this.stunnedBoss === 0) return;
    this.stunnedBoss = 0;
    this.stunLoop?.stop(0.8);
    this.stunLoop = null;
    this.critFx.weakPoint.hide();
  }

  private onBossFell(id: number): void {
    this.fx.boss.reset(id);
    if (this.stunnedBoss === id) this.endStun();
    if (!this.silent) this.onTitle?.('victory', this.ms);
  }

  /** A critical's damage, big and gold over the boss's head, as in the game. */
  private critNumber(id: number, damage: number, mine: boolean): void {
    if (damage <= 0 || !this.creatures.copyBossHead(id, this.critSpot)) return;
    const projected = new THREE.Vector3(this.critSpot.x, this.critSpot.y + 0.8, this.critSpot.z).project(this.camera);
    if (projected.z >= 1) return;
    const element = document.createElement('div');
    element.className = mine ? 'crit-number crit-number--mine' : 'crit-number';
    element.textContent = String(damage);
    element.style.left = `${((projected.x * 0.5 + 0.5) * this.canvas.clientWidth) | 0}px`;
    element.style.top = `${((-projected.y * 0.5 + 0.5) * this.canvas.clientHeight) | 0}px`;
    this.plates.append(element);
    const timer = window.setTimeout(() => {
      element.remove();
      this.critNumbers.delete(timer);
    }, CRIT_NUMBER_MS);
    this.critNumbers.set(timer, element);
  }

  private clearCritNumbers(): void {
    for (const [timer, element] of this.critNumbers) {
      window.clearTimeout(timer);
      element.remove();
    }
    this.critNumbers.clear();
  }

  /** The camera: free, or riding along with one player, then the screen effects, then the picture. */
  private render(realSeconds: number): void {
    const followed = this.follow !== 0 ? this.cast.avatars.get(this.follow) : undefined;
    if (followed && followed.visible) this.track(followed);
    this.controls.update();
    this.lantern.position.set(this.controls.target.x, LANTERN_HEIGHT, this.controls.target.z);
    this.world.update(this.controls.target.x, this.controls.target.z);

    // Screen shake moves the camera for this picture only; the orbit keeps its own place.
    this.savedPosition.copy(this.camera.position);
    this.savedQuaternion.copy(this.camera.quaternion);
    this.cameraFx.apply(this.camera, realSeconds);
    this.camera.updateMatrixWorld();
    this.cast.placePlates();
    this.look.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    sound.setListener(this.camera.position.x, this.camera.position.z, Math.atan2(this.look.x, this.look.z));
    this.psx.impact.update(realSeconds);
    this.psx.render(this.world.scene, this.camera);
    this.camera.position.copy(this.savedPosition);
    this.camera.quaternion.copy(this.savedQuaternion);
  }

  /** Moves the orbit along with the followed player, so dragging still circles them. */
  private track(avatar: ReplayAvatar): void {
    const { target } = this.controls;
    this.followAt.set(avatar.x, FOLLOW_HEIGHT + avatar.height * 0.5, avatar.z);
    if (this.followFresh) {
      // Behind and above them, the way the game's camera starts.
      this.followFresh = false;
      const back = 6.5;
      this.camera.position.set(avatar.x - Math.sin(avatar.yaw) * back, this.followAt.y + 2.6, avatar.z - Math.cos(avatar.yaw) * back);
      target.copy(this.followAt);
      return;
    }
    const dx = this.followAt.x - target.x;
    const dy = this.followAt.y - target.y;
    const dz = this.followAt.z - target.z;
    // A big jump (a respawn) cuts; anything else glides.
    const blend = Math.hypot(dx, dz) > 12 ? 1 : 0.35;
    target.x += dx * blend;
    target.y += dy * blend;
    target.z += dz * blend;
    this.camera.position.x += dx * blend;
    this.camera.position.y += dy * blend;
    this.camera.position.z += dz * blend;
  }

  dispose(): void {
    this.disposed = true;
    this.resize.disconnect();
    this.unsubscribeSettings();
    this.controls.dispose();
    this.clearCritNumbers();
    this.stopLoops();
    this.cast.dispose();
    this.critFx.dispose();
    this.fogGate.dispose();
    this.graces.dispose();
    this.creatures.dispose();
    this.fx.dispose();
    this.world.scene.remove(this.lantern);
    this.lantern.dispose();
    this.world.dispose();
    releaseSharedAssets();
    this.psx.dispose();
    this.canvas.remove();
  }
}
