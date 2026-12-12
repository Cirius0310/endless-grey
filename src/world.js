import * as THREE from 'three';
import { TracedLambertNodeMaterial } from './tracedmask.js';
import {
  fwidth,
  float,
  materialColor,
  mix,
  oneMinus,
  positionView,
  positionWorld,
  smoothstep,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';

export const WORLD = {
  zenithColor: 0xa7a7a7,   // top of the sky gradient (slightly deeper overcast grey)
  horizonColor: 0xb6b6b6,  // horizon + fog colour; ground and sky meet seamlessly
  groundColor: 0x9c9c9c,
  gridColor: 0x6b6b6b,
  groundSize: 4000, // half-size 2000m — far beyond fog, so the horizon never shows an edge
  fogNear: 60,
  fogFar: 380,
  gridCell: 10, // metres between debug grid lines
  grainAmount: 0.06, // ±6% luminance mottling — the motion cue while walking
};

// Value noise, ported node-for-node from the GLSL the WebGL ground ran: same
// hash constants, same bilinear interpolation, so the mottling is the pattern
// that was tuned rather than a new one. Both helpers build a TSL graph and are
// called once per material, at construction.
const hash12 = (p) => {
  const a = vec3(p.x, p.y, p.x).mul(0.1031).fract();
  const b = a.add(a.dot(a.yzx.add(33.33)));
  return b.x.add(b.y).mul(b.z).fract();
};

const vnoise = (p) => {
  const i = p.floor();
  const f = p.sub(i);
  const w = f.mul(f).mul(float(3).sub(f.mul(2))); // 3f²-2f³, the smoothstep ramp
  return mix(
    mix(hash12(i), hash12(i.add(vec2(1, 0))), w.x),
    mix(hash12(i.add(vec2(0, 1))), hash12(i.add(vec2(1, 1))), w.x),
    w.y
  );
};

// The ground is a single quad. It uses TracedLambertNodeMaterial (src/tracedmask.js:
// a MeshLambertNodeMaterial whose lighting model scales the sun term by the
// traced mask's R and the hemisphere fill by its G) with the procedural grain +
// optional grid built as nodes on its colorNode, so it keeps its one draw call
// and its one material while reacting to light like every other surface.
//
// WHY NODES RATHER THAN onBeforeCompile: WebGPURenderer never calls that hook —
// the string does not occur anywhere in three.webgpu.js — so the GLSL injection
// the WebGL ground used is dead code that silently draws nothing. A node graph
// is the same maths on the path the node backend actually compiles.
//
// ONE DIFFERENCE WORTH KNOWING: the injection used to run after lighting, so a
// grid line was drawn in its own colour regardless of the light. A colorNode is
// the diffuse albedo, so the grid is now *lit* — a painted line rather than an
// overlay. That is the price of one material; the alternative is a second draw
// call or subclassing the material's output.
export function createWorld(scene) {
  // Vertical sky gradient as an equirect texture: v=0.5 lands exactly on the
  // horizon, so it meets the fog colour seamlessly at any yaw.
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 256;
  const g2d = c.getContext('2d');
  const grad = g2d.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, `#${WORLD.zenithColor.toString(16).padStart(6, '0')}`);
  grad.addColorStop(0.5, `#${WORLD.horizonColor.toString(16).padStart(6, '0')}`);
  grad.addColorStop(1, `#${WORLD.horizonColor.toString(16).padStart(6, '0')}`);
  g2d.fillStyle = grad;
  g2d.fillRect(0, 0, 1, 256);
  const sky = new THREE.CanvasTexture(c);
  sky.colorSpace = THREE.SRGBColorSpace;
  sky.mapping = THREE.EquirectangularReflectionMapping;

  scene.background = sky;
  scene.fog = new THREE.Fog(WORLD.horizonColor, WORLD.fogNear, WORLD.fogFar);

  // Two uniforms, because both are tuned live: G flips the grid and `grain x`
  // scales the mottling (setGrid/setGrain write .value below). setName is a label,
  // not an identity — r187 gives every UniformNode its own slot and sharing comes
  // from groupNode, never from two uniforms holding one value — so the names are
  // what tells uGridOn from uNoise when the graph is inspected or dumped.
  const uGridOn = uniform(0).setName('uGridOn');
  const uNoise = uniform(WORLD.grainAmount).setName('uNoise');

  // World-locked, not uv-locked: the quad rides along with the player
  // (follow()), so a uv-locked pattern would slide under the feet instead of
  // staying pinned to the ground. positionView.z.negate() is the same
  // -mvPosition.z the linear fog chunk fades on, so both fades are measured in
  // view depth rather than in distance from the eye.
  const worldXZ = positionWorld.xz;
  const viewDepth = positionView.z.negate();

  // Mottling: two octaves, ~1.8 m and ~11 m cells (0.55 and 0.09 cycles/m) —
  // the near one is the speed reference while walking, the far one breaks it up.
  // Faded out over 30..140 m, well inside the 60..380 m fog, so the far cells
  // never alias into moire before the fog would have hidden them anyway.
  const mottle = vnoise(worldXZ.mul(0.55))
    .mul(0.6)
    .add(vnoise(worldXZ.mul(0.09)).mul(0.4));
  const grainFade = oneMinus(smoothstep(30, 140, viewDepth));
  const grain = vec3(materialColor).mul(
    float(1).add(mottle.sub(0.5).mul(uNoise).mul(grainFade))
  );

  // Debug grid: WORLD.gridCell metres, one pixel wide at any distance because
  // the line width is divided by fwidth(cell), and faded over 60..240 m for the
  // same moire reason. uGridOn scales the blend, so switching it is a uniform
  // write and not a rebuild of the graph (a new colorNode is a new program).
  const cell = worldXZ.div(WORLD.gridCell);
  const edge = cell.sub(0.5).fract().sub(0.5).abs().div(fwidth(cell));
  const line = float(1).sub(edge.x.min(edge.y).min(1));
  const grid = new THREE.Color(WORLD.gridColor); // linear working space, like every other colour here
  const colorNode = mix(
    grain,
    vec3(grid.r, grid.g, grid.b),
    uGridOn.mul(line).mul(oneMinus(smoothstep(60, 240, viewDepth))).mul(0.85)
  );

  const material = new TracedLambertNodeMaterial({
    color: WORLD.groundColor, // the graph above starts from it (materialColor)
    fog: true,
  });
  material.colorNode = colorNode;

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(WORLD.groundSize, WORLD.groundSize),
    material
  );
  ground.rotation.x = -Math.PI / 2;
  ground.matrixAutoUpdate = false;
  // Inert under WebGPURenderer (there is no shadow-map pass to receive into);
  // kept because it is the receiver wiring the ray-traced pass will read.
  ground.receiveShadow = true;
  ground.updateMatrix();
  scene.add(ground);

  let gridOn = false;
  let grainMult = 1;

  return {
    ground,
    get gridOn() {
      return gridOn;
    },
    get grainMult() {
      return grainMult;
    },
    setGrid(on) {
      gridOn = !!on;
      uGridOn.value = gridOn ? 1 : 0;
    },
    /** Scale the ground mottling; 0 disables it. */
    setGrain(mult) {
      grainMult = Math.min(3, Math.max(0, mult));
      uNoise.value = WORLD.grainAmount * grainMult;
    },
    follow(pos) {
      // ride along with the player so the expanse never ends
      ground.position.set(pos.x, 0, pos.z);
      ground.updateMatrix();
    },
  };
}