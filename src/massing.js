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
 */

const MERGE_ATTRS = ['position', 'normal', 'color'];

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