import * as THREE from 'three';
import { enableSunCascades } from './sunlight.js';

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

// The ground is a single quad. It uses MeshLambertMaterial (lit by the sun +
// hemisphere, receives shadows) with the procedural grain + optional grid
// injected via onBeforeCompile, so it keeps its one draw call while now
// reacting to light and casting/receiving shadows like every other surface.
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

  const uniforms = {
    uGrid: { value: new THREE.Color(WORLD.gridColor) },
    uCell: { value: WORLD.gridCell },
    uGridOn: { value: 0 },
    uNoise: { value: WORLD.grainAmount },
  };

  const material = new THREE.MeshLambertMaterial({
    color: WORLD.groundColor,
    fog: true,
  });

  // Inject the grain + grid into the lit fragment shader. vWorldPosition and
  // vFogDepth are provided by three's fog chunk (FOG_EXP2 off -> linear).
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWorld;')
      .replace(
        '#include <fog_vertex>',
        '#include <fog_vertex>\nvWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vWorld;
        uniform vec3 uGrid;
        uniform float uCell;
        uniform float uGridOn;
        uniform float uNoise;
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
        }`
      )
      .replace(
        '#include <colorspace_fragment>',
        `
        // World-locked mottling: two noise octaves (~1.8m and ~11m cells) give
        // the eye a speed reference while walking. Fades out before the fog hides
        // it, so distant cells never alias.
        {
          float fade = 1.0 - smoothstep(30.0, 140.0, vFogDepth);
          float n = vnoise(vWorld.xz * 0.55) * 0.6 + vnoise(vWorld.xz * 0.09) * 0.4;
          gl_FragColor.rgb *= 1.0 + (n - 0.5) * uNoise * fade;
          if (uGridOn > 0.5) {
            vec2 gc = vWorld.xz / uCell;
            vec2 g = abs(fract(gc - 0.5) - 0.5) / fwidth(gc);
            float line = 1.0 - min(min(g.x, g.y), 1.0);
            float lfade = 1.0 - smoothstep(60.0, 240.0, vFogDepth); // kill moire
            gl_FragColor.rgb = mix(gl_FragColor.rgb, uGrid, line * lfade * 0.85);
          }
        }
        #include <colorspace_fragment>`
      );
  };
  // The vendored sun-shadow chunk hard-codes 2 cascades; opt this receiver in
  // to the rig's 3 (src/sunlight.js chains onto the hook above).
  enableSunCascades(material);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(WORLD.groundSize, WORLD.groundSize),
    material
  );
  ground.rotation.x = -Math.PI / 2;
  ground.matrixAutoUpdate = false;
  ground.receiveShadow = true; // the ground catches building shadows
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
      uniforms.uGridOn.value = gridOn ? 1 : 0;
    },
    /** Scale the ground mottling; 0 disables it. */
    setGrain(mult) {
      grainMult = Math.min(3, Math.max(0, mult));
      uniforms.uNoise.value = WORLD.grainAmount * grainMult;
    },
    follow(pos) {
      // ride along with the player so the expanse never ends
      ground.position.set(pos.x, 0, pos.z);
      ground.updateMatrix();
    },
  };
}