import * as THREE from 'three';
import { CRITICAL_IMPACT_AT, CRITICAL_SECONDS, chargeShare, weaponFor, type WeaponStats, type WeaponStyle } from '../../../../shared/combat';
import { findClass } from '../../../../shared/classes';
import { MAP } from '../../../../shared/mapData';
import type { PlayerInfo } from '../../../../shared/protocol';
import { DRINK_HEAL_TIME, HEAVY_CHARGING, HEAVY_NONE, JUMP_SECONDS, deriveStats, jumpHeight, type AnimationId, type Derived } from '../../../../shared/sim';
import { sound, type FootSurface, type GameSfxName, type ImpactKind } from '../../sound';
import { ARMORY } from '../armory';
import { createCharacter, type CharacterModel } from '../characters';
import type { CreatureField } from '../creatures';
import { criticalFamily, type CriticalFamily, type CriticalFx } from '../fx/critical';
import type { GameFx } from '../fx/effects';
import { FootTrail, type FeelParts, type MoveKind } from '../fx/feel';
import type { HeavyView } from '../fx/heavy';
import { ImpactSequencer } from '../impactFrames';
import type { RemoteFrame } from '../net';
import type { PsxRenderer } from '../psxRenderer';

/*
 * The players in a replay, drawn the way GameClient draws other players: the real model, weapon and animation,
 * trails, heavy charge, critical hits, deaths, jumps and drinks. It follows GameClient's updateAvatar and its
 * drive* helpers step for step, with no local player: everyone is someone else. Keep the two in step.
 */

const NAMEPLATE_HEIGHT = 1.98;
const NAMEPLATE_MAX_DISTANCE = 60;
const SITTING_PLATE_DROP = 0.75;
const FLASH_DECAY = 10;
const BODY_BURN_AT = 2.4;
const BODY_BURN_SECONDS = 1.7;
const CRIT_MAX_CATCH_UP = 0.6;
const CRIT_NEAR_METERS = 14;
const TRAIL_LEAD: Record<WeaponStyle, number> = { heavy: 0.2, blade: 0.13, thrust: 0.12, magic: 0.14, arrow: 0 };
const TRAIL_FOLLOW = 0.09;
const SPELL_POWER_METEOR = 2.4;
const SPELL_POWER_BOLT = 1;
const SPELL_POWER_CRESCENT = 0.8;
const WIND_LEAD_SECONDS = 0.8;
const WIND_POWER: Partial<Record<string, number>> = { 'War hammer': 1.4, 'Double axe': 1.2, Zweihander: 1.2, 'Mace and shield': 0.7 };
const ROAD_STEP_WIDTH = 3;
const ZONE_SURFACES: Record<string, FootSurface> = {
  "Wanderer's Hearth": 'grass',
  'Whispering Woods': 'forest',
  Mistgate: 'stone',
  "Hartlof's Arena": 'stone',
};

const CRIT_IMPACT_SOUND: Record<CriticalFamily, ImpactKind> = {
  heavy: 'heavy', mace: 'heavy', zweihander: 'heavy', spear: 'heavy',
  katana: 'blade', longsword: 'blade',
  bow: 'arrow',
  staff: 'magic', wand: 'magic', quarterstaff: 'magic',
};

/** The same beats as GameClient's CRIT_CUES. */
interface CritCue { at: number; mark?: string; name: GameSfxName; volume?: number; pitch?: number }
const CRIT_CUES: Record<CriticalFamily, readonly CritCue[]> = {
  heavy: [
    { at: 0.2, mark: 'plant', name: 'footstep-stone' },
    { at: 0.243, name: 'crit-charge' },
    { at: 0.314, name: 'wind-heavy', pitch: 0.8 },
    { at: 0.81, mark: 'free', name: 'crit-debris', volume: 0.5 },
  ],
  mace: [
    { at: 0.08, name: 'dodge-roll', volume: 0.5 },
    { at: 0.243, name: 'crit-charge' },
    { at: 0.25, mark: 'bash', name: 'hit-metal' },
    { at: 0.25, mark: 'bash', name: 'hit-heavy', volume: 0.7 },
    { at: 0.4, mark: 'wind', name: 'swing-heavy' },
    { at: 0.5, mark: 'leap', name: 'wind-heavy', pitch: 0.9, volume: 0.7 },
  ],
  zweihander: [
    { at: 0.095, mark: 'drag', name: 'swing-heavy', pitch: 0.7, volume: 0.6 },
    { at: 0.243, name: 'crit-charge' },
    { at: 0.3, mark: 'spin', name: 'swing-heavy' },
    { at: 0.72, mark: 'rest', name: 'crit-debris', volume: 0.4 },
  ],
  katana: [
    { at: 0.063, name: 'crit-charge' },
    { at: 0.42, mark: 'dash', name: 'crit-blade-dash' },
    { at: 0.45, name: 'crit-blade-sheath' },
  ],
  longsword: [
    { at: 0.243, name: 'crit-charge' },
    { at: 0.3, name: 'swing-light' },
    { at: 0.38, name: 'swing-light' },
    { at: 0.46, name: 'swing-light' },
  ],
  bow: [
    { at: 0.2, mark: 'nock', name: 'bow-draw' },
    { at: 0.3, mark: 'land', name: 'dodge-roll', volume: 0.5 },
    { at: 0.25, mark: 'slowmo', name: 'crit-bow-slowmo' },
    { at: 0.43, mark: 'release', name: 'crit-bow-release' },
    { at: 0.43, mark: 'release', name: 'crit-arrow-fly' },
  ],
  spear: [
    { at: 0.12, mark: 'stamp', name: 'footstep-stone' },
    { at: 0.243, name: 'crit-charge' },
    { at: 0.28, mark: 'takeoff', name: 'swing-heavy' },
    { at: 0.45, mark: 'apex', name: 'crit-bow-slowmo', volume: 0.6 },
    { at: 0.77, mark: 'wrench', name: 'swing-light' },
  ],
  staff: [
    { at: 0.171, name: 'crit-magic-gather' },
    { at: 0.2, mark: 'rise', name: 'cast-magic', pitch: 0.6 },
  ],
  wand: [
    { at: 0.171, name: 'crit-magic-gather' },
    { at: 0.22, mark: 'circle', name: 'cast-magic', pitch: 0.8 },
  ],
  quarterstaff: [
    { at: 0.171, name: 'crit-magic-gather' },
    { at: 0.2, mark: 'spin', name: 'swing-light' },
    { at: 0.32, name: 'swing-light' },
    { at: 0.47, mark: 'catch', name: 'swing-heavy', pitch: 0.8 },
  ],
};

function onRoad(x: number, z: number): boolean {
  const { road } = MAP;
  for (let i = 0; i + 3 < road.length; i += 2) {
    const ax = road[i];
    const az = road[i + 1];
    const dx = road[i + 2] - ax;
    const dz = road[i + 3] - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / Math.max(0.001, dx * dx + dz * dz)));
    const ox = x - (ax + dx * t);
    const oz = z - (az + dz * t);
    if (ox * ox + oz * oz < ROAD_STEP_WIDTH * ROAD_STEP_WIDTH) return true;
  }
  return false;
}

function surfaceAt(x: number, z: number): FootSurface {
  if (onRoad(x, z)) return 'stone';
  for (const zone of MAP.zones) {
    if (x >= zone.minX && x <= zone.maxX && z >= zone.minZ && z <= zone.maxZ) return ZONE_SURFACES[zone.name] ?? 'dirt';
  }
  return 'dirt';
}

function moveKindFor(animation: AnimationId): MoveKind {
  if (animation === 'dodge') return 'roll';
  if (animation === 'run') return 'run';
  if (animation === 'walk') return 'walk';
  return 'still';
}

interface Critical {
  on: boolean;
  originX: number;
  originZ: number;
  yaw: number;
  boss: number;
  handle: number;
  family: CriticalFamily;
  travel: number;
  marks: Readonly<Record<string, number>> | null;
  last: number;
  impactDone: boolean;
}

export interface ReplayAvatar {
  id: number;
  info: PlayerInfo;
  model: CharacterModel;
  plate: HTMLDivElement;
  weapon: WeaponStats;
  derived: Derived;
  heavyTip: THREE.Vector3;
  heavyBase: THREE.Vector3;
  isBow: boolean;
  trail: FootTrail;
  x: number;
  z: number;
  yaw: number;
  height: number;
  animation: AnimationId;
  visible: boolean;
  lastAttackCount: number;
  swingStarted: boolean;
  trailOn: boolean;
  impactDone: boolean;
  burning: boolean;
  flash: number;
  flashMaterials: THREE.MeshLambertMaterial[] | null;
  flashBases: THREE.Color[];
  flashIntensities: number[];
  collector: () => { x: number; y: number; z: number };
  feet: { x: number; y: number; z: number };
  jumpWas: number;
  drinkWas: number;
  crit: Critical;
  critBoss: number;
  critOrigin: () => { x: number; y: number; z: number };
  critTarget: () => { x: number; y: number; z: number };
}

export interface CastParts {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  canvas: HTMLCanvasElement;
  plates: HTMLElement;
  fx: GameFx;
  feel: FeelParts;
  critFx: CriticalFx;
  creatures: CreatureField;
  psx: PsxRenderer;
  /** The boss a critical is on when its 'crit' event was missed. */
  bossId: () => number;
}

export class ReplayCast {
  readonly avatars = new Map<number, ReplayAvatar>();
  private readonly tip = new THREE.Vector3();
  private readonly tipBase = new THREE.Vector3();
  private readonly critOffset = new THREE.Vector3();
  private readonly critSpot = { x: 0, y: 0, z: 0 };
  private readonly impactFocus = { x: 0.5, y: 0.5 };
  private readonly projected = new THREE.Vector3();
  private readonly platePoint = new THREE.Vector3();
  private readonly heavyView: HeavyView = {
    heavyId: -1, attackTime: 0, heavy: HEAVY_NONE, charge: 0,
    derived: deriveStats({ strength: 10, dexterity: 10, arcane: 10, speed: 10, stamina: 10, health: 10 }),
    x: 0, z: 0, yaw: 0, tip: null, base: null, mine: false,
  };
  private disposed = false;
  /** True while seeking: effects are rebuilt silently, with no screen effects. */
  silent = false;

  constructor(private readonly parts: CastParts) {}

  /** Loads a player's real model with their weapon and stats. Resolves once it is in the scene. */
  async add(info: PlayerInfo): Promise<void> {
    const model = await createCharacter(info.classId, info.appearance, info.stats);
    if (this.disposed) {
      model.dispose();
      return;
    }
    const plate = document.createElement('div');
    plate.className = 'nameplate';
    const text = document.createElement('span');
    const name = document.createElement('strong');
    name.textContent = info.username;
    const detail = document.createElement('small');
    detail.textContent = `Level ${info.level} ${findClass(info.classId)?.name ?? ''}`;
    text.append(name, detail);
    plate.append(text);
    plate.style.display = 'none';
    this.parts.plates.append(plate);

    const weapon = weaponFor(info.classId, info.appearance.variant);
    const setup = ARMORY[info.classId][info.appearance.variant] ?? ARMORY[info.classId][0];
    const feet = { x: 0, y: 0, z: 0 };
    const critFeet = { x: 0, y: 0, z: 0 };
    const critBossFeet = { x: 0, y: 0, z: 0 };
    const avatar: ReplayAvatar = {
      id: info.id, info, model, plate, weapon,
      derived: deriveStats(info.stats, weapon),
      heavyTip: new THREE.Vector3(),
      heavyBase: new THREE.Vector3(),
      isBow: !!setup.bow,
      trail: new FootTrail(this.parts.feel, false),
      x: 0, z: 0, yaw: 0, height: 0, animation: 'idle', visible: false,
      lastAttackCount: -1, swingStarted: false, trailOn: false, impactDone: false, burning: false,
      flash: 0, flashMaterials: null, flashBases: [], flashIntensities: [],
      feet,
      collector: () => feet,
      jumpWas: 0,
      drinkWas: 0,
      crit: { on: false, originX: 0, originZ: 0, yaw: 0, boss: 0, handle: -1, family: 'heavy', travel: 0, marks: null, last: -1, impactDone: false },
      critBoss: 0,
      critOrigin: () => critFeet,
      critTarget: () => {
        this.parts.creatures.copyFeet(avatar.crit.boss, critBossFeet);
        return critBossFeet;
      },
    };
    model.root.visible = false;
    this.parts.scene.add(model.root);
    this.avatars.set(info.id, avatar);
  }

  /** Not in this frame of the recording (walked off, or not there yet). */
  hide(avatar: ReplayAvatar): void {
    if (!avatar.visible) return;
    avatar.visible = false;
    avatar.model.root.visible = false;
    avatar.plate.style.display = 'none';
    this.endCritical(avatar, true);
    this.parts.fx.heavy.end(avatar.id);
    this.parts.fx.healEnd(avatar.id);
    if (avatar.trailOn) this.parts.fx.endTrail(avatar.id);
    avatar.trailOn = false;
    avatar.lastAttackCount = -1;
  }

  /** GameClient.updateAvatar, for one recorded frame. */
  update(avatar: ReplayAvatar, frame: RemoteFrame, animation: AnimationId, animSeconds: number, fxSeconds: number): void {
    const { model } = avatar;
    if (!avatar.visible) {
      avatar.visible = true;
      if (!avatar.burning) model.root.visible = true;
    }
    let { x, z, yaw } = frame;
    const { deadTime, criticalTime } = frame;
    const crit = avatar.crit;
    if (criticalTime > 0 && !crit.on && deadTime <= 0) this.startCritical(avatar, x, z, yaw, criticalTime);
    else if (criticalTime <= 0 && crit.on) this.endCritical(avatar, false);
    let lift = 0;
    if (crit.on) {
      yaw = crit.yaw;
      if (model.criticalPhase() >= 0) {
        model.root.rotation.y = yaw;
        model.criticalRootOffset(this.critOffset);
        x = crit.originX + this.critOffset.x;
        z = crit.originZ + this.critOffset.z;
        lift = this.critOffset.y;
      } else {
        x = crit.originX + Math.sin(yaw) * crit.travel;
        z = crit.originZ + Math.cos(yaw) * crit.travel;
        animation = 'idle';
      }
    }
    avatar.x = x;
    avatar.z = z;
    avatar.yaw = yaw;
    avatar.animation = animation;
    avatar.feet.x = x;
    avatar.feet.z = z;
    const height = jumpHeight(frame.jumpTime);
    avatar.height = height;
    avatar.feet.y = height;
    const jumpedAgain = avatar.jumpWas > 0 && frame.jumpTime > avatar.jumpWas + JUMP_SECONDS / 2;
    model.root.position.set(x, height + lift, z);
    model.root.rotation.y = yaw;
    const restart = avatar.lastAttackCount >= 0 && frame.attackCount !== avatar.lastAttackCount && (animation === 'attack' || animation === 'heavy');
    avatar.lastAttackCount = frame.attackCount;
    model.play(animation, restart || (jumpedAgain && animation === 'jump'));
    model.setDrinkWalking(frame.moving > 0);
    if (restart && animation === 'attack') this.startAttack(avatar);
    if (animation === 'heavy') {
      const { derived } = avatar;
      const holding = frame.heavy === HEAVY_CHARGING && frame.attackTime <= derived.heavyHoldAt + 1e-6;
      model.setHeavyHold(holding, derived.heavy ? chargeShare(derived.heavy, frame.charge) : 0);
    }
    model.update(animSeconds);
    if (crit.on) this.driveCritical(avatar);
    this.driveAttack(avatar, animation);
    this.driveDeath(avatar, deadTime, x, z);
    this.driveFlash(avatar, animSeconds);
    this.driveHeavy(avatar, x, z, yaw, frame.attackTime, frame.heavy, frame.charge, fxSeconds);
    const moveKind = moveKindFor(animation);
    avatar.trail.update(fxSeconds, avatar.feet, moveKind);
    if (model.takeFootfalls() > 0 && height === 0) avatar.trail.step(avatar.feet, moveKind, surfaceAt(x, z));
    this.driveJump(avatar, frame.jumpTime, jumpedAgain, deadTime);
    this.driveHeal(avatar, frame.drinkTime);
  }

  /** Nameplates are page text over the picture, as in the game. Once a drawn frame, after the camera moved. */
  placePlates(): void {
    const { camera, canvas } = this.parts;
    for (const avatar of this.avatars.values()) {
      if (!avatar.visible || avatar.burning) {
        avatar.plate.style.display = 'none';
        continue;
      }
      const plateHeight = NAMEPLATE_HEIGHT + avatar.height - (avatar.animation === 'rest' ? SITTING_PLATE_DROP : 0);
      this.platePoint.set(avatar.x, plateHeight, avatar.z);
      this.projected.copy(this.platePoint).project(camera);
      const distance = camera.position.distanceTo(this.platePoint);
      const shown = this.projected.z < 1 && distance < NAMEPLATE_MAX_DISTANCE;
      avatar.plate.style.display = shown ? 'flex' : 'none';
      if (!shown) continue;
      const left = (this.projected.x * 0.5 + 0.5) * canvas.clientWidth;
      const top = (-this.projected.y * 0.5 + 0.5) * canvas.clientHeight;
      avatar.plate.style.transform = `translate(-50%, -100%) translate(${left | 0}px, ${top | 0}px)`;
      avatar.plate.style.opacity = String(Math.min(1, (NAMEPLATE_MAX_DISTANCE - distance) / 12));
    }
  }

  private startCritical(avatar: ReplayAvatar, x: number, z: number, yaw: number, criticalTime: number): void {
    const { crit, model } = avatar;
    crit.on = true;
    crit.originX = x;
    crit.originZ = z;
    crit.yaw = yaw;
    crit.boss = avatar.critBoss || this.parts.bossId();
    avatar.critBoss = 0;
    crit.family = criticalFamily(avatar.info.classId, avatar.info.appearance.variant);
    crit.handle = -1;
    crit.impactDone = false;
    const origin = avatar.critOrigin();
    origin.x = x;
    origin.z = z;
    if (avatar.trailOn) {
      this.parts.fx.endTrail(avatar.id);
      avatar.trailOn = false;
    }
    crit.travel = model.criticalTravel;
    model.root.rotation.y = yaw;
    model.playCritical();
    const behind = CRITICAL_SECONDS - criticalTime;
    if (behind > 0.02) model.update(Math.min(behind, CRIT_MAX_CATCH_UP));
    crit.marks = model.criticalMarks();
    crit.last = model.criticalPhase();
    if (crit.boss > 0) {
      crit.handle = this.parts.critFx.start({
        classId: avatar.info.classId,
        variant: avatar.info.appearance.variant,
        attacker: { position: avatar.critOrigin, yaw, model },
        target: { position: avatar.critTarget, radius: this.parts.creatures.radiusOf(crit.boss), height: this.parts.creatures.bossSize(crit.boss) },
        mine: false,
      });
    }
  }

  endCritical(avatar: ReplayAvatar, cancelEffects: boolean): void {
    const crit = avatar.crit;
    if (!crit.on) return;
    crit.on = false;
    if (avatar.model.criticalPhase() >= 0) avatar.model.cancelCritical();
    if (cancelEffects && crit.handle >= 0) this.parts.critFx.cancel(crit.handle);
    crit.handle = -1;
  }

  /** A stance came back before a critical's blow: nothing is left to hit. */
  cancelCriticalsOn(boss: number): void {
    for (const avatar of this.avatars.values()) {
      const { crit } = avatar;
      if (crit.on && crit.boss === boss && !crit.impactDone && crit.handle >= 0) {
        this.parts.critFx.cancel(crit.handle);
        crit.handle = -1;
      }
    }
  }

  private driveCritical(avatar: ReplayAvatar): void {
    const { crit, model } = avatar;
    const phase = model.criticalPhase();
    if (phase < 0) return;
    const marks = crit.marks;
    for (const cue of CRIT_CUES[crit.family]) {
      const at = (cue.mark && marks ? marks[cue.mark] : undefined) ?? cue.at;
      if (crit.last < at && phase >= at) sound.playGame(cue.name, { x: avatar.x, z: avatar.z, volume: cue.volume, pitch: cue.pitch });
    }
    if (!crit.impactDone && phase >= CRITICAL_IMPACT_AT) {
      crit.impactDone = true;
      sound.impactSound(CRIT_IMPACT_SOUND[crit.family], { x: avatar.x, z: avatar.z });
      // Someone else's critical in the game: a short light impact frame when the camera is close.
      const { psx, camera, creatures } = this.parts;
      if (!this.silent && !psx.impact.active && crit.boss > 0 && creatures.copyBossHead(crit.boss, this.critSpot)) {
        const dx = camera.position.x - this.critSpot.x;
        const dz = camera.position.z - this.critSpot.z;
        if (dx * dx + dz * dz < CRIT_NEAR_METERS * CRIT_NEAR_METERS) {
          if (!ImpactSequencer.screenFocus(this.critSpot, camera, this.impactFocus)) {
            this.impactFocus.x = 0.5;
            this.impactFocus.y = 0.5;
          }
          psx.impact.play('light', { focus: this.impactFocus });
        }
      }
    }
    crit.last = phase;
  }

  private startAttack(avatar: ReplayAvatar): void {
    if (avatar.trailOn) this.parts.fx.endTrail(avatar.id);
    avatar.trailOn = false;
    avatar.swingStarted = false;
    avatar.impactDone = false;
    const { weapon, x, z } = avatar;
    const hitSeconds = avatar.model.attackSeconds * weapon.hitAt;
    if (weapon.style === 'heavy') {
      sound.playGame('wind-heavy', { x, z, delay: Math.max(0, hitSeconds - WIND_LEAD_SECONDS), volume: 0.8 });
    } else if (avatar.isBow) {
      sound.playGame('bow-draw', { x, z });
    }
  }

  private driveAttack(avatar: ReplayAvatar, animation: AnimationId): void {
    const { model, weapon, id, x, z } = avatar;
    const { fx } = this.parts;
    const phase = animation === 'attack' ? model.attackPhase() : -1;
    if (phase < 0) {
      if (avatar.trailOn) {
        fx.endTrail(id);
        avatar.trailOn = false;
      }
      return;
    }
    const style = weapon.style;
    const seconds = model.attackSeconds;
    const start = weapon.hitAt - TRAIL_LEAD[style] / seconds;
    const end = weapon.hitAt + TRAIL_FOLLOW / seconds;
    const spellPower = weapon.meteor ? SPELL_POWER_METEOR : weapon.crescent ? SPELL_POWER_CRESCENT : SPELL_POWER_BOLT;
    if (style === 'magic' && phase < weapon.hitAt) {
      model.weaponTip(this.tip);
      fx.castMagic(this.tip, style, spellPower);
    }
    if (!avatar.swingStarted && phase >= start) {
      avatar.swingStarted = true;
      if (style !== 'arrow' && style !== 'magic') sound.swing(style, { x, z });
      if (!avatar.isBow) {
        fx.beginTrail(id, style);
        avatar.trailOn = true;
      }
    }
    if (avatar.trailOn) {
      model.weaponTip(this.tip, this.tipBase);
      fx.pushTrail(id, this.tip, this.tipBase);
      if (phase >= end) {
        fx.endTrail(id);
        avatar.trailOn = false;
      }
    }
    if (!avatar.impactDone && phase >= weapon.hitAt) {
      avatar.impactDone = true;
      if (style === 'arrow') sound.swing(style, { x, z });
      if (style === 'magic') {
        sound.spellCast(weapon.meteor ? 'meteor' : weapon.crescent ? 'crescent' : 'bolt', { x, z });
        model.weaponTip(this.tip);
        fx.arcane.release(this.tip, spellPower);
      }
      if (style === 'heavy') {
        const power = WIND_POWER[weapon.label] ?? 1;
        this.tip.set(x + Math.sin(avatar.yaw) * 1.4, 0, z + Math.cos(avatar.yaw) * 1.4);
        fx.wind(this.tip, avatar.yaw, power);
      }
    }
  }

  private driveHeavy(avatar: ReplayAvatar, x: number, z: number, yaw: number, attackTime: number, heavy: number, charge: number, fxSeconds: number): void {
    const view = this.heavyView;
    view.heavyId = avatar.derived.heavy?.id ?? -1;
    view.attackTime = attackTime;
    view.heavy = heavy;
    view.charge = charge;
    view.derived = avatar.derived;
    view.x = x;
    view.z = z;
    view.yaw = yaw;
    avatar.model.weaponTip(avatar.heavyTip, avatar.heavyBase);
    view.tip = avatar.heavyTip;
    view.base = avatar.heavyBase;
    view.mine = false;
    this.parts.fx.heavy.drive(avatar.id, view, fxSeconds);
  }

  private driveDeath(avatar: ReplayAvatar, deadTime: number, x: number, z: number): void {
    const { model } = avatar;
    if (deadTime > 0 && !avatar.burning && deadTime < BODY_BURN_AT) {
      avatar.burning = true;
      this.parts.fx.deathMist({ x, y: 0, z });
      this.parts.fx.dissolve(model.root, BODY_BURN_SECONDS);
    } else if (deadTime <= 0 && avatar.burning) {
      avatar.burning = false;
      this.parts.fx.undissolve(model.root);
      model.root.visible = true;
    }
  }

  flashAvatar(avatar: ReplayAvatar): void {
    const { model } = avatar;
    if (!avatar.flashMaterials) {
      const found = new Set<THREE.MeshLambertMaterial>();
      model.root.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (!mesh.isMesh || !mesh.visible) return;
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if ((material as THREE.MeshLambertMaterial).emissive) found.add(material as THREE.MeshLambertMaterial);
        }
      });
      avatar.flashMaterials = [...found];
      avatar.flashBases = avatar.flashMaterials.map((material) => material.emissive.clone());
      avatar.flashIntensities = avatar.flashMaterials.map((material) => material.emissiveIntensity);
    }
    avatar.flash = 1;
  }

  private driveFlash(avatar: ReplayAvatar, seconds: number): void {
    if (avatar.flash <= 0 || !avatar.flashMaterials) return;
    avatar.flash *= Math.exp(-seconds * FLASH_DECAY);
    if (avatar.flash < 0.01) avatar.flash = 0;
    const amount = avatar.flash;
    avatar.flashMaterials.forEach((material, index) => {
      if (amount === 0) {
        material.emissive.copy(avatar.flashBases[index]);
        material.emissiveIntensity = avatar.flashIntensities[index];
      } else {
        material.emissive.setRGB(1, 0.16, 0.1);
        material.emissiveIntensity = amount * 0.9;
      }
    });
  }

  private driveJump(avatar: ReplayAvatar, jumpTime: number, jumpedAgain: boolean, deadTime: number): void {
    const { feet } = avatar;
    const landed = avatar.jumpWas > 0 && (jumpTime <= 0 || jumpedAgain);
    if (landed && deadTime <= 0) {
      this.parts.fx.footDust(feet, 'land');
      sound.footstep(surfaceAt(feet.x, feet.z), { x: feet.x, z: feet.z, running: true });
      sound.playGame('dodge-roll', { x: feet.x, z: feet.z, volume: 0.4 });
    }
    if (jumpTime > 0 && (avatar.jumpWas <= 0 || jumpedAgain)) sound.footstep(surfaceAt(feet.x, feet.z), { x: feet.x, z: feet.z });
    avatar.jumpWas = jumpTime;
  }

  private driveHeal(avatar: ReplayAvatar, drinkTime: number): void {
    const was = avatar.drinkWas;
    if (drinkTime > 0 && was <= 0) this.parts.fx.healStart(avatar.id, avatar.feet);
    if (was > DRINK_HEAL_TIME && drinkTime <= DRINK_HEAL_TIME && drinkTime > 0) this.parts.fx.healPulse(avatar.id, avatar.feet);
    if (drinkTime <= 0 && was > 0) this.parts.fx.healEnd(avatar.id);
    avatar.drinkWas = drinkTime;
  }

  /** For a seek: every player's effects and one-off state end, and their model goes back to standing. */
  reset(): void {
    const { fx } = this.parts;
    for (const avatar of this.avatars.values()) {
      this.endCritical(avatar, true);
      fx.heavy.end(avatar.id);
      fx.healEnd(avatar.id);
      if (avatar.trailOn) fx.endTrail(avatar.id);
      fx.undissolve(avatar.model.root);
      if (avatar.model.criticalPhase() >= 0) avatar.model.cancelCritical();
      avatar.model.play('idle', true);
      avatar.model.update(0.5);
      avatar.trailOn = false;
      avatar.burning = false;
      avatar.lastAttackCount = -1;
      avatar.swingStarted = false;
      avatar.impactDone = true;
      avatar.jumpWas = 0;
      avatar.drinkWas = 0;
      avatar.critBoss = 0;
      avatar.flash = 0;
      avatar.flashMaterials?.forEach((material, index) => {
        material.emissive.copy(avatar.flashBases[index]);
        material.emissiveIntensity = avatar.flashIntensities[index];
      });
      avatar.visible = false;
      avatar.model.root.visible = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const avatar of this.avatars.values()) {
      this.endCritical(avatar, true);
      avatar.plate.remove();
      this.parts.fx.undissolve(avatar.model.root);
      this.parts.scene.remove(avatar.model.root);
      avatar.model.dispose();
    }
    this.avatars.clear();
  }
}
