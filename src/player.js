import * as THREE from 'three';

export const PLAYER_DEFAULTS = {
  eyeHeight: 1.7,     // m — average human eye level
  walkSpeed: 2.5,     // m/s — comfortable exploring pace (real stroll is ~1.4)
  runSpeed: 5.5,      // m/s — hold Shift
  accel: 14,          // velocity smoothing rate (1/s); higher = snappier
  decelFactor: 2.0,   // braking is this much firmer than acceleration
  mouseSens: 0.0011,  // rad per pixel of mouse movement; tune live with [ and ]
  fov: 75,
  fovRunKick: 4, // degrees added while sprinting, eased in/out
  gravity: 18,        // m/s² — firmer than 9.81 so a drop reads as a drop
  jumpSpeed: 4.6,     // m/s — 0.59 m of rise, just over SUPPORT_STEP_UP
  terminalFall: 28,   // m/s — see the anti-tunnelling note below
};

export const PLAYER_RADIUS = 0.35; // collision circle radius (m)

// How high a step the feet can take without a jump (m). Stair risers are
// ~0.17 m, so a climb is always "reachable"; a 0.9 m railing never is.
export const SUPPORT_STEP_UP = 0.55;

// How far the feet may drop and still count as walking (m). Stair risers are
// 0.17 m, so descending a flight is a sequence of steps; anything past this is
// an edge, and an edge is a fall. Chosen against the riser, not by feel: set it
// below 0.17 and every step of a descent reads as walking off an edge, and the
// player stutter-falls down their own staircase.
const STEP_DOWN = 0.35;

// Slacks the foot-height arithmetic by a hair so a surface the feet are resting
// exactly on is never read as "just left". Without it the query — which
// compares with <= — can answer the tread *below* the one being stood on, and
// the feet oscillate between two heights for as long as the key is held.
const CONTACT_EPS = 0.02;

// Grace after leaving a surface, during which a jump still counts (s). Walking
// off an edge and pressing Space 50 ms later should not be a wasted input.
const COYOTE = 0.12;

/**
 * Why terminalFall is 28 and not "as fast as it gets".
 *
 * main.js clamps dt to 50 ms, so the worst single frame moves the feet
 * terminalFall * 0.05 = 1.4 m. Floor plates are 3.4 m apart, so no fall can
 * step over a floor it should have landed on. Treads are only 0.17 m apart and
 * a hard fall can land a tread or two low, which at that speed is invisible.
 */

const MOVE_KEYS = {
  forward: ['KeyW', 'ArrowUp'],
  back: ['KeyS', 'ArrowDown'],
  left: ['KeyA', 'ArrowLeft'],
  right: ['KeyD', 'ArrowRight'],
};

// Keys we swallow so the page never scrolls under the player.
const SWALLOW = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space']);

export class Player {
  constructor(camera, domElement, opts = {}) {
    this.camera = camera;
    this.dom = domElement;
    this.cfg = { ...PLAYER_DEFAULTS, ...opts };

    // Foot height. While grounded this is the surface underfoot (0 on the
    // street); in the air it is simply where the feet are, and gravity moves it.
    // The eye rides eyeHeight above it, so jumping and falling need no separate
    // camera path. `grounded` says which of the two it is.
    this.groundY = 0;
    this.grounded = true;
    this.vy = 0;
    this.position = new THREE.Vector3(0, this.cfg.eyeHeight, 0);
    this.velocity = new THREE.Vector3();
    this.yaw = 0;
    this.pitch = 0;

    // Time left over which a jump still counts after the surface ended.
    this._coyote = COYOTE;
    this._jumpHeld = false;

    // Reused every frame by solids.resolve — no per-frame allocation.
    this._span = { yMin: 0, yMax: 0 };

    this.keys = new Set();
    this.locked = false;

    // Head bob state (amplitude is smoothed so it fades in/out gently).
    this.headBob = true;
    this.bobPhase = 0;
    this.bobAmp = 0;
    this.sensMult = 1;

    // Footstep events: one per stride (bob trough), fed to the audio module.
    this.onStep = null;
    // Landing event: (impact m/s). Fires only on a real touchdown, so walking
    // across flat ground never makes a sound here.
    this.onLand = null;
    this.stepCount = 0;
    this._stepIdx = this._stepIndex();

    // Sprint FOV kick state.
    this.fov = this.cfg.fov;

    this._wish = new THREE.Vector3();
    this._right = new THREE.Vector3();

    this._bindEvents();
    this._applyCamera();
  }

  get speed() {
    return Math.hypot(this.velocity.x, this.velocity.z);
  }

  get running() {
    return this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
  }

  /** Downhill speed: the debug readout's "falling" figure and the landing thud. */
  get fallSpeed() {
    return -this.vy;
  }

  update(dt, supports) {
    const f = this._axis('forward', 'back');
    const r = this._axis('right', 'left');

    // Wish direction in world space, yaw only (looking up never slows you down).
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    this._wish.set(-sin * f + cos * r, 0, -cos * f - sin * r);
    const moving = this._wish.lengthSq() > 0;
    if (moving) this._wish.normalize();

    const speed = this.running ? this.cfg.runSpeed : this.cfg.walkSpeed;
    const tx = this._wish.x * (moving ? speed : 0);
    const tz = this._wish.z * (moving ? speed : 0);

    // Frame-rate independent exponential approach to target velocity.
    const accel = moving ? this.cfg.accel : this.cfg.accel * this.cfg.decelFactor;
    const t = 1 - Math.exp(-accel * dt);
    this.velocity.x += (tx - this.velocity.x) * t;
    this.velocity.z += (tz - this.velocity.z) * t;
    if (Math.abs(this.velocity.x) < 1e-4) this.velocity.x = 0;
    if (Math.abs(this.velocity.z) < 1e-4) this.velocity.z = 0;

    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;

    // Jump on the press, not on the hold: a Space left down through a landing
    // must not turn into an automatic bounce.
    const jumpKey = this.keys.has('Space');
    if (jumpKey && !this._jumpHeld) this.jump();
    this._jumpHeld = jumpKey;

    if (supports && supports.query) this._vertical(dt, supports);
    this.position.y = this.groundY + this.cfg.eyeHeight;

    this._updateHeadBob(dt);
    this._updateSteps();
    this._updateFov(dt, moving);
    this._applyCamera();
  }

  /**
   * Vertical motion. Step 6 eased the feet toward whatever the support registry
   * answered, in both directions, which is what made a descent sticky: walk off
   * a slab and you were quietly lowered to the street instead of falling.
   *
   * The split is now grounded / airborne. Grounded, the feet follow the
   * surface — up a riser as a smooth ramp, down a riser as a step, and off an
   * edge into the air the moment the surface stops being within STEP_DOWN.
   * Airborne, gravity owns the feet until a surface catches them.
   */
  _vertical(dt, supports) {
    if (!this.grounded) return this._fall(dt, supports);

    // One query answers both grounded questions. With the reach window applied,
    // a result above the feet means "a riser is in reach — climb it"; a result
    // at or below means nothing above the feet was found at all, and so the
    // same number is also the highest surface underfoot. (The reach window's
    // candidate set is a superset of the underfoot one, so the max over it can
    // never be smaller; and it is itself a member of that subset, so it can
    // never be larger. Equal.)
    const reach = supports.query(
      this.position.x,
      this.position.z,
      this.groundY + CONTACT_EPS,
      SUPPORT_STEP_UP
    );
    if (this.groundY - reach > STEP_DOWN) {
      // The surface ended under the feet. Nothing in this engine pushes the
      // player off anything, so the only honest answer is to fall.
      this.grounded = false;
      this.vy = 0;
      this._coyote = COYOTE;
      return;
    }
    // Eased, not snapped: a flight of treads then reads as one ramp rather than
    // a staircase of hops (step 6). The rate is fast enough that a 0.17 m riser
    // is absorbed within a few frames and the feet never visibly lag.
    this.groundY += (reach - this.groundY) * (1 - Math.exp(-26 * dt));
    this._coyote = COYOTE;
  }

  _fall(dt, supports) {
    this.vy = Math.max(this.vy - this.cfg.gravity * dt, -this.cfg.terminalFall);
    const next = this.groundY + this.vy * dt;
    if (this.vy < 0) {
      // Measured from where this frame *started*, not from `next`. That is what
      // makes the landing exact rather than approximate: a floor crossed during
      // the frame is still a candidate even though `next` is already below it,
      // so a fast fall lands on the first surface it met instead of stepping
      // over it (see the terminalFall note for how fast "fast" may get).
      const over = supports.query(this.position.x, this.position.z, this.groundY, 0);
      if (next <= over) {
        const impact = -this.vy;
        this.groundY = over;
        this.vy = 0;
        this.grounded = true;
        this._coyote = 0;
        this.onLand?.(impact);
        return;
      }
    }
    this.groundY = next;
    this._coyote = Math.max(0, this._coyote - dt);
  }

  /**
   * Leave the ground. Returns false when there was nothing to push off; the
   * caller drops the input rather than buffering it, because a walking sim has
   * no reason to fire a jump the instant you land.
   */
  jump() {
    if (!this.grounded && this._coyote <= 0) return false;
    this.grounded = false;
    this._coyote = 0;
    this.vy = this.cfg.jumpSpeed;
    return true;
  }

  /**
   * Vertical extent handed to solids.resolve: feet to just above the head.
   * A railing at foot level stops the player; the same railing three storeys
   * up is outside the span and stops nothing. The span rises with a jump, which
   * is correct — the body is up there — and it means a 0.9 m railing still
   * cannot be jumped over from either side of it. A 0.59 m jump puts the head
   * at 2.39 m and DOOR_MIN_HEIGHT guarantees every doorway opening is 2.6 m, so
   * no jump can reach a doorway header either.
   */
  ySpan() {
    this._span.yMin = this.groundY + 0.02;
    this._span.yMax = this.groundY + 1.8;
    return this._span;
  }

  /** Put the feet on a surface immediately (spawn snaps, teleports onto a floor). */
  setGround(y) {
    this.groundY = y;
    this.grounded = true;
    this.vy = 0;
    this._coyote = COYOTE;
    this.position.y = this.groundY + this.cfg.eyeHeight;
    this._applyCamera();
  }

  /** Stride index of the bob cycle; increments once per footfall. */
  _stepIndex() {
    return Math.floor((this.bobPhase - Math.PI / 4) / Math.PI);
  }

  _updateSteps() {
    const idx = this._stepIndex();
    if (idx === this._stepIdx) return;
    this._stepIdx = idx;
    if (this.speed > 0.5) {
      this.stepCount++;
      this.onStep?.(this.running);
    }
  }

  _updateFov(dt, moving) {
    const target = this.cfg.fov + (moving && this.running ? this.cfg.fovRunKick : 0);
    if (Math.abs(this.fov - target) < 0.01) return;
    this.fov += (target - this.fov) * (1 - Math.exp(-6 * dt));
    this.camera.fov = this.fov;
    this.camera.updateProjectionMatrix();
  }

  _axis(pos, neg) {
    const has = (group) => MOVE_KEYS[group].some((c) => this.keys.has(c));
    return (has(pos) ? 1 : 0) - (has(neg) ? 1 : 0);
  }

  _updateHeadBob(dt) {
    // Bob is a stride, and a stride needs feet on the ground. Airborne, the
    // phase freezes and the amplitude fades, so the camera stops pumping in
    // mid-fall instead of swinging as though the player were still walking.
    const s = this.grounded ? this.speed : 0;
    const target = this.headBob ? Math.min(s / this.cfg.walkSpeed, 2) : 0;
    this.bobAmp += (target - this.bobAmp) * (1 - Math.exp(-6 * dt));
    if (s > 0.01) this.bobPhase += s * dt * 2.1; // stride-tuned cadence
  }

  _applyCamera() {
    const bobOn = this.headBob && this.bobAmp > 0.001;
    const bobY = bobOn ? Math.sin(this.bobPhase * 2) * 0.02 * this.bobAmp : 0;
    const bobX = bobOn ? Math.sin(this.bobPhase) * 0.014 * this.bobAmp : 0;
    const roll = bobOn ? Math.sin(this.bobPhase) * 0.004 * this.bobAmp : 0;

    this._right.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    this.camera.position.set(
      this.position.x + this._right.x * bobX,
      this.position.y + bobY,
      this.position.z + this._right.z * bobX
    );
    this.camera.rotation.set(this.pitch, this.yaw, roll, 'YXZ');
  }

  setLook(yawRad, pitchRad) {
    this.yaw = yawRad;
    const lim = Math.PI / 2 - 0.01;
    this.pitch = Math.max(-lim, Math.min(lim, pitchRad));
    this._applyCamera();
  }

  /** Scale mouse sensitivity around the default; clamped to [0.1, 5]x. */
  setSensMult(mult) {
    this.sensMult = Math.min(5, Math.max(0.1, mult));
    this.cfg.mouseSens = PLAYER_DEFAULTS.mouseSens * this.sensMult;
    return this.sensMult;
  }

  teleport(x, z, groundY = 0) {
    this.position.x = x;
    this.position.z = z;
    this.groundY = groundY;
    this.position.y = this.groundY + this.cfg.eyeHeight;
    this.velocity.set(0, 0, 0);
    this.grounded = true;
    this.vy = 0;
    this._coyote = COYOTE;
    this._jumpHeld = false;
    this.bobPhase = 0;
    this.bobAmp = 0;
    this._stepIdx = this._stepIndex();
    this._applyCamera();
  }

  press(code, down = true) {
    if (down) this.keys.add(code);
    else this.keys.delete(code);
  }

  releaseAll() {
    this.keys.clear();
    // Cleared keys must not leave the jump latched, or the next press — which
    // is a fresh press — would be swallowed as a repeat.
    this._jumpHeld = false;
  }

  _bindEvents() {
    const typing = (e) =>
      e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
    window.addEventListener('keydown', (e) => {
      if (typing(e)) return; // console input owns the keyboard while focused
      if (SWALLOW.has(e.code)) e.preventDefault();
      if (!e.repeat) this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());

    this.dom.addEventListener('click', () => {
      if (!this.locked) this.requestLock();
    });

    // canLock lets the console veto locking while it owns the mouse.
    this.canLock = null;
    this.requestLock = () => {
      if (this.canLock && !this.canLock()) return;
      // Measured: headless Chrome with the Vulkan/SkiaRenderer WebGPU flags rejects
      // this with WrongDocumentError, which uncaught fails the suite's no-page-error
      // assertion. A real browser locks fine, but a stale document can throw sync too.
      try {
        const req = this.dom.requestPointerLock?.();
        req?.catch?.(() => {}); // a denied lock (Esc, no focused window) is normal
      } catch { /* the same denial, thrown instead of rejected */ }
    };
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.dom;
      if (this.locked) document.getElementById('hint')?.classList.add('fade');
      else this.keys.clear(); // no drift after Esc / pause
      this.onLockChange?.(this.locked);
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      const lim = Math.PI / 2 - 0.01;
      this.yaw -= e.movementX * this.cfg.mouseSens;
      this.pitch = Math.max(-lim, Math.min(lim, this.pitch - e.movementY * this.cfg.mouseSens));
      this._applyCamera();
    });
  }
}