import * as THREE from 'three';
import { mergeGeometries } from './merge.js';
import { enableSunCascades } from './sunlight.js';

/**
 * City block loader: the asset contract between scripts/fetch-block.js and the
 * renderer.
 *
 * WHAT THIS PROVES (it is a spike, not a feature)
 * The whole point is to measure the real cost of "real city data -> pixels"
 * before any streaming, LOD or instancing machinery exists to hide it. So the
 * loader reports what it cost: buildings, vertices, triangles, draw calls.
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
 * of buildings rather than a solid slab. Collision uses only the outer contour:
 * a building is approached from outside, so its boundary is the whole collision
 * surface, and the courtyard's inner wall is just another edge to stand against.
 */

const SCHEMA = 1;

export function createBlock({ scene, solids }) {
  const group = new THREE.Group();
  group.name = 'city-block';
  scene.add(group);

  // Massing is deliberately flat grey: the spike is about shape, scale and
  // cost, and a facade study would muddy both.
  const material = new THREE.MeshLambertMaterial({ color: 0x9a9a96 });
  // 3-cascade sun shadow (src/sunlight.js): the massing both casts and
  // receives — building-on-building shadow is the point of the city rig.
  enableSunCascades(material);
  material.shadowSide = THREE.DoubleSide;
  // Casters do not receive shadows — see the note in solids.js. Consequence
  // worth stating plainly: in a real city buildings shadow *each other*, and
  // this rule forbids that. It is a known limitation to revisit when the
  // shadow strategy grows past the ±40 m bubble.

  let meshes = [];
  let info = null;

  const api = {
    get info() {
      return info;
    },

    get loaded() {
      return info !== null;
    },

    /**
     * Load a block asset. Returns the info record, or null on failure.
     * @param {string} url  path to a JSON asset produced by fetch-block.js
     */
    async load(url) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`block: HTTP ${res.status} for ${url}`);
      const asset = await res.json();

      if (asset.schema !== SCHEMA) {
        throw new Error(
          `block: schema ${asset.schema} unsupported (this build reads ${SCHEMA}). ` +
            `Re-run scripts/fetch-block.js.`
        );
      }

      api.clear();

      const geometries = [];
      let skipped = 0;

      for (const b of asset.buildings) {
        const geo = buildBuilding(b);
        if (!geo) {
          skipped++;
          continue;
        }
        geometries.push(geo);

        // Collision: outer contour only, extruded to the building's height.
        if (solids && solids.addPrism) {
          solids.addPrism(b.rings, b.height);
        }
      }

      if (!geometries.length) {
        info = { url, buildings: 0, skipped, triangles: 0, drawCalls: 0 };
        return info;
      }

      const merged = mergeGeometries(geometries);
      const mesh = new THREE.Mesh(merged, material);
      mesh.castShadow = true;
      // Receives: neighbours' shadows fall across facades and courtyards.
      // bias/normalBias stay 0 (lighting.js); the first-hit DoubleSide map
      // keeps lit faces comparing against their own exact depth, so the
      // coplanar-texel dither the solids.js boxes avoid does not appear here
      // (measured at el 80/25: shadow coverage identical to receiveShadow
      // false, to two decimals).
      mesh.receiveShadow = true;
      mesh.name = 'block-massing';
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
      meshes = [mesh];

      // Dispose the per-building temporaries; only the merged buffer is drawn.
      for (const g of geometries) g.dispose();

      const pos = merged.getAttribute('position');
      info = {
        url,
        buildings: asset.buildings.length,
        skipped,
        vertices: pos.count,
        triangles: pos.count / 3,
        drawCalls: meshes.length,
        holes: asset.stats ? asset.stats.holes : 0,
        tallest: asset.stats ? asset.stats.tallest : 0,
        origin: asset.meta ? asset.meta.origin : null,
        bounds: merged.boundingBox
          ? {
              minX: merged.boundingBox.min.x,
              maxX: merged.boundingBox.max.x,
              minZ: merged.boundingBox.min.z,
              maxZ: merged.boundingBox.max.z,
            }
          : null,
      };
      return info;
    },

    clear() {
      for (const m of meshes) {
        group.remove(m);
        m.geometry.dispose();
      }
      meshes = [];
      info = null;
      if (solids && solids.clearBlock) solids.clearBlock();
    },
  };

  return api;
}

/**
 * Extrude one building's footprint. Returns null for anything unusable rather
 * than throwing: one bad record in 145 should not cost the whole block.
 */
function buildBuilding(b) {
  const rings = b.rings;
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
  for (const p of ring) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    pts.push(new THREE.Vector2(p[0], -p[1]));
  }
  return pts;
}