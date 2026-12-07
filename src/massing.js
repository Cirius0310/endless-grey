import * as THREE from 'three';
import { mergeGeometries } from './merge.js';
import { enableSunCascades } from './sunlight.js';

/**
 * Building massing: the extrusion and the material, shared by every consumer
 * of footprint data.
 *
 * WHY THIS IS A SEPARATE FILE
 * There are now two loaders that turn OSM footprints into geometry — the
 * whole-block spike (src/block.js, the measured baseline) and the streaming
 * city (src/stream.js). If each kept its own copy of the extrusion, the two
 * would drift, and the drift would show up as "the streamed city looks slightly
 * different from the spike" — a bug that costs a day to find and a character to
 * prevent. So the extrusion and the material live here, once.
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
 * THE EXTRUSION
 * Footprints arrive as world-space rings in XZ. three.js shapes live in XY and
 * extrude along +Z, so each ring is mapped (x, z) -> (x, -z) and the result is
 * rotated -90° about X, which lands extrusion depth on +Y. Negating z is what
 * makes north (-Z) come out facing the right way; forget it and the whole city
 * is mirrored, which is the sort of bug that looks like "the data is wrong".
 *
 * ExtrudeGeometry normalises contour winding internally, so the CCW-outer /
 * CW-hole rule the fetcher enforces is data hygiene rather than a hard
 * requirement here — but keeping it means the asset is correct for any consumer.
 *
 * COURTYARDS
 * rings[1..] become Shape holes, so a block with a courtyard renders as a ring
 * of buildings rather than a solid slab.
 */

/**
 * The city massing material: flat grey, lit, casts and receives the cascaded
 * sun. Create one per scene and share it.
 */
export function createMassingMaterial() {
  // Massing is deliberately flat grey: this is about shape, scale and cost,
  // and a facade study would muddy both.
  const material = new THREE.MeshLambertMaterial({ color: 0x9a9a96 });
  // 3-cascade sun shadow (src/sunlight.js): the massing both casts and
  // receives — building-on-building shadow is the point of the city rig.
  enableSunCascades(material);
  material.shadowSide = THREE.DoubleSide;
  return material;
}

/**
 * Extrude one building's footprint. Returns null for anything unusable rather
 * than throwing: one bad record in 145 should not cost the whole block, and in
 * a streamed city it should not cost the whole chunk either.
 */
export function buildBuilding(b) {
  const rings = b && b.rings;
  if (!rings || !rings.length) return null;

  const outer = toShapePoints(rings[0]);
  if (outer.length < 3) return null;

  const shape = new THREE.Shape(outer);

  for (let i = 1; i < rings.length; i++) {
    const hole = toShapePoints(rings[i]);
    if (hole.length < 3) continue;
    shape.holes.push(new THREE.Path(hole));
  }

  const height = Number.isFinite(b.height) && b.height > 0 ? b.height : 10;

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: height,
    bevelEnabled: false,
    // Steps > 1 would let a later pass bend or taper walls; nothing needs it.
    steps: 1,
  });

  // Shape space (x, y=-z) extruded along +Z -> world (x, height, z).
  geo.rotateX(-Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

/** World [x, z] -> shape [x, -z]. The negation is the north-facing fix. */
function toShapePoints(ring) {
  const pts = [];
  for (const p of ring || []) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    pts.push(new THREE.Vector2(p[0], -p[1]));
  }
  return pts;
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

  const merged = mergeGeometries(geometries);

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