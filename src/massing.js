import * as THREE from 'three';
import { mergeGeometries } from './merge.js';
import { enableSunCascades } from './sunlight.js';
import { buildBuildingGeometry } from './facade.js';

/**
 * Building massing: the chunk mesh and the material, shared by every consumer
 * of footprint data.
 *
 * WHY THIS IS A SEPARATE FILE
 * There are now two loaders that turn OSM footprints into geometry — the
 * whole-block spike (src/block.js, the measured baseline) and the streaming
 * city (src/stream.js). If each kept its own copy of the building build, the
 * two would drift, and the drift would show up as "the streamed city looks
 * slightly different from the spike" — a bug that costs a day to find and a
 * character to prevent. So the build and the material live here, once.
 *
 * THE BUILD LIVES IN src/facade.js
 * This file used to extrude each footprint into a plain prism. The city has
 * outgrown that: buildings now get facades, windows and walk-in doors (see
 * src/facade.js for the why and the how), and that module owns the geometry
 * entirely. What stays here is the part both loaders share — the material and
 * the per-chunk merge — so a streamed building is still bit-identical to a
 * spiked one.
 *
 * THE MATERIAL IS SHARED, NOT PER-CHUNK
 * One MeshLambertMaterial instance is reused by every chunk mesh in the scene.
 * Two reasons, both load-bearing:
 *   - `enableSunCascades` rewrites the receiving material's `#define
 *     SUN_LIGHT_CASCADES`, which forces a shader recompile. Sharing means the
 *     rewrite happens once at construction, not once per chunk as chunks stream
 *     in — a per-chunk recompile is a visible hitch at exactly the moment the
 *     player is moving.
 *   - three.js keys its program cache on the material, so sharing keeps one
 *     compiled program for the whole city instead of one per resident chunk.
 *
 * VERTEX COLORS
 * Facade detail (glass, plinth, cornice, interior surfaces) is tinted per
 * surface via the geometry's `color` attribute, so one material covers the
 * whole city. The material color stays white — the attribute *is* the color.
 *
 * THE EMISSIVE CHANNEL (step 7)
 * Interiors are lit by the hemisphere fill alone — real point lights are not an
 * option here (845 enterable buildings x 6 storeys, and forward cost scales
 * with lights x fragments), so the fixtures are geometry that carries their own
 * light. A fourth attribute, `emis`, is a single float per vertex: 0 for
 * everything that is merely lit, and a level for the ceiling luminaires and the
 * pools they throw. enableEmissiveChannel() adds it to the shader; the color is
 * one shared uniform, because there is exactly one colour temperature of
 * interior light in the whole city and it should be tunable without touching a
 * single buffer.
 */

const MERGE_ATTRS = ['position', 'normal', 'color', 'emis'];

/** Warm fixture white, linear working space (Color.setHex converts from sRGB). */
const EMIS_BASE = new THREE.Color(0xffd9a8);

/**
 * The one interior-light uniform, shared by every massing material: both
 * loaders' materials point their `emisColor` uniform at this same object, so
 * setEmisLevel() reaches the whole city in one assignment and no rebuild.
 */
const EMIS = { value: EMIS_BASE.clone() };
let emisLevel = 1;

/**
 * Interior light intensity. 0 switches every fixture and pool off without
 * rebuilding a geometry; the level scales the shared colour, not the
 * attribute, so the buffers stay valid at every setting.
 */
export function setEmisLevel(x) {
  const v = Number(x);
  emisLevel = Number.isFinite(v) ? Math.max(0, Math.min(4, v)) : 1;
  EMIS.value.copy(EMIS_BASE).multiplyScalar(emisLevel);
  return emisLevel;
}

export function getEmisLevel() {
  return emisLevel;
}

/**
 * Add the per-vertex emissive channel to a material's shader.
 *
 * Chain-safe exactly like enableSunCascades: an existing onBeforeCompile hook
 * keeps running after the injection, so the two rewrites compose instead of
 * overwriting each other.
 *
 * @param {THREE.Material} material a material whose geometry carries `emis`
 */
export function enableEmissiveChannel(material) {
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    shader.uniforms.emisColor = EMIS;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float emis;\nvarying float vEmis;')
      .replace('#include <color_vertex>', '#include <color_vertex>\n\tvEmis = emis;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vEmis;\nuniform vec3 emisColor;')
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += vEmis * emisColor;'
      );
    if (prev) prev.call(material, shader, renderer);
  };
  return material;
}

/**
 * The city massing material: vertex-colored, lit, casts and receives the
 * cascaded sun. Create one per scene and share it.
 */
export function createMassingMaterial() {
  // The facade detail rides vertex colors (src/facade.js); the material tints
  // nothing itself, so the attribute is the color.
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  // 3-cascade sun shadow (src/sunlight.js): the massing both casts and
  // receives — building-on-building shadow is the point of the city rig.
  enableSunCascades(material);
  // Interior fixtures (step 7): both rewrites chain, order irrelevant.
  enableEmissiveChannel(material);
  material.shadowSide = THREE.DoubleSide;
  return material;
}

/**
 * Build one building's geometry (facade + roof + lobby). Delegates to
 * src/facade.js; kept as an export because it is the project's name for "the
 * building build" and the tests reach for it by name.
 */
export function buildBuilding(b) {
  return buildBuildingGeometry(b);
}

/**
 * Build a merged chunk buffer from a list of buildings.
 *
 * @param {object[]} buildings
 * @param {THREE.Material} material  shared massing material
 * @param {{castShadow?: boolean, receiveShadow?: boolean}} [opts]
 * @returns {{mesh: THREE.Mesh|null, triangles: number, skipped: number}}
 */
export function buildChunkMesh(buildings, material, opts = {}) {
  const geometries = [];
  let skipped = 0;

  for (const b of buildings) {
    const geo = buildBuilding(b);
    if (!geo) {
      skipped++;
      continue;
    }
    geometries.push(geo);
  }

  if (!geometries.length) {
    return { mesh: null, triangles: 0, skipped };
  }

  const merged = mergeGeometries(geometries, { attributes: MERGE_ATTRS });

  const mesh = new THREE.Mesh(merged, material);
  mesh.castShadow = opts.castShadow !== false;
  // Receives: neighbours' shadows fall across facades and courtyards.
  mesh.receiveShadow = opts.receiveShadow !== false;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();

  // Dispose the per-building temporaries; only the merged buffer is drawn.
  for (const g of geometries) g.dispose();

  const pos = merged.getAttribute('position');
  return { mesh, triangles: pos.count / 3, skipped };
}