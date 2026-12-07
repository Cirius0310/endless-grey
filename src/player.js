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
};

export const PLAYER_RADIUS = 0.35; // collision circle radius (m)

// How high a step the feet can take without a jump (m). Stair risers are
// ~0.17 m, so a climb is always "reachable"; a 0.9 m railing never is.
export const SUPPORT_STEP_UP = 0.55;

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

    // Eye position. groundY is the foot height the support registry last
    // reported (0 on the street); the eye rides eyeHeight above it, eased so
    // treads and slabs glide instead of stepping (step 6).
    this.groundY = 0;
    this.position = new THREE.Vector3(0, this.cfg.eyeHeight, 0);
    this.velocity = new THREE.Vector3();
    this.yaw = 0;
    this.pitch = 0;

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

    // Step 6: ride the supports. The query happens at the new XZ with the
    // current foot height as the reach reference, so a 0.17 m riser is always
    // in reach (climb) and walking off a slab edge simply lowers the answer
    // (descend / fall through the stairwell). Small deltas ease fast — the
    // climb reads as one smooth ramp, not a staircase of hops; large ones
    // (a drop through the stairwell hole) ease slower, which reads as falling.
    if (supports && supports.query) {
      const g = supports.query(this.position.x, this.position.z, this.groundY, SUPPORT_STEP_UP);
      const d = g - this.groundY;
      if (Math.abs(d) > 1e-4) {
        const rate = Math.abs(d) <= 0.35 ? 26 : 10;
        this.groundY += d * (1 - Math.exp(-rate * dt));
      }
    }
    this.position.y = this.groundY + this.cfg.eyeHeight;

    this._updateHeadBob(dt);
    this._updateSteps();
    this._updateFov(dt, moving);
    this._applyCamera();
  }

  /**
   * Vertical extent handed to solids.resolve: feet to just above the head.
   * A railing at foot level stops the player; the same railing three storeys
   * up is outside the span and stops nothing.
   */
  ySpan() {
    this._span.yMin = this.groundY + 0.02;
    this._span.yMax = this.groundY + 1.8;
    return this._span;
  }

  /** Set the foot height immediately (spawn snaps, teleports onto a floor). */
  setGround(y) {
    this.groundY = y;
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
    const s = this.speed;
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
      this.dom.requestPointerLock?.();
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