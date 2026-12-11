import * as THREE from 'three';

/**
 * Minimal geometry merge.
 *
 * WHY THIS IS STILL HAND-ROLLED. It started as a necessity — `vendor/` held
 * only `three.module.js` and `three.core.js`, so there was no
 * `BufferGeometryUtils.mergeGeometries` in the tree to reach. That premise is
 * gone twice over: step 11's GLTFLoader vendoring brought
 * `three/addons/utils/BufferGeometryUtils.js` with it (that addon exports a
 * `mergeGeometries` of its own), and step 12 repointed the import map at the
 * WebGPU bundles `three.webgpu.js` + `three.tsl.js` — `three.module.js` is now
 * unused but still on disk. So the addon is available; this file stays because
 * the pipeline wants a different contract, not because the alternative is
 * missing:
 *   - it takes the attribute list the caller needs (`MERGE_ATTRS` in
 *     src/massing.js is `position, normal, color, emis`) and throws naming the
 *     attribute a geometry is missing. The addon keys off whatever set
 *     `geometries[0]` carries and otherwise logs and returns `null`, which a
 *     chunk build would have to check for — a `null` here is a building that
 *     silently stops existing, and a buffer that lost `emis` would merge fine
 *     and then read as zero emissive.
 *   - it always de-indexes, so an indexed and a non-indexed input merge
 *     together; the addon refuses that combination outright.
 *   - it disposes the temporaries its own `toNonIndexed()` calls made.
 * Coverage is exactly what the city pipeline needs — same-attribute,
 * non-indexed-or-indexed geometries merged into one buffer — in about forty
 * lines.
 *
 * THE ACTUAL POINT OF MERGING
 * A 624 × 492 m block of 145 extruded buildings is 145 meshes and 145 draw
 * calls if left alone. Merged into one buffer per chunk it is one mesh and one
 * draw call, and one draw call per resident chunk is the number the whole
 * streaming/LOD budget is judged against. That is the measurement it exists
 * for, so it lives here rather than being assumed.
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