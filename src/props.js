import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Sourced props: the first code path in this project that loads a model file.
 *
 * WHAT THIS IS AND IS NOT
 * Step 11's loader, not the dressing. It answers "can a .glb get into the
 * scene, at a size that means something, standing on the ground, and blocking
 * the player" — and reports what that cost. Placing props along a street is
 * the next step and deliberately not here: nothing in this file knows what a
 * sidewalk is.
 *
 * WHY THE SCALE IS PER FAMILY AND NOT ONE CONSTANT
 * scripts/fetch-assets.js records that none of the packs is metric. Measuring
 * the POSITION accessors of every file (scripts/measure-props.js) says the
 * situation is worse than "not metric" — the packs are internally consistent
 * but mutually unrelated, and within a pack the outliers disagree:
 *
 *   kenney   cone 0.094, dumpster 0.251 tall / 0.377 wide, street lamp 0.675
 *            A real cone is ~0.47 m, a dumpster ~1.25 x 1.9 m: all three land
 *            on x5.0. The lamp wants x12.6 (8.5 m / 0.675) — 2.5x the factor
 *            that makes the other three right.
 *   kit-cidade  hydrant 0.325, bench 0.720 long, bin 0.500 tall
 *            Against 0.7 m / 1.5 m / 1.0 m those cluster on x2.2. Its own
 *            README is explicit that props use a "toy" scale matched to the
 *            2x2-unit lots, so the spread is the pack's design, not a defect.
 *
 * So a single metres-per-unit is not merely imprecise, it is wrong by up to
 * 2.5x for whatever it was not fitted to. The defaults below are the measured
 * cluster for each family; SCALE_OVERRIDES carries the models that are not in
 * it, each with the number it was fitted to. A prop with no entry and no
 * override loads at its family default and is simply the wrong size — which is
 * why placement has to pass a scale when it cares.
 *
 * WHAT THE DEFAULTS PRODUCE, MEASURED THROUGH THIS LOADER
 *   cone 0.47 m, dumpster 1.38 x 1.85 m, hydrant 0.72 m, bench 1.58 m — all
 *   within a hand's width of the real object, so the two clusters hold.
 *   kit-cidade's *vehicles* do not: `carro` at the x2.2 default comes out
 *   2.03 m long, less than half a real car, because the pack scales vehicles
 *   down against its lots rather than against the furniture. Every vehicle in
 *   that pack wants roughly x4.9 and has no override yet — recorded here so
 *   the dressing step is not the first to notice. The loader's answer is that
 *   it reports the size it produced; it does not silently guess.
 *
 * WHY SEATING IS NOT OPTIONAL
 * 52 of the 305 files have a bounding box that starts below y = 0 (mean depth
 * 0.17 units), because they were authored to be dropped into terrain rather
 * than to sit on a plane. Placed raw, those sink into the street. Every prop is
 * therefore lifted by its own measured -min.y after scaling, which is also what
 * makes a scaled prop land correctly: the offset is taken in world units, so it
 * absorbs the scale instead of fighting it.
 *
 * WHY A PROP IS ITS OWN DRAW CALL
 * src/merge.js merges same-material geometry into one buffer, and a sourced
 * prop brings its own texture and its own MeshStandardMaterial — it can never
 * join the city's single Lambert buffer. That is the accepted cost of sourced
 * assets, and the reason the draw-call ceiling was removed from the ui group:
 * it was measuring the scene, not the pipeline. Cost is reported, not asserted.
 */

/**
 * Measured metres-per-file-unit per pack family. Derived in the header; these
 * are the clusters three or more objects agree on, not a fitted single model.
 */
export const PACK_SCALE = {
  'kenney-roads': 5.0,
  'kenney-commercial': 5.0,
  'kenney-suburban': 5.0,
  'kit-cidade': 2.2,
};

/**
 * Models that are not in their family's cluster, as { path-substring: scale }.
 * Fitted to one real-world dimension each, with that dimension in the comment —
 * a scale with no number behind it is a guess with a decimal point.
 */
export const SCALE_OVERRIDES = {
  // Street lamps are 7-9 m; at the kenney x5.0 default this 0.675-unit lamp
  // would stand 3.4 m tall, about a doorway. 8.5 / 0.675 = 12.6.
  'light-curved': 12.6,
  'light-square': 12.6,
};

/** Default family for a path that names no known pack. */
const DEFAULT_SCALE = 1;

function scaleFor(url, explicit) {
  if (explicit != null) return explicit;
  for (const key in SCALE_OVERRIDES) {
    if (url.includes(key)) return SCALE_OVERRIDES[key];
  }
  for (const pack in PACK_SCALE) {
    if (url.includes(pack)) return PACK_SCALE[pack];
  }
  return DEFAULT_SCALE;
}

export function createProps({ scene, solids }) {
  const group = new THREE.Group();
  group.name = 'props';
  scene.add(group);

  // One loader, and one parse per URL: the same model placed ten times must not
  // be fetched or decoded ten times. Clones share geometry and material with the
  // cached original — Mesh.copy assigns `source.geometry` and `source.material`
  // by reference rather than copying them — so a hundred cones cost one decode
  // and one upload.
  //
  // That sharing is also the whole ownership question. A placed prop holds no
  // copy of any buffer, so disposing one would blank every other instance of the
  // URL: per-instance disposal is a use-after-free, not a cleanup. The cache
  // entry is therefore the only owner, `refs` counts the placements keeping it
  // alive, and it is torn down when the last one leaves — the only moment at
  // which freeing the decode cannot take the scene down with it.
  const loader = new GLTFLoader();
  /** @type {Map<string, {url: string, refs: number, root: ?THREE.Object3D, parsed: Promise}>} */
  const cache = new Map();
  /** Cumulative count of what disposal has handed back; tests read it as a delta. */
  const freed = { geometries: 0, materials: 0, textures: 0 };

  /** @type {{root: THREE.Object3D, tag: string, url: string, scale: number, triangles: number, entry: object}[]} */
  const placed = [];
  let info = null;

  /** Decode once, keep the parsed scene as the clone source. */
  function template(url) {
    const held = cache.get(url);
    if (held) return held;
    const entry = { url, refs: 0, root: null, parsed: null };
    cache.set(url, entry);
    entry.parsed = loader
      .loadAsync(url)
      .then(
        (gltf) => {
          const root = gltf.scene;
          entry.root = root;
          let triangles = 0;
          root.traverse((o) => {
            if (!o.isMesh) return;
            o.castShadow = true;
            // Props receive their own shadows: a lamp post under a tree should
            // be shaded by it. Inert until a shadow pass exists (the header of
            // src/lighting.js), kept as the receiver wiring it will read.
            o.receiveShadow = true;
            const g = o.geometry;
            triangles += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
          });
          return { root, triangles };
        },
        (err) => {
          cache.delete(url); // a failed decode must not poison the cache
          throw new Error(`props: ${url} — ${err && err.message ? err.message : err}`);
        }
      );
    return entry;
  }

  /**
   * Free the decode one cache entry owns. Only reached at refs === 0.
   *
   * Texture channels are found by scanning each material's own properties
   * instead of naming them, so a channel this loader has never heard of
   * (aoMap, emissiveMap, lightMap, …) is released along with `map`. A material
   * shared by two meshes in one file is disposed once.
   */
  function disposeTemplate(root) {
    const seen = new Set();
    root.traverse((o) => {
      if (!o.isMesh) return;
      if (o.geometry) {
        o.geometry.dispose();
        freed.geometries++;
      }
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        if (!m || seen.has(m)) continue;
        seen.add(m);
        for (const k in m) {
          const v = m[k];
          if (v && v.isTexture) {
            v.dispose();
            freed.textures++;
          }
        }
        m.dispose();
        freed.materials++;
      }
    });
  }

  /** Give back one placement's share of its URL's decode. */
  function dropRef(entry) {
    if (--entry.refs > 0) return;
    const root = entry.root;
    cache.delete(entry.url);
    entry.root = null;
    if (root) disposeTemplate(root);
  }

  const api = {
    get info() {
      return info;
    },

    get count() {
      return placed.length;
    },

    /**
     * Parse-cache accounting. `urls` is what is held and what a clear should
     * drive to zero; `released` is what disposal has handed back so far, read
     * as a delta by a caller that wants to know the buffers actually went.
     */
    get cacheStats() {
      return { urls: cache.size, released: { ...freed } };
    },

    /**
     * Place one model.
     *
     * @param {string} url  path to a .glb, relative to the site root
     * @param {object} opts
     *   x, z      world placement in metres (src/geo.js frame: 1 unit = 1 m)
     *   yaw       radians; 0 faces -Z (north), matching the world frame
     *   scale     metres per file unit; defaults to the measured pack cluster
     *   tag       lifetime label for clearByTag (default 'props')
     *   collide   register an XZ box collider (default true)
     * @returns {Promise<object>} the placed record's measured info
     */
    async load(url, opts = {}) {
      const entry = template(url);
      const { root: src, triangles } = await entry.parsed;
      const scale = scaleFor(url, opts.scale);
      const tag = opts.tag || 'props';

      // Scale on the wrapper, then measure the wrapper: the box comes back in
      // world units whatever the file's own node hierarchy looks like, so the
      // seating offset below cannot be fooled by a nested transform.
      const root = new THREE.Group();
      root.add(src.clone(true));
      root.scale.setScalar(scale);
      root.rotation.y = opts.yaw || 0;
      root.position.set(opts.x || 0, 0, opts.z || 0);
      root.updateMatrixWorld(true);

      const box = new THREE.Box3().setFromObject(root);
      // Seat on the ground: lift by however far the geometry starts below y=0.
      root.position.y = -box.min.y;
      root.updateMatrixWorld(true);

      const w = box.max.x - box.min.x;
      const d = box.max.z - box.min.z;
      const h = box.max.y - box.min.y;

      if (opts.collide !== false && solids) {
        // Invisible: the model is the visual, and a debug box around a cone
        // would be both visible and wrong. Sized to the measured footprint, so
        // the collider is as tight as the geometry allows.
        solids.addBox(opts.x || 0, opts.z || 0, w, d, h, { invisible: true, tag });
      }

      // The ref is taken here rather than in template() because everything
      // above the await is shared: a load that has not landed yet owns nothing,
      // and one that has landed always reaches this line — there is no await
      // between here and the push, so a clear cannot slip in between them.
      entry.refs++;
      group.add(root);
      placed.push({ root, tag, url, scale, triangles, entry });

      info = {
        placed: placed.length,
        url,
        scale,
        // Measured, in metres — the numbers a placement decision is made on.
        size: { w: +w.toFixed(3), d: +d.toFixed(3), h: +h.toFixed(3) },
        triangles,
        drawCalls: placed.length,
      };
      return info;
    },

    /**
     * Drop every prop with a tag (or all of them). Colliders go through
     * solids.clearBlock(tag) — the same tagged lifetime the block and chunk
     * loaders use, so a prop's collider can never outlive its mesh — and the
     * decode goes through dropRef, so its geometry and textures cannot outlive
     * the last mesh either. Detaching an Object3D frees no VRAM.
     */
    clearByTag(tag) {
      const tags = new Set();
      for (let i = placed.length - 1; i >= 0; i--) {
        const p = placed[i];
        if (tag != null && p.tag !== tag) continue;
        group.remove(p.root);
        tags.add(p.tag);
        placed.splice(i, 1);
        dropRef(p.entry);
      }
      if (tag == null) {
        // Untagged clear: every tag in play goes, and the whole registry with it.
        for (const t of tags) if (solids && solids.clearBlock) solids.clearBlock(t);
        info = null;
      } else if (solids && solids.clearBlock) {
        solids.clearBlock(tag);
      }
    },

    clear() {
      api.clearByTag(null);
    },
  };

  return api;
}