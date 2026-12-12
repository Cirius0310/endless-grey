import * as THREE from 'three';
import { buildChunkMesh, createMassingMaterial } from './massing.js';
import { planDoor } from './facade.js';
import { planInterior, lobbySupport } from './interior.js';

/**
 * City block loader: the asset contract between scripts/fetch-block.js and the
 * renderer.
 *
 * WHAT THIS IS FOR
 * The measured baseline. It loads a whole asset, extrudes every footprint and
 * merges it into one mesh, and reports what that cost: buildings, vertices,
 * triangles, draw calls. src/stream.js is the production path and its numbers
 * are only meaningful next to these — "streaming costs N draw calls" is a
 * sentence that means nothing without the whole-asset figure to compare against,
 * so this loader stays even though streaming supersedes it.
 *
 * THE EXTRUSION AND THE MATERIAL
 * Both live in src/massing.js now, shared with the streaming path, so a streamed
 * building is bit-identical to a spiked one. See that file for why (winding,
 * the (x, z) -> (x, -z) shape mapping, and why one material is shared).
 *
 * COURTYARDS
 * rings[1..] become Shape holes, so a block with a courtyard renders as a ring
 * of buildings rather than a solid slab. Collision uses only the outer contour:
 * a building is approached from outside, so its boundary is the whole collision
 * surface, and the courtyard's inner wall is just another edge to stand against.
 */

const SCHEMA = 1;

export function createBlock({ scene, solids, supports }) {
  const group = new THREE.Group();
  group.name = 'city-block';
  scene.add(group);

  const material = createMassingMaterial();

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
     * The merged mesh, or null when no block is loaded.
     *
     * src/raytrace.js needs a handle on the scene object, not just on the info
     * record: the traced set is diffed by object identity (uuid) to decide
     * whether a subtree has to be rebuilt, and only the mesh itself carries a
     * uuid. This is the same object `group` holds, so the identity is stable
     * for as long as the block is loaded and goes null the moment clear()
     * disposes it — a stale handle can never be re-uploaded.
     */
    get mesh() {
      return meshes[0] || null;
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

      // Collision first: a building that fails to build should still be
      // walkable-against, or the collider count silently disagrees with the
      // building count and nothing says so. Enterable buildings (those with
      // a planned door) get the same two-sided, gap-in-the-wall treatment as
      // the streamed city — one loader must not behave differently from the
      // other, or the spike stops being a valid baseline.
      let skippedCollision = 0;
      for (const b of asset.buildings) {
        if (solids && solids.addPrism) {
          const door = planDoor(b);
          const opts = door ? { enterable: true, door } : {};
          if (!solids.addPrism(b.rings, b.height, opts)) skippedCollision++;
          // Step 6: same interiors as the streamed city — walkable surfaces
          // and Y-ranged railing boxes, tagged 'block' so clear() removes
          // them with the prisms above.
          if (door && supports && supports.addBuilding) {
            const interior = planInterior(b, door);
            if (interior) {
              supports.addBuilding({ tag: 'block', ...interior.support });
              for (const r of interior.railings) {
                solids.addBox(
                  (r.minX + r.maxX) / 2,
                  (r.minZ + r.maxZ) / 2,
                  r.maxX - r.minX,
                  r.maxZ - r.minZ,
                  0,
                  { y0: r.y0, y1: r.y1, invisible: true, tag: 'block' }
                );
              }
            } else {
              supports.addBuilding({ tag: 'block', ...lobbySupport(b) });
            }
          }
        }
      }

      const { mesh, triangles, skipped } = buildChunkMesh(asset.buildings, material);

      if (!mesh) {
        info = {
          url,
          buildings: asset.buildings.length,
          skipped,
          skippedCollision,
          triangles: 0,
          drawCalls: 0,
        };
        return info;
      }

      mesh.name = 'block-massing';
      group.add(mesh);
      meshes = [mesh];

      const pos = mesh.geometry.getAttribute('position');
      info = {
        url,
        buildings: asset.buildings.length,
        skipped,
        skippedCollision,
        vertices: pos.count,
        triangles,
        drawCalls: meshes.length,
        holes: asset.stats ? asset.stats.holes : 0,
        tallest: asset.stats ? asset.stats.tallest : 0,
        origin: asset.meta ? asset.meta.origin : null,
        bounds: mesh.geometry.boundingBox
          ? {
              minX: mesh.geometry.boundingBox.min.x,
              maxX: mesh.geometry.boundingBox.max.x,
              minZ: mesh.geometry.boundingBox.min.z,
              maxZ: mesh.geometry.boundingBox.max.z,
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
      if (supports && supports.removeByTag) supports.removeByTag('block');
    },
  };

  return api;
}