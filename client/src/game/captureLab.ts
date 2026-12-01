import * as THREE from 'three';
import { BOSS_MOVES, BOSS_MOVE_NAMES, type BossMoveName } from '../../../shared/boss';
import { CLASSES, DEFAULT_APPEARANCE, type Appearance, type ClassId } from '../../../shared/classes';
import { chargeShare, weaponFor } from '../../../shared/combat';
import { CREATURES, CreatureState } from '../../../shared/creatures';
import type { CreatureSnapshot } from '../../../shared/protocol';
import { HEAVY_CHARGING, HEAVY_NONE, HEAVY_RELEASED, deriveStats, type AnimationId } from '../../../shared/sim';
import { createCharacter, type CharacterModel } from './characters';
import { CreatureField } from './creatures';
import { FogGateView } from './fogGate';
import { GameFx } from './fx/effects';
import { FACE_DIGIT, FACE_DIGIT_TINT, type ParticlePool } from './fx/particles';
import type { HeavyView } from './fx/heavy';
import { GraceField } from './graces';
import { PsxRenderer } from './psxRenderer';
import { createWorld, terrainHeight } from './world';

/*
 * Development page for the home page's screenshots, at /capture-lab.html on the Vite dev server: the real world,
 * characters, boss and effects, drawn by the game's own PS1 pipeline, posed by hand on a clock that only moves when
 * told to. Nothing is drawn but the scene: no HUD and no nameplates. window.cap is what the capture script calls.
 */

const canvas = document.getElementById('view') as HTMLCanvasElement;
const plates = document.getElementById('plates') as HTMLElement;
const params = new URLSearchParams(location.search);
const psx = new PsxRenderer(canvas);
psx.setRenderScale(Number(params.get('scale') ?? 1.5));
const world = createWorld({ fixedPhase: Number(params.get('phase') ?? 0.56) });
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 1000);
const fx = new GameFx(world.scene, camera);
const graces = new GraceField(world.scene, world.graces);
for (const grace of world.graces) graces.setLit(grace.id, true, false);
const creatures = new CreatureField(world.scene, fx, camera, canvas, plates);
// The golden mist in the arena's gate, standing as it does while the boss lives. Off unless asked for.
const fogGate = new FogGateView(world.scene, camera);

// The player's lantern, as the game hangs it over you.
const lantern = new THREE.PointLight(0xffdcb0, 9, 18, 1.5);
world.scene.add(lantern);
// A key and a rim, like the character screen's stage, for lifting a hero off the dark. Off unless asked for.
const key = new THREE.DirectionalLight(0xfff0d8, 0);
world.scene.add(key, key.target);
const rim = new THREE.DirectionalLight(0xffd98a, 0);
world.scene.add(rim, rim.target);

function resize(): void {
  psx.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const FRAME = 1 / 60;

/* ---------- Heroes ---------- */

interface Hero {
  id: number;
  classId: ClassId;
  model: CharacterModel;
  x: number;
  z: number;
  yaw: number;
}
const heroes: Hero[] = [];
let nextId = 1;

function clearHeroes(): void {
  for (const hero of heroes) {
    world.scene.remove(hero.model.root);
    hero.model.dispose();
    fx.heavy.end(hero.id);
  }
  heroes.length = 0;
  // Lets every effect left from the last shot burn out.
  for (let i = 0; i < 40; i += 1) fx.update(0.25);
}

async function addHero(classId: ClassId, look: Partial<Appearance>, x: number, z: number, yaw: number): Promise<Hero> {
  const model = await createCharacter(classId, { ...DEFAULT_APPEARANCE, ...look });
  model.root.position.set(x, terrainHeight(x, z), z);
  model.root.rotation.y = yaw;
  world.scene.add(model.root);
  const hero = { id: nextId++, classId, model, x, z, yaw };
  heroes.push(hero);
  return hero;
}

const tip = new THREE.Vector3();
const base = new THREE.Vector3();

/** Plays an animation for seconds, on the fixed clock. */
function pose(hero: Hero, animation: AnimationId, seconds: number, attackIndex = 0, trailFrom = -1): void {
  if (animation === 'attack') hero.model.setNextAttack(attackIndex);
  hero.model.play(animation, true);
  const style = weaponFor(hero.classId, 0).style;
  let trail = false;
  for (let t = 0; t < seconds - 1e-6; t += FRAME) {
    hero.model.update(FRAME);
    // The swing's trail, as the game draws it from the blade.
    if (trailFrom >= 0 && t >= trailFrom) {
      if (!trail) fx.beginTrail(hero.id, style);
      trail = true;
      hero.model.weaponTip(tip, base);
      fx.pushTrail(hero.id, tip, base);
    }
    fx.update(FRAME);
  }
  hero.model.update(0);
}

interface HeavyPlan {
  /** Seconds held at the hold point, charging. */
  hold: number;
  /** Seconds after the hit moment. Ignored with charging. */
  after: number;
  /** Stops while still charging, once hold has run out, so the picture shows the charge and not the blow. */
  charging?: boolean;
  /** Stops partway through the swing after letting go: 0 is the moment it lets go, 1 the hit moment. */
  swing?: number;
  /** Stops on the way up to the hold point: 0 is the start of the heavy, 1 the hold point. */
  windup?: number;
}

/**
 * Runs a heavy as the game does for your own character: the sim's countdown, the model's hold, and the heavy
 * effects driven from both, on the fixed clock. A katana or bow also gets its flying shot, as the server sends it.
 */
function heavy(hero: Hero, plan: HeavyPlan): void {
  const weapon = weaponFor(hero.classId, 0);
  const stats = CLASSES.find((item) => item.id === hero.classId)!.baseStats;
  const derived = deriveStats(stats, weapon);
  const move = derived.heavy!;
  let attackTime = derived.heavySeconds;
  let state: number = HEAVY_CHARGING;
  let charge = 0;
  let holdLeft = plan.hold;
  let afterLeft = Number.POSITIVE_INFINITY;
  let shotSent = false;
  hero.model.play('heavy', true);
  const view: HeavyView = {
    heavyId: move.id, attackTime, heavy: state, charge, derived, x: hero.x, z: hero.z, yaw: hero.yaw, tip, base, mine: true,
  };
  for (let guard = 0; guard < 2000 && afterLeft > 0; guard += 1) {
    const dt = FRAME;
    const atHold = attackTime <= derived.heavyHoldAt + 1e-6;
    if (plan.charging && state === HEAVY_CHARGING && atHold && holdLeft <= 0) break;
    if (plan.windup !== undefined && attackTime <= derived.heavySeconds - plan.windup * (derived.heavySeconds - derived.heavyHoldAt)) break;
    if (plan.swing !== undefined && state === HEAVY_RELEASED) {
      const stop = derived.heavyHoldAt - plan.swing * (derived.heavyHoldAt - derived.heavyHitAt);
      if (attackTime <= stop) break;
    }
    if (state === HEAVY_CHARGING && atHold && holdLeft > 0) {
      holdLeft -= dt;
      charge = Math.min(derived.heavyChargeSeconds, charge + dt);
    } else {
      if (state === HEAVY_CHARGING && atHold) state = HEAVY_RELEASED;
      const before = attackTime;
      attackTime = Math.max(0.0001, attackTime - dt);
      if (before > derived.heavyHitAt && attackTime <= derived.heavyHitAt) {
        afterLeft = plan.after;
        if (!shotSent && (move.kind === 'wave' || move.kind === 'pierce')) {
          shotSent = true;
          const share = chargeShare(move, charge);
          const full = share >= 0.999;
          fx.heavy.shot({
            k: 'shot', id: 7000 + hero.id, by: hero.id, x: hero.x, z: hero.z, yaw: hero.yaw, speed: move.speed,
            range: full ? move.chargedRange : move.range, style: 0, form: move.kind, width: full ? move.chargedWidth : move.width,
            hv: move.id, f: full ? 1 : 0,
          } as never);
        }
      }
      if (afterLeft !== Number.POSITIVE_INFINITY) afterLeft -= dt;
    }
    const holding = state === HEAVY_CHARGING && attackTime <= derived.heavyHoldAt + 1e-6;
    hero.model.setHeavyHold(holding, chargeShare(move, charge));
    hero.model.update(dt);
    hero.model.weaponTip(tip, base);
    view.attackTime = attackTime;
    view.heavy = state;
    view.charge = charge;
    fx.heavy.drive(hero.id, view, dt);
    fx.update(dt);
  }
  hero.model.update(0);
  void HEAVY_NONE;
}

/* ---------- The boss ---------- */

const BOSS_KIND = CREATURES.findIndex((kind) => kind.id === 'bull_boss');
const BOSS_ID = 9001;
const boss = { on: false, x: 0, z: -130, yaw: 0, state: CreatureState.Idle as number, health: 1400, phase: 1 };

function bossSnapshot(): void {
  if (!boss.on) return;
  const list: CreatureSnapshot[] = [[BOSS_ID, BOSS_KIND, boss.x, boss.z, boss.yaw, boss.state, boss.health]];
  creatures.applySnapshot(list);
}

/** Moves the boss's clock (and the effects') by seconds, with snapshots as the server sends them. */
async function bossStep(seconds: number, frame = 1 / 30): Promise<void> {
  for (let t = 0; t < seconds - 1e-6; t += frame) {
    bossSnapshot();
    creatures.setBossPhase(BOSS_ID, boss.phase);
    fx.boss.setPhase(BOSS_ID, boss.phase);
    creatures.update(frame, frame, frame);
    fx.update(frame);
    // Bodies follow snapshots on a real-time delay, so real time has to pass too.
    await sleep(frame * 1000);
  }
}

function bossMove(name: BossMoveName, tx: number, tz: number): void {
  const id = BOSS_MOVE_NAMES.indexOf(name);
  const move = BOSS_MOVES[name];
  creatures.bossTell(BOSS_ID, id, boss.x, boss.z, boss.yaw, tx, tz, move.windupSeconds);
  fx.boss.tell(BOSS_ID, name, boss.x, boss.z, boss.yaw, tx, tz, move.windupSeconds);
}

/* ---------- Clutter controls ---------- */

// The effects' loose 0s and 1s are random sprays; for a still they mostly hide the body behind them. keep is the
// share still let through (1 is the game as is), and none get through inside clear (a box round the hero's body).
const pool = (fx as unknown as { pool: ParticlePool }).pool;
const emitAll = pool.emit.bind(pool);
const digitRule = { keep: 1, clear: null as null | { x: number; z: number; r: number; top: number } };
let digitDice = 12345;
pool.emit = () => {
  const s = pool.spec;
  if (s.face === FACE_DIGIT || s.face === FACE_DIGIT_TINT) {
    digitDice = (digitDice * 1103515245 + 12345) & 0x7fffffff;
    if (digitDice / 0x7fffffff >= digitRule.keep) return;
    const c = digitRule.clear;
    if (c && Math.hypot(s.x - c.x, s.z - c.z) < c.r && s.y < c.top) return;
  }
  emitAll();
};

/** How many of each grace's rising digits are drawn (the game draws all 90). */
function graceDigits(count: number): void {
  (graces as unknown as { digitGeometry: THREE.BufferGeometry }).digitGeometry.setDrawRange(0, count);
}

/** Moves the tape to a moment: the tracking bands drift with it, so a still can pick one with the bands at the edges. */
function tape(seconds: number): void {
  (psx as unknown as { tapeTime: number }).tapeTime = seconds;
}

/* ---------- Drawing ---------- */

function setCamera(x: number, y: number, z: number, lx: number, ly: number, lz: number, fov = 40): void {
  camera.fov = fov;
  camera.position.set(x, y, z);
  camera.lookAt(lx, ly, lz);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
}

interface LightPlan {
  key?: { at: [number, number, number]; power: number; color?: number };
  rim?: { at: [number, number, number]; power: number; color?: number };
  lantern?: { at: [number, number, number]; power?: number };
}

function setLights(plan: LightPlan): void {
  const aim = (light: THREE.DirectionalLight, spec: LightPlan['key']) => {
    if (!spec) {
      light.intensity = 0;
      return;
    }
    light.intensity = spec.power;
    if (spec.color !== undefined) light.color.setHex(spec.color);
    const focus = heroes[0] ? new THREE.Vector3(heroes[0].x, 1, heroes[0].z) : new THREE.Vector3(boss.x, 2, boss.z);
    light.target.position.copy(focus);
    light.position.copy(focus).add(new THREE.Vector3(...spec.at));
    light.target.updateMatrixWorld();
  };
  aim(key, plan.key);
  aim(rim, plan.rim);
  if (plan.lantern) {
    lantern.position.set(...plan.lantern.at);
    lantern.intensity = plan.lantern.power ?? 9;
  } else {
    lantern.intensity = 0;
  }
}

/** Lets the world's mood (fog and light for the zone the focus stands in) settle, in real time. */
async function settle(x: number, z: number, ms = 1500): Promise<void> {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    world.update(x, z);
    graces.update(1 / 30, x, z);
    fogGate.update(1 / 30, x, z, 0);
    await sleep(33);
  }
}

/** Draws one still frame: no tape motion, nothing moves. */
function draw(x: number, z: number): void {
  world.update(x, z);
  graces.update(0, x, z);
  fogGate.update(0, x, z, 0);
  if (boss.on) {
    bossSnapshot();
    creatures.update(0, 0, 0);
  }
  // The tape's echo keeps a fading copy of earlier frames, the last shot's included. Run the tape on until it has
  // faded out, then put the tape back where it was so the tracking bands stay where the shot wants them.
  const tapeAt = (psx as unknown as { tapeTime: number }).tapeTime;
  for (let i = 0; i < 30; i += 1) psx.render(world.scene, camera, 0.1);
  tape(tapeAt);
  psx.render(world.scene, camera, 0);
  psx.render(world.scene, camera, 0);
}

declare global {
  interface Window {
    cap: unknown;
  }
}

window.cap = {
  ready: world.ready,
  world,
  psx,
  fx,
  creatures,
  graces,
  boss,
  heroes,
  clearHeroes,
  addHero,
  pose,
  heavy,
  bossStep,
  bossMove,
  setCamera,
  setLights,
  settle,
  draw,
  digitRule,
  tape,
  graceDigits,
  /** The boss's body, for its look (crown, aura) and pose. */
  bossBody: () => (creatures as unknown as { bodies: Map<number, unknown> }).bodies.get(BOSS_ID),
  /** Turns the boss on at x, z facing yaw. */
  bossOn: (x: number, z: number, yaw: number, phase = 1) => Object.assign(boss, { on: true, x, z, yaw, phase }),
  roar: () => creatures.bossRoar(BOSS_ID),
  /** Raises (or drops) the fog gate's golden mist, at once. */
  gateUp: (up: boolean) => fogGate.setUp(up, false),
  /** Runs the mist's own clock on by seconds, so its swirl can be picked. */
  gateStep: (seconds: number) => {
    for (let t = 0; t < seconds; t += 0.05) fogGate.update(0.05, camera.position.x, camera.position.z, 0);
  },
  terrainHeight,
  THREE,
};
