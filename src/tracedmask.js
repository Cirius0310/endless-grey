import * as THREE from 'three';
import { MeshLambertNodeMaterial, PhongLightingModel } from 'three';
import {
  BRDF_Lambert,
  diffuseColor,
  float,
  mix,
  normalView,
  screenUV,
  uniform,
  uniformTexture,
} from 'three/tsl';

/**
 * The traced-mask composite (step 13b): the part that makes src/raytrace.js's
 * screen-space mask actually shade the world. One lighting model and one
 * material subclass; the ground (src/world.js) and the city massing
 * (src/massing.js) build their materials as TracedLambertNodeMaterial, the sun
 * term comes out multiplied by the mask's R channel and the hemisphere fill by
 * its G. Albedo, emissive and fog semantics are untouched.
 *
 * WHY A LIGHTING MODEL AND NOT A colorNode
 * The two channels mean two different lights, and only the lighting model sees
 * them apart: the sun is a DirectionalLight, so it arrives through
 * lightingModel.direct (three.tsl.js:35257, setupDirectLight), while the
 * hemisphere fill is accumulated into context.irradiance and handed to
 * lightingModel.indirect once, after every light node has been built
 * (three.webgpu.js:1402, LightingModel.start). A colorNode multiplies the
 * albedo, which would scale both terms by the same number — and would scale
 * the interior fixtures with them, because emissive is only added AFTER the
 * lighting model (three.tsl.js:28277), so a lamp under a traced shadow would
 * dim with the sun, which is backwards. MeshLambertNodeMaterial's lighting
 * model is PhongLightingModel(false) (three.webgpu.js:1839), and
 * NodeMaterial.setupLighting calls this.setupLightingModel(builder)
 * (three.tsl.js:28263), so subclassing that one method is the whole swap. The
 * overridden lines below mirror Phong's verbatim (three.webgpu.js:1727-1733
 * and :1745-1752) with the factor multiplied in — the same diffuseColor the
 * stock model reads, which setupDiffuseColor fills from material.colorNode or
 * the vertex colors (three.tsl.js:27979), so what lands on the screen is the
 * same albedo times a dimmer light.
 *
 * THE SCREEN UV
 * screenUV (three.tsl.js:16520) — screenCoordinate.div(screenSize), the
 * default ScreenNode scope (:16503). screenCoordinate is the WGSL fragCoord
 * builtin, @builtin(position).xy (three.webgpu.js:44528-44532), and isFlipY()
 * is false under WGSL (:44561-44563), so y runs 0 at the TOP of the frame —
 * the same orientation the mask is written in (row 0 = NDC y = +1, per
 * src/raytrace.js). No resolution uniform of our own is needed, and none is
 * kept in step by hand: the screenSize uniform is refreshed on every render
 * and takes the CURRENT RENDER TARGET's width/height when one is bound
 * (three.tsl.js:16420-16424), so the uv<->NDC mapping is resolution-
 * independent — the same camera and the same mask stay aligned at any render
 * target size, which is what lets the differential test render to a small
 * offscreen target instead of the page canvas.
 *
 * THE FILTER — THE MASK'S REAL ONE, LINEAR
 * The mask is sampled with its own filter, not a nearest fallback: a
 * StorageTexture defaults both filters to LinearFilter (three.webgpu.js
 * :52867 and :52874), and a byte texture with linear filters is filterable —
 * isUnfilterable's float clause does not fire because
 * getComponentTypeFromTexture answers 'float' for UnsignedByteType
 * (three.webgpu.js:14161-14173, :43693-43701) — so .sample() generates
 * textureSample with a bound sampler (three.webgpu.js:43261), i.e. bilinear
 * interpolation, with no copy-to-sampleable step: creation grants
 * TEXTURE_BINDING unconditionally (:41104) alongside the storage and copy
 * usages. The numbers that decide it: the mask is 554x415 at the suite's
 * 800x600 viewport (MASK_CAP area scaled by aspect), 1.44 screen pixels per
 * texel, and 640x360 at the 1280x720 cap, 2.0 px. Bilinear therefore softens
 * a silhouette by ~1.4-2 screen px at those ratios; nearest would instead
 * alias the same 1.4-2 px texel grid, and the mask's own penumbra — the sun
 * disc is 0.533 deg across, SUN_DISC_RAD in src/raytrace.js — is already
 * smaller than one texel at that scale, so there is no hard edge for nearest
 * to preserve.
 *
 * THE TOGGLE, AND WHY IT FOLLOWS THE PASS AND NOT THE FLAG
 * uTraced is 0 or 1 and src/main.js writes it every frame from the pass's
 * REAL enabled state (lighting.shadowsOn && initialised && !budgetExceeded,
 * exposed as raytrace.enabled): a halted pass keeps its last mask, and a
 * frozen screen-space mask applied to a moving camera is worse than no mask
 * at all, so the factor has to drop when the pass stops, not only when the
 * user turns shadows off. The factors are mix(1, channel, uTraced): WGSL's
 * mix(x, y, 0) is exactly x for finite y, so a frame with the composite off
 * is bit-identical to a world that never had a mask — which is what the
 * differential test's control pixel asserts. The mask HANDLE is re-asserted
 * every frame too, because ensureMask recreates the texture when the viewport
 * aspect changes the mask size: assigning the same object is a reference
 * compare that changes nothing (three.webgpu.js:27679-27685), and a real
 * swap enters the binding's cache key by texture id (:8998-9001), so the next
 * frame builds a bind group against the new texture. The placeholder is a
 * 1x1 white DataTexture — white is the identity of both channels, and uTraced
 * starts at 0, so nothing is ever shaded by it.
 *
 * WHAT STAYS UNMODULATED
 * The hand-placed boxes keep src/solids.js's plain MeshLambertMaterial and
 * the props keep theirs: this step's scope is the ground and the city, and a
 * box is mostly read as the occluder that casts, its own sun-facing faces
 * being the ones the sun reaches anyway. The interior emissive channel is
 * added after the lighting model (three.tsl.js:28277) and so rides above the
 * mask untouched — fixtures stay lit under a traced shadow, which is the
 * behaviour step 7's tests pin.
 */

// 1x1 white, NoColorSpace to match the mask: a colour space that differed
// would put a conversion node in one program and not the other, and the swap
// would then rebuild the shader instead of only rebinding the texture.
const placeholder = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
placeholder.colorSpace = THREE.NoColorSpace;
placeholder.needsUpdate = true;

// uniformTexture (not texture) because mergeable=false keys the uniform by the
// reference node's hash rather than the value's uuid (three.tsl.js:19631,
// :18783-18790) — the hash has to stay put across the resize swap or the
// program would rebuild every time the mask is recreated. The .sample() clone
// delegates its value to this node (three.tsl.js:18754-18774), so one
// assignment reaches every material that samples it.
const uMask = uniformTexture(placeholder).setName('uTracedMask');
const maskSample = uMask.sample(screenUV);
const uTraced = uniform(0).setName('uTracedMaskOn');

// R is the sun's visibility, G the hemisphere's: the sun term takes R, the
// fill term G, each blended from the identity 1 by the toggle.
const sunFactor = mix(float(1), maskSample.r, uTraced);
const fillFactor = mix(float(1), maskSample.g, uTraced);

/**
 * PhongLightingModel with the traced mask folded into the two terms that
 * matter. specular=false, matching what MeshLambertNodeMaterial forces
 * (three.webgpu.js:1839) — there is no specular branch to modulate, so the
 * direct override carries only the diffuse line.
 */
class TracedMaskLightingModel extends PhongLightingModel {
  constructor() {
    super(false);
  }

  // Phong.direct's diffuse line (three.webgpu.js:1727-1731) with the sun
  // factor multiplied in. lightDirection/lightColor/reflectedLight arrive
  // from setupDirectLight (three.tsl.js:35257-35261).
  direct({ lightDirection, lightColor, reflectedLight }) {
    const dotNL = normalView.dot(lightDirection).clamp();
    const irradiance = dotNL.mul(lightColor);
    reflectedLight.directDiffuse.addAssign(
      irradiance.mul(BRDF_Lambert({ diffuseColor: diffuseColor.rgb })).mul(sunFactor)
    );
  }

  // Phong.indirect (three.webgpu.js:1745-1752) with the fill factor
  // multiplied in: irradiance is the hemisphere fill accumulated by
  // HemisphereLightNode during setupLights, and the ambientOcclusion term
  // stays last, as it is in the stock model.
  indirect(builder) {
    const { ambientOcclusion, irradiance, reflectedLight } = builder.context;
    reflectedLight.indirectDiffuse.addAssign(
      irradiance.mul(BRDF_Lambert({ diffuseColor })).mul(fillFactor)
    );
    reflectedLight.indirectDiffuse.mulAssign(ambientOcclusion);
  }
}

/**
 * MeshLambertNodeMaterial whose lighting model reads the traced mask.
 * Everything else — vertexColors, colorNode, emissiveNode, fog, shadowSide —
 * is inherited untouched, so the two call sites swap one constructor name.
 */
class TracedLambertNodeMaterial extends MeshLambertNodeMaterial {
  setupLightingModel(/*builder*/) {
    return new TracedMaskLightingModel();
  }
}

/**
 * Bind the mask texture the composite samples. Called every frame from
 * src/main.js with raytrace.maskTexture: usually the same handle, which the
 * binding's reference compare swallows (three.webgpu.js:27679), and after a
 * resize a new one, which the cache key picks up (three.webgpu.js:8998). A
 * null handle — init() fell back to WebGL2 and there is no mask — keeps the
 * placeholder, which uTraced=0 then never lets shade anything.
 */
export function setTracedMaskTexture(texture) {
  if (texture) uMask.value = texture;
}

/** Arm or disarm the composite. 0 is the identity: mix(x, y, 0) is x. */
export function setTracedMaskEnabled(on) {
  uTraced.value = on ? 1 : 0;
}

export { TracedLambertNodeMaterial };