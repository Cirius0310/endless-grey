// Cascaded sun shadow for a city-sized world.
//
// Adapted from the three.js r187 addon examples/jsm/lights/SunLight{,Shadow}.js
// (MIT, © three.js authors). The vendored renderer (vendor/three.module.js)
// already contains the renderer/shader half of this feature — the
// `isSunLight` branch in WebGLLights, the `sunShadowMap` / `sunShadowMatrix` /
// `sunShadowCascade` uniforms, `getSunShadow()` with per-cascade smoothstep
// blending in shadowmap_pars_fragment, and the per-viewport atlas scissor in
// WebGLShadowMap — but the class half was never vendored, and the upstream
// constants do not fit this project:
//
//   - upstream ships 2 cascades, hard-coded ("must match the cascade count in
//     the sun shadow shader chunks"). The shader `#define SUN_LIGHT_CASCADES 2`
//     is rewritten to 3 by enableSunCascades() below, on every receiving
//     material, so the GLSL array sizes follow getViewportCount();
//   - upstream derives its split depths from a fixed uniform/logarithmic
//     average of camera.near..camera.far. At this project's 75° fov and
//     far=600 that puts cascade 0's bounding sphere at ~±130 m (≈6 cm/texel),
//     which would undo the 2 cm contact detail the bias=0 rig was tuned for.
//     Splits are instead absolute view depths (SPLITS below), chosen so
//     cascade 0 stays tight around the player and the two far bands cover the
//     street canyons the city spike needs shadows across;
//   - upstream defaults to 1024² per cascade. Here mapSize is per-cell and the
//     atlas is mapSize × (3,1): 3 × 2048² ≈ 96 MB of depth+colour.
//
// The fit itself is upstream's: each cascade slices the VIEW frustum by depth,
// takes the bounding SPHERE of that slice (rotation-stable: the radius depends
// only on fov/near/far/splits, so turning the camera cannot make shadows
// crawl), places an ortho camera at the caster ceiling and snaps its centre to
// the texel grid in light space (kills shimmer).
import {
  Frustum,
  LightShadow,
  Light,
  Matrix4,
  Object3D,
  OrthographicCamera,
  Vector3,
  Vector4,
  WebGPUCoordinateSystem,
} from 'three';

// Must match the SUN_LIGHT_CASCADES #define that enableSunCascades() writes
// into receiving materials' fragment shaders.
const CASCADE_COUNT = 3;

// Fraction of a cascade's depth range that blends into the next one.
const CASCADE_FADE = 0.1;

// Cascade boundaries as absolute view-space depths (metres from the camera).
// View depth, not distance: the shader selects a cascade by
// vSunShadowWorldPosition.w = -mvPosition.z. Chosen against the city spike
// (fov 75, 16:9, fog hides past ~380 m): the bounding sphere of each frustum
// slice then costs 2048 texels 4 cm / 16 cm / 70 cm, i.e. glued contacts near
// the player, street-canyon shadows at walking distance, skyline shadows that
// fog veils anyway.
const SPLITS = [25, 100];

// Ceiling on the fitted range: casters and receivers past this view depth are
// fog-veiled, and a tighter far plane shrinks the far cascade's bounding
// sphere (and its texel size) without losing visible shadow.
const RANGE_FAR = 450;

const _lightOrientationMatrix = new Matrix4();
const _viewToLightMatrix = new Matrix4();
const _lightDirection = new Vector3();
const _up = new Vector3();
const _center = new Vector3();

const _nearCorners = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
const _farCorners = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
const _cascadeCorners = [
  new Vector3(), new Vector3(), new Vector3(), new Vector3(),
  new Vector3(), new Vector3(), new Vector3(), new Vector3(),
];

/**
 * A sun-like light: parallel rays whose direction is its world position
 * (no target, like HemisphereLight), casting cascaded shadow maps.
 *
 * @augments Light
 */
class SunLight extends Light {
  /**
   * @param {number|Color|string} [color=0xffffff]
   * @param {number} [intensity=1]
   */
  constructor(color, intensity) {
    super(color, intensity);
    this.isSunLight = true;
    this.type = 'SunLight';
    this.position.copy(Object3D.DEFAULT_UP);
    this.updateMatrix();
    this.shadow = new SunLightShadow();
  }

  dispose() {
    super.dispose();
    this.shadow.dispose();
  }

  copy(source) {
    super.copy(source);
    this.shadow = source.shadow.clone();
    return this;
  }
}

/**
 * Three cascaded ortho shadow maps packed side by side in one atlas.
 * The renderer consumes exactly the surface upstream defines: getViewportCount,
 * getCamera(i), getViewport(i), getFrustum(i), getMatrix(i), _cascadeData[i]
 * and updateMatrices(light, viewCamera).
 *
 * @augments LightShadow
 */
class SunLightShadow extends LightShadow {
  constructor() {
    super(new OrthographicCamera(-5, 5, 5, -5, 0.5, RANGE_FAR));

    this.isSunLightShadow = true;
    this.mapSize.set(2048, 2048);

    this._cameras = [];
    this._matrices = [];
    this._frustums = [];
    this._cascadeSplits = new Array(CASCADE_COUNT + 1).fill(0);

    // Per cascade (begin, end, fadeStart, unused) view depths, copied by
    // reference into the sunShadowCascade uniform.
    this._cascadeData = [];
    this._viewportCount = CASCADE_COUNT;
    this._frameExtents.set(CASCADE_COUNT, 1);

    for (let i = 0; i < CASCADE_COUNT; i++) {
      this._cameras.push(new OrthographicCamera());
      this._matrices.push(new Matrix4());
      this._frustums.push(new Frustum());
      this._cascadeData.push(new Vector4());
    }
    while (this._viewports.length < CASCADE_COUNT) this._viewports.push(new Vector4());
  }

  /** The ortho camera of one cascade. */
  getCamera(cascadeIndex = 0) {
    return this._cameras[cascadeIndex];
  }

  /** world → atlas-uv matrix of one cascade, bias included. */
  getMatrix(cascadeIndex = 0) {
    return this._matrices[cascadeIndex];
  }

  /** The frustum of one cascade, used by the renderer to cull casters. */
  getFrustum(cascadeIndex = 0) {
    return this._frustums[cascadeIndex];
  }

  /** World-space side length of one cascade's ortho box (metres). */
  cascadeExtent(cascadeIndex = 0) {
    const c = this._cameras[cascadeIndex];
    return 2 * c.right;
  }

  /**
   * Refit every cascade. Called by WebGLShadowMap with (light, viewCamera)
   * whenever the shadow map is due for an update.
   *
   * @param {Light} light
   * @param {Camera} viewCamera
   */
  updateMatrices(light, viewCamera) {
    if (viewCamera === undefined) return;

    // Inset the cascade viewports so shadow filtering cannot read across
    // atlas tiles (upstream's fix for PCF taps bleeding into the neighbour).
    const insetX = Math.min(0.25, (Math.ceil(this.radius) + 1) / this.mapSize.x);
    const insetY = Math.min(0.25, (Math.ceil(this.radius) + 1) / this.mapSize.y);
    for (let i = 0; i < CASCADE_COUNT; i++) {
      this._viewports[i].set(i + insetX, insetY, 1 - 2 * insetX, 1 - 2 * insetY);
    }
    const resolutionX = this.mapSize.x * (1 - 2 * insetX);
    const resolutionY = this.mapSize.y * (1 - 2 * insetY);
    const resolution = Math.min(resolutionX, resolutionY);

    const camera = this.camera;
    const cameraNear = viewCamera.near;
    const cameraFar = Math.max(cameraNear + 1e-6, Math.min(camera.far, viewCamera.far));

    // Absolute split depths (see SPLITS); the last band runs to the far plane.
    const splits = this._cascadeSplits;
    splits[0] = cameraNear;
    for (let i = 0; i < CASCADE_COUNT; i++) splits[i + 1] = Math.min(SPLITS[i], cameraFar);
    splits[CASCADE_COUNT] = cameraFar;

    _lightDirection.setFromMatrixPosition(light.matrixWorld).negate().normalize();
    _up.set(0, 1, 0);
    if (Math.abs(_up.dot(_lightDirection)) > 0.99) _up.set(0, 0, 1);
    _lightOrientationMatrix.lookAt(_center.set(0, 0, 0), _lightDirection, _up);
    _viewToLightMatrix.copy(_lightOrientationMatrix).transpose().multiply(viewCamera.matrixWorld);

    // View-frustum corners in light space; the rotation preserves distances,
    // so cascades can be fitted and snapped directly in this space.
    const zNear = viewCamera.reversedDepth
      ? 1
      : viewCamera.coordinateSystem === WebGPUCoordinateSystem
        ? 0
        : -1;
    const inverseProjectionMatrix = viewCamera.projectionMatrixInverse;

    let globalMaxZ = -Infinity;
    for (let i = 0; i < 4; i++) {
      const x = i === 0 || i === 1 ? 1 : -1;
      const y = i === 0 || i === 3 ? 1 : -1;
      const nearCorner = _nearCorners[i].set(x, y, zNear).applyMatrix4(inverseProjectionMatrix);
      const farCorner = _farCorners[i];
      if (viewCamera.isPerspectiveCamera === true) {
        farCorner.copy(nearCorner).multiplyScalar(cameraFar / cameraNear);
      } else {
        farCorner.set(nearCorner.x, nearCorner.y, -cameraFar);
      }
      nearCorner.applyMatrix4(_viewToLightMatrix);
      farCorner.applyMatrix4(_viewToLightMatrix);
      globalMaxZ = Math.max(globalMaxZ, nearCorner.z, farCorner.z);
    }

    // Raise the ceiling one shadow range towards the light so casters outside
    // the view frustum still cast into it.
    globalMaxZ += cameraFar;
    const shadowNear = camera.near;

    for (let i = 0; i < CASCADE_COUNT; i++) {
      // Each cascade covers the previous one's fade band so both are sampled
      // while blending.
      const cascadeNear = i === 0 ? splits[0] : this._cascadeData[i - 1].z;
      const cascadeFar = splits[i + 1];
      const fadeStart = cascadeFar - CASCADE_FADE * (cascadeFar - splits[i]);
      this._cascadeData[i].set(i === 0 ? -1e10 : cascadeNear, cascadeFar, fadeStart, 0);

      // Bounding sphere of the cascade slice: rotation-stable, so the fit
      // cannot crawl when the camera yaws.
      const nearAlpha = (cascadeNear - cameraNear) / (cameraFar - cameraNear);
      const farAlpha = (cascadeFar - cameraNear) / (cameraFar - cameraNear);
      _center.set(0, 0, 0);
      for (let j = 0; j < 4; j++) {
        _cascadeCorners[j * 2].lerpVectors(_nearCorners[j], _farCorners[j], nearAlpha);
        _cascadeCorners[j * 2 + 1].lerpVectors(_nearCorners[j], _farCorners[j], farAlpha);
        _center.add(_cascadeCorners[j * 2]).add(_cascadeCorners[j * 2 + 1]);
      }
      _center.multiplyScalar(1 / 8);

      let radiusSq = 0;
      let minZ = Infinity;
      for (let j = 0; j < 8; j++) {
        radiusSq = Math.max(radiusSq, _cascadeCorners[j].distanceToSquared(_center));
        minZ = Math.min(minZ, _cascadeCorners[j].z);
      }
      let radius = Math.sqrt(radiusSq);

      // Snap the centre to the texel grid in light space to avoid shimmer.
      if (resolution > 1) {
        // Pad by half a texel so snapping cannot clip a frustum corner.
        radius /= 1 - 1 / resolution;
        const texelSizeX = (2 * radius) / resolutionX;
        const texelSizeY = (2 * radius) / resolutionY;
        _center.x = Math.round(_center.x / texelSizeX) * texelSizeX;
        _center.y = Math.round(_center.y / texelSizeY) * texelSizeY;
      }

      // Place the near plane at the caster ceiling.
      _center.z = globalMaxZ + shadowNear;
      _center.applyMatrix4(_lightOrientationMatrix);

      const cascadeCamera = this._cameras[i];
      cascadeCamera.position.copy(_center);
      cascadeCamera.quaternion.setFromRotationMatrix(_lightOrientationMatrix);
      cascadeCamera.left = -radius;
      cascadeCamera.right = radius;
      cascadeCamera.top = radius;
      cascadeCamera.bottom = -radius;
      cascadeCamera.near = shadowNear;
      cascadeCamera.far = globalMaxZ - minZ + 2 * shadowNear;
      cascadeCamera.coordinateSystem = camera.coordinateSystem;
      cascadeCamera._reversedDepth = camera.reversedDepth;
      cascadeCamera.updateProjectionMatrix();
      cascadeCamera.updateMatrixWorld();

      this._updateMatrix(cascadeCamera, this._matrices[i], this._frustums[i], this._viewports[i]);
    }
  }
}

/**
 * The vendored shader chunk hard-codes `#define SUN_LIGHT_CASCADES 2` and
 * sizes the sunShadow* uniform arrays from it. Rewrite the define to match
 * CASCADE_COUNT before the program compiles. Chain-safe: an existing
 * onBeforeCompile hook keeps running after the rewrite.
 *
 * @param {Material} material a receiver (receiveShadow = true)
 */
function enableSunCascades(material) {
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#define SUN_LIGHT_CASCADES 2',
      `#define SUN_LIGHT_CASCADES ${CASCADE_COUNT}`
    );
    if (prev) prev.call(material, shader, renderer);
  };
  return material;
}

export { SunLight, SunLightShadow, enableSunCascades, CASCADE_COUNT, SPLITS };