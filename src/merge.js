import * as THREE from 'three';

/**
 * Minimal geometry merge.
 *
 * Why hand-rolled: the project vendors only `three.module.js` and
 * `three.core.js`, so `BufferGeometryUtils.mergeGeometries` is not available
 * without adding another vendored addon. This covers exactly what the city
 * pipeline needs — same-attribute, non-indexed-or-indexed geometries merged
 * into one buffer — in about forty lines.
 *
 * THE ACTUAL POINT OF MERGING
 * A 624 × 492 m block of 145 extruded buildings is 145 meshes and 145 draw
 * calls if left alone. Merged into one buffer per chunk it is one mesh and one
 * draw call, and — more importantly for shadows — one caster pass. That is the
 * measurement the whole streaming/LOD budget is judged against, so it lives
 * here rather than being assumed.
 *
 * LIMITS (deliberate, for now)
 *   - All inputs must share the same attribute set. Different materials can
 *     never merge; that is a property of the renderer, not this function.
 *   - No groups, so the result is a single material. Per-building meshes are
 *     still built by the caller when identity matters (selection, sourced
 *     assets swapped in later).
 */

const DEFAULT_ATTRS = ['position', 'normal', 'uv'];

/**
 * @param {THREE.BufferGeometry[]} geometries
 * @param {{attributes?: string[]}} [opts]
 * @returns {THREE.BufferGeometry} a new, un-parented geometry
 */
export function mergeGeometries(geometries, opts = {}) {
  const attrs = opts.attributes || DEFAULT_ATTRS;
  const list = geometries.filter(Boolean);
  if (!list.length) return new THREE.BufferGeometry();

  // Verify the attribute sets agree before allocating, so a mismatch fails
  // loudly here instead of producing a silently corrupt buffer.
  for (const g of list) {
    for (const name of attrs) {
      if (!g.getAttribute(name)) {
        throw new Error(`mergeGeometries: geometry is missing attribute "${name}"`);
      }
    }
  }

  // Normalise to non-indexed: concatenating indices across geometries would
  // require re-basing every index, and de-indexing costs nothing measurable at
  // these vertex counts.
  const flat = list.map((g) => (g.index ? g.toNonIndexed() : g));

  let total = 0;
  for (const g of flat) total += g.getAttribute('position').count;

  const out = new THREE.BufferGeometry();
  for (const name of attrs) {
    const src = flat[0].getAttribute(name);
    const itemSize = src.itemSize;
    const arr = new Float32Array(total * itemSize);
    let offset = 0;
    for (const g of flat) {
      const a = g.getAttribute(name);
      arr.set(a.array.subarray(0, a.count * itemSize), offset);
      offset += a.count * itemSize;
    }
    out.setAttribute(name, new THREE.BufferAttribute(arr, itemSize));
  }

  // Free the temporaries created by toNonIndexed(); the caller still owns the
  // originals it passed in.
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] !== list[i]) flat[i].dispose();
  }

  out.computeBoundingSphere();
  out.computeBoundingBox();
  return out;
}