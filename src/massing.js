import * as THREE from 'three';
import { TracedLambertNodeMaterial } from './tracedmask.js';
import { attribute, uniform } from 'three/tsl';
import { mergeGeometries } from './merge.js';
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
 * One TracedLambertNodeMaterial instance (src/tracedmask.js: a
 * MeshLambertNodeMaterial whose lighting model scales the sun and fill terms by
 * the traced mask) is reused by every chunk mesh in the scene. Both reasons are
 * about cost at the moment chunks stream in:
 *   - three keys its program cache on the material, so sharing keeps one
 *     compiled node program for the whole city instead of one per resident
 *     chunk — and a node program is a WGSL compile, which is slower than the
 *     GLSL one it replaced;
 *   - the emissive colour is one shared uniform node (below), so setEmisLevel()
 *     reaches every chunk with one assignment and no rebuild.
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
 * pools they throw. The material's `emissiveNode` is that attribute times one
 * shared colour uniform, because there is exactly one colour temperature of
 * interior light in the whole city and it should be tunable without touching a
 * single buffer.
 */

const MERGE_ATTRS = ['position', 'normal', 'color', 'emis'];

/** Warm fixture white, linear working space (Color.setHex converts from sRGB). */
const EMIS_BASE = new THREE.Color(0xffd9a8);

/**
 * The one interior-light colour, shared by every massing material.
 *
 * A vec3 uniform node, not a Color: NodeMaterial adds the emissive slot to the
 * outgoing light as a vec3 (three.tsl.js:28277), so a vec3 multiplies the
 * per-vertex level with no colour-space conversion node in the graph. The
 * components are already linear working space, which is the same number the
 * GLSL `emisColor` uniform used to carry.
 *
 * One node is one uniform slot, and every material built here references this
 * same object — so setEmisLevel() reaches the whole city in one assignment and
 * no rebuild, which is the reason the material is shared at all.
 */
const EMIS_COLOR = uniform(
  new THREE.Vector3(EMIS_BASE.r, EMIS_BASE.g, EMIS_BASE.b)
).setName('emisColor');
let emisLevel = 1;

/**
 * Interior light intensity. 0 switches every fixture and pool off without
 * rebuilding a geometry; the level scales the shared colour, not the
 * attribute, so the buffers stay valid at every setting.
 */
export function setEmisLevel(x) {
  const v = Number(x);
  emisLevel = Number.isFinite(v) ? Math.max(0, Math.min(4, v)) : 1;
  // In place, because the uniform node holds this Vector3 and reads it again
  // on the next submit — the same mechanism as the ground's uNoise/uGridOn.
  EMIS_COLOR.value.set(
    EMIS_BASE.r * emisLevel,
    EMIS_BASE.g * emisLevel,
    EMIS_BASE.b * emisLevel
  );
  return emisLevel;
}

export function getEmisLevel() {
  return emisLevel;
}

/**
 * The city massing material: vertex-colored, lit, carrying the interior
 * emissive channel as a node graph, and scaled by the traced mask like the
 * ground is (src/tracedmask.js). Create one per scene and share it.
 */
export function createMassingMaterial() {
  // The facade detail rides vertex colors (src/facade.js); the material tints
  // nothing itself, so the attribute is the color.
  const material = new TracedLambertNodeMaterial({ vertexColors: true });
  // Interior fixtures (step 7): the per-vertex level times the shared colour.
  // The node is read in the fragment stage, where `attribute('emis')` builds
  // its own varying (three.tsl.js:12194) — the vertex→fragment leg the GLSL
  // injection wrote by hand — so the buffers stay one float per vertex.
  material.emissiveNode = attribute('emis').mul(EMIS_COLOR);
  // Inert under WebGPURenderer (a caster is drawn only when the material
  // supplies `castShadowNode`, three.webgpu.js:25922, and mesh.castShadow is
  // never read); kept because it is the caster wiring the ray-traced pass
  // will read, like ground.receiveShadow in src/world.js.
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