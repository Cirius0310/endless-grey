import * as THREE from 'three';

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

// The ground is a single quad with a tiny shader: flat colour + optional
// procedural grid + linear fog into the sky colour. One draw call, no lights,
// no z-fighting (the grid modulates the ground colour instead of floating
// above it), and AA grid lines via fwidth.
const VERT = /* glsl */ `
  varying vec3 vWorld;
  varying float vDepth;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    vec4 mv = viewMatrix * wp;
    vDepth = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;

const FRAG = /* glsl */ `
  uniform vec3 uGround;
  uniform vec3 uGrid;
  uniform vec3 uFog;
  uniform float uFogNear;
  uniform float uFogFar;
  uniform float uCell;
  uniform float uGridOn;
  uniform float uNoise;
  varying vec3 vWorld;
  varying float vDepth;

  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x),
      mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  void main() {
    vec3 col = uGround;
    // World-locked mottling: two noise octaves (~1.8m and ~11m cells) give the
    // eye a speed reference while walking. Fades out before the fog hides it,
    // so distant cells never alias.
    float n = vnoise(vWorld.xz * 0.55) * 0.6 + vnoise(vWorld.xz * 0.09) * 0.4;
    float fade = 1.0 - smoothstep(30.0, 140.0, vDepth);
    col *= 1.0 + (n - 0.5) * uNoise * fade;
    if (uGridOn > 0.5) {
      vec2 c = vWorld.xz / uCell;
      vec2 g = abs(fract(c - 0.5) - 0.5) / fwidth(c);
      float line = 1.0 - min(min(g.x, g.y), 1.0);
      float fade = 1.0 - smoothstep(60.0, 240.0, vDepth); // kill moire near the horizon
      col = mix(col, uGrid, line * fade * 0.85);
    }
    float fog = clamp((vDepth - uFogNear) / (uFogFar - uFogNear), 0.0, 1.0);
    gl_FragColor = vec4(mix(col, uFog, fog), 1.0);
    #include <colorspace_fragment>
  }
`;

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

  const material = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uGround: { value: new THREE.Color(WORLD.groundColor) },
      uGrid: { value: new THREE.Color(WORLD.gridColor) },
      uFog: { value: new THREE.Color(WORLD.horizonColor) },
      uFogNear: { value: WORLD.fogNear },
      uFogFar: { value: WORLD.fogFar },
      uCell: { value: WORLD.gridCell },
      uGridOn: { value: 0 },
      uNoise: { value: WORLD.grainAmount },
    },
  });

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(WORLD.groundSize, WORLD.groundSize),
    material
  );
  ground.rotation.x = -Math.PI / 2;
  ground.matrixAutoUpdate = false;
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
      material.uniforms.uGridOn.value = gridOn ? 1 : 0;
    },
    /** Scale the ground mottling; 0 disables it. */
    setGrain(mult) {
      grainMult = Math.min(3, Math.max(0, mult));
      material.uniforms.uNoise.value = WORLD.grainAmount * grainMult;
    },
    follow(pos) {
      // ride along with the player so the expanse never ends
      ground.position.set(pos.x, 0, pos.z);
      ground.updateMatrix();
    },
  };
}