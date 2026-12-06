import * as THREE from 'three';

/**
 * Static solids: axis-aligned boxes in XZ with circle-vs-AABB collision.
 * Step 1 of the city groundwork — the controller gains the concept of a
 * wall while the world is still empty, so collision bugs surface now, not
 * after 400 buildings exist.
 *
 * Colliders are 2D (XZ) AABBs: buildings are full-height volumes, and the
 * player never jumps, so height only matters for the visual mesh.
 */
export function createSolids(scene) {
  const colliders = [];
  const meshes = [];
  const material = new THREE.MeshLambertMaterial({ color: 0x8a8a8a });
  // Cast from every face so the shadow depth map stores the FIRST surface the
  // light hits on each ray (nearest depth wins the depth test). With the
  // default BackSide pass the map holds the exit face instead, and where a
  // caster meets the ground that exit point converges onto the receiver: the
  // depth margin collapses and the contact breaks into a detached lit seam.
  // See the bias/normalBias notes in lighting.js.
  material.shadowSide = THREE.DoubleSide;
  // Solids cast but do not RECEIVE shadows. A caster's lit face is coplanar
  // with its own texels in the map, so its PCF taps compare depth against
  // itself and the per-pixel rotated Vogel disk averages that equality into
  // a woven dither; no bias removes it (equality is exact), and normalBias
  // re-opens the contact seam. Only the ground receives, where the first-hit
  // map has a metres-wide margin at every contact.

  const api = {
    get count() {
      return colliders.length;
    },

    /**
     * Add a static box: centre (cx, cz), footprint w × d, visual height h.
     * Returns the collider record.
     */
    addBox(cx, cz, w, d, h = 3) {
      const collider = { minX: cx - w / 2, maxX: cx + w / 2, minZ: cz - d / 2, maxZ: cz + d / 2 };
      colliders.push(collider);
      const geo = new THREE.BoxGeometry(w, h, d);
      const mesh = new THREE.Mesh(geo, material);
      mesh.position.set(cx, h / 2, cz);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
      scene.add(mesh);
      meshes.push(mesh);
      return collider;
    },

    clear() {
      for (const m of meshes) {
        scene.remove(m);
        m.geometry.dispose();
      }
      meshes.length = 0;
      colliders.length = 0;
    },

    /**
     * Push a circle (the player, radius r at pos.x/pos.z) out of every
     * collider. Position-only resolution: velocity is untouched, so moving
     * diagonally into a wall cancels only the normal component each frame —
     * which is exactly wall-sliding. Two passes settle corners/adjacent boxes.
     */
    resolve(pos, radius) {
      if (!colliders.length) return;
      for (let pass = 0; pass < 2; pass++) {
        for (const c of colliders) {
          const qx = Math.min(Math.max(pos.x, c.minX), c.maxX);
          const qz = Math.min(Math.max(pos.z, c.minZ), c.maxZ);
          const dx = pos.x - qx;
          const dz = pos.z - qz;
          const d2 = dx * dx + dz * dz;
          if (d2 >= radius * radius) continue;
          if (d2 > 1e-9) {
            const d = Math.sqrt(d2);
            const push = (radius - d) / d;
            pos.x += dx * push;
            pos.z += dz * push;
          } else {
            // centre inside the box: escape along the axis of least penetration
            const left = pos.x - c.minX;
            const right = c.maxX - pos.x;
            const back = pos.z - c.minZ;
            const front = c.maxZ - pos.z;
            const min = Math.min(left, right, back, front);
            if (min === left) pos.x = c.minX - radius;
            else if (min === right) pos.x = c.maxX + radius;
            else if (min === back) pos.z = c.minZ - radius;
            else pos.z = c.maxZ + radius;
          }
        }
      }
    },
  };

  return api;
}