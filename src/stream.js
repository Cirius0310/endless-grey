import * as THREE from 'three';
import {
  CHUNK_DEFAULTS,
  assignBuildings,
  boundsOfRings,
  createChunkGrid,
  distanceToRect,
  parseChunkKey,
  unionBounds,
} from './chunks.js';
import { buildChunkMesh, createMassingMaterial } from './massing.js';
import { planDoor } from './facade.js';
import { planInterior, lobbySupport } from './interior.js';

/**
 * Chunk streaming: the city as a set of independently resident tiles.
 *
 * WHAT THIS REPLACES
 * src/block.js loads a whole asset, extrudes every footprint and merges it into
 * one mesh. That is the right shape for a *measurement* — one number, one draw
 * call, comparable across changes — and it is kept for exactly that reason. It
 * is the wrong shape for a city you walk through: the cost is O(asset), so the
 * asset can never be bigger than what you are willing to pay for up front, and
 * "endless" is out of the question.
 *
 * The streaming manager keeps the same geometry pipeline (src/massing.js, so a
 * streamed building is bit-identical to a spiked one) and changes only the
 * *unit of residence*: a chunk, not the asset.
 *
 * THE POLICY
 * Every frame, each chunk's distance to the player is measured against its
 * **content bounds** (see src/chunks.js). Chunks inside `loadRadius` are wanted;
 * chunks outside `unloadRadius` are dropped. The gap between the two is the
 * hysteresis band, and it is the whole difference between streaming and
 * thrashing: without it, walking along a chunk boundary loads and unloads the
 * same tile every few frames, which is strictly worse than never streaming.
 *
 * Two independent budgets, because they are bounded by different things:
 *   - **Builds** are CPU (extrude + merge + upload) and are capped by a
 *     per-frame *time* budget, nearest first. A teleport across the city
 *     therefore costs a few frames of slightly-long frames instead of one
 *     multi-second stall.
 *   - **Fetches** are network and are capped by concurrency. They are
 *     pipelined ahead of the build queue, so a chunk is usually already decoded
 *     by the time the player needs it.
 *
 * COLLIDERS FOLLOW RESIDENCY, NOT DATA
 * A chunk's prisms are added when its mesh is built and removed when it is
 * evicted, so the collider count is bounded by the resident set — which is the
 * point. The cost is a window, a frame or two long, where a chunk has data but
 * no collider yet; the player cannot cross 0.35 m of street in that window, and
 * `load()` settles the initial set before handing control back (main.js runs
 * `solids.escape` after it), so the window is never observable from a spawn.
 *
 * MESHES ARE DISPOSED, DECODED DATA IS CACHED (bounded)
 * Eviction frees the GPU buffer and the collider list but keeps the decoded
 * footprint records, because re-fetching a tile the player just walked out of
 * is worse than holding a few kilobytes. That cache is LRU-capped
 * (`maxCachedTiles`) so "endless" cannot mean "until the tab dies".
 */

const SCHEMA_BLOCK = 1;
const SCHEMA_TILESET = 2;

/** Collider tag prefix. solids.clearBlock(tag) is exact-match, so per-chunk. */
const TAG_PREFIX = 'chunk:';

const STATE = {
  IDLE: 'idle', // no data yet; may need a fetch
  FETCHING: 'fetching',
  READY: 'ready', // data present, mesh not built
  BUILT: 'built', // mesh + colliders live
  ERROR: 'error', // fetch or build failed; not retried automatically
};

export function createCityStream({ scene, solids, supports, material } = {}) {
  const group = new THREE.Group();
  group.name = 'city-stream';
  scene.add(group);

  const sharedMaterial = material || createMassingMaterial();

  // --- tunables -------------------------------------------------------------
  let gridSize = CHUNK_DEFAULTS.size;
  let loadRadius = CHUNK_DEFAULTS.loadRadius;
  let unloadRadius = Math.max(CHUNK_DEFAULTS.unloadRadius, CHUNK_DEFAULTS.loadRadius);
  let buildBudgetMs = CHUNK_DEFAULTS.buildBudgetMs;
  const maxFetches = CHUNK_DEFAULTS.maxFetches;
  const maxCachedTiles = 512;

  let grid = createChunkGrid(gridSize);

  // --- state ----------------------------------------------------------------
  /** @type {Map<string, object>} key -> chunk record */
  const chunks = new Map();
  const buildQueue = []; // keys in READY state that the player wants
  const inFlight = new Set(); // keys with a fetch in progress
  let settleWaiters = [];

  let info = null;
  let sourceBuildings = null; // monolithic assets keep their records (re-chunking)
  let extent = null;
  let totalBuildings = 0;
  let loadToken = 0;
  let lastBuildMs = 0;
  let totalBuildMs = 0;
  let buildCount = 0;
  const errors = [];

  const pos = { x: 0, z: 0 };

  // LRU over cached tile *data* (not meshes): insertion order == recency.
  const dataOrder = new Map();

  // --- helpers --------------------------------------------------------------

  function newChunk(key, cx, cz, extra = {}) {
    return {
      key,
      cx,
      cz,
      url: null,
      bounds: null,
      buildings: null,
      buildingCount: 0,
      state: STATE.IDLE,
      mesh: null,
      triangles: 0,
      skipped: 0,
      colliders: 0,
      buildMs: 0,
      distance: Infinity,
      ...extra,
    };
  }

  /** Touch the data LRU. Called whenever a chunk's decoded records are (re)used. */
  function touchData(c) {
    if (!c.buildings) return;
    dataOrder.delete(c.key);
    dataOrder.set(c.key, c.key);
  }

  function dirOf(url) {
    const i = String(url).lastIndexOf('/');
    return i < 0 ? '' : url.slice(0, i + 1);
  }

  function addColliders(c) {
    if (!solids || !solids.addPrism || !c.buildings) return;
    let n = 0;
    for (const b of c.buildings) {
      // Per-chunk tag: this is what lets eviction remove exactly this chunk's
      // colliders and leave hand-placed boxes (tag undefined) and the spike
      // block (tag 'block') alone.
      //
      // The door plan is the same object the facade geometry was built from
      // (src/facade.js planDoor is pure, so both halves agree): the collider
      // gets a gap where the wall gets a doorway, and enterable buildings
      // resolve two-sided so the player can stand inside.
      const tag = TAG_PREFIX + c.key;
      const door = planDoor(b);
      if (solids.addPrism(b.rings, b.height, door ? { tag, enterable: true, door } : { tag })) {
        n++;
      }
      // Step 6: enterable buildings also register their walkable surfaces
      // (slabs, lobby, treads) and the stair railings as Y-ranged invisible
      // boxes — same tag, same lifetime as the prism above.
      if (door && supports && supports.addBuilding) {
        const interior = planInterior(b, door);
        if (interior) {
          supports.addBuilding({ tag, ...interior.support });
          for (const r of interior.railings) {
            solids.addBox(
              (r.minX + r.maxX) / 2,
              (r.minZ + r.maxZ) / 2,
              r.maxX - r.minX,
              r.maxZ - r.minZ,
              0,
              { y0: r.y0, y1: r.y1, invisible: true, tag }
            );
          }
        } else {
          supports.addBuilding({ tag, ...lobbySupport(b) });
        }
      }
    }
    c.colliders = n;
  }

  function removeColliders(c) {
    // No early-out on c.colliders: railing boxes and support records ride the
    // same tag, and the removals are cheap no-ops when there is nothing to
    // remove. An eviction must leave the residency set perfectly clean.
    if (solids && solids.clearBlock) solids.clearBlock(TAG_PREFIX + c.key);
    if (supports && supports.removeByTag) supports.removeByTag(TAG_PREFIX + c.key);
    c.colliders = 0;
  }

  function buildChunk(c) {
    const t0 = performance.now();
    const { mesh, triangles, skipped } = buildChunkMesh(c.buildings, sharedMaterial);
    c.skipped += skipped;
    c.triangles = triangles;
    if (mesh) {
      mesh.name = `chunk-${c.key}`;
      group.add(mesh);
      c.mesh = mesh;
    }
    addColliders(c);
    c.state = STATE.BUILT;
    c.buildMs = performance.now() - t0;
    lastBuildMs = c.buildMs;
    totalBuildMs += c.buildMs;
    buildCount++;
  }

  function evict(c) {
    if (c.mesh) {
      group.remove(c.mesh);
      c.mesh.geometry.dispose();
      c.mesh = null;
    }
    removeColliders(c);
    c.triangles = 0;
    // Data stays (LRU-capped); the chunk goes back to READY so walking back in
    // costs a rebuild, not a round trip.
    c.state = c.buildings ? STATE.READY : STATE.IDLE;
  }

  /** Drop decoded data from the LRU-capped cache for chunks that are not needed. */
  function trimDataCache() {
    if (dataOrder.size <= maxCachedTiles) return;
    for (const key of dataOrder.keys()) {
      if (dataOrder.size <= maxCachedTiles) break;
      const c = chunks.get(key);
      if (!c || !c.buildings) continue;
      // A monolithic asset's chunks have no URL to refetch from, so their data
      // is not cache — it is the asset. Dropping it would make the chunk
      // permanently unloadable.
      if (!c.url) continue;
      if (c.state === STATE.BUILT) continue; // live mesh: keep
      if (c.distance <= loadRadius) continue; // wanted: keep
      c.buildings = null;
      c.state = STATE.IDLE;
      dataOrder.delete(key);
    }
  }

  function enqueueBuild(c) {
    if (c.state !== STATE.READY) return;
    if (buildQueue.includes(c.key)) return;
    buildQueue.push(c.key);
  }

  function fetchChunk(c, token) {
    c.state = STATE.FETCHING;
    inFlight.add(c.key);
    fetch(c.url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const tile = await res.json();
        if (token !== loadToken) return; // superseded by a newer load()
        if (!Array.isArray(tile.buildings)) throw new Error('tile has no buildings[]');
        c.buildings = tile.buildings;
        c.buildingCount = tile.buildings.length;
        // Recompute from the data rather than trusting the index: the index is
        // a hint for prioritisation, the payload is the truth.
        let b = null;
        for (const x of tile.buildings) b = unionBounds(b, boundsOfRings(x.rings));
        if (b) c.bounds = b;
        c.state = STATE.READY;
        touchData(c);
        enqueueBuild(c);
      })
      .catch((e) => {
        if (token !== loadToken) return;
        c.state = STATE.ERROR;
        errors.push(`${c.key}: ${e.message}`);
        if (errors.length > 20) errors.shift();
      })
      .finally(() => {
        inFlight.delete(c.key);
        // A finished fetch frees a slot, so pump again: without this the first
        // maxFetches tiles start and nothing ever replaces them, and the initial
        // settle hangs until it times out.
        pump();
        maybeSettle();
      });
  }

  /** True while something the player is inside still has to arrive. */
  function outstanding() {
    let n = inFlight.size;
    for (const key of buildQueue) {
      const c = chunks.get(key);
      if (c && c.state === STATE.READY) n++;
    }
    for (const c of chunks.values()) {
      if (c.state === STATE.IDLE && c.distance <= loadRadius) n++;
    }
    return n;
  }

  function maybeSettle() {
    if (outstanding() > 0) return;
    const waiters = settleWaiters;
    settleWaiters = [];
    for (const w of waiters) w();
  }

  function whenSettled(timeoutMs = 20000) {
    if (outstanding() === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      settleWaiters.push(done);
    });
  }

  /**
   * Start whatever the wanted set is still missing: builds for chunks whose data
   * has arrived, fetches for chunks whose data has not.
   *
   * Called both per frame and from a fetch's completion handler — the second
   * call is what keeps the fetch pipeline full when more tiles are wanted than
   * maxFetches.
   */
  function pump() {
    let slots = maxFetches - fetchesInFlight();
    for (const c of chunks.values()) {
      if (c.distance > loadRadius) continue;
      if (c.state === STATE.READY) {
        enqueueBuild(c);
      } else if (c.state === STATE.IDLE && !inFlight.has(c.key) && slots > 0 && c.url) {
        fetchChunk(c, loadToken);
        slots--;
      }
    }
  }

  function latticeRect(c) {
    return grid.rectOf(c.cx, c.cz);
  }

  function fetchesInFlight() {
    let n = 0;
    for (const c of chunks.values()) if (c.state === STATE.FETCHING) n++;
    return n;
  }

  /** Recompute distances and evict; the enqueue half lives in pump(). */
  function refreshResidency() {
    for (const c of chunks.values()) {
      c.distance = distanceToRect(pos.x, pos.z, c.bounds || latticeRect(c));
    }
    for (const c of chunks.values()) {
      if (c.state === STATE.BUILT && c.distance > unloadRadius) evict(c);
    }
    pump();
  }

  /** Service the build queue nearest-first, inside the per-frame time budget. */
  function serviceBuilds() {
    if (!buildQueue.length) return;
    // Nearest first, so the frame budget is always spent on what the player can
    // see. The queue is short (tens), so an O(n log n) sort per frame is free.
    buildQueue.sort(
      (a, b) => (chunks.get(a)?.distance ?? Infinity) - (chunks.get(b)?.distance ?? Infinity)
    );

    const t0 = performance.now();
    while (buildQueue.length) {
      const key = buildQueue.shift();
      const c = chunks.get(key);
      if (!c || c.state !== STATE.READY) continue;
      buildChunk(c);
      // Always at least one chunk per frame; stop once the budget is spent and
      // leave the rest for the next frame.
      if (performance.now() - t0 >= buildBudgetMs) break;
    }
    trimDataCache();
  }

  // --- loading --------------------------------------------------------------

  function clear() {
    for (const c of chunks.values()) evict(c);
    chunks.clear();
    buildQueue.length = 0;
    inFlight.clear();
    dataOrder.clear();
    errors.length = 0;
    extent = null;
    totalBuildings = 0;
    sourceBuildings = null;
    info = null;
    lastBuildMs = 0;
    totalBuildMs = 0;
    buildCount = 0;
  }

  function finishExtent() {
    extent = null;
    for (const c of chunks.values()) extent = unionBounds(extent, c.bounds);
  }

  /**
   * Load a city. Accepts either document shape:
   *   - schema 1: one monolithic asset, chunked in memory at load time;
   *   - schema 2 tileset: an index plus per-tile files, fetched lazily.
   *
   * `at` is where residency is evaluated first (default: the world origin).
   * Resolves once everything the player can see is built, so callers can hand
   * control back to a world that is not half-empty.
   */
  async function load(url, at = { x: 0, z: 0 }) {
    const token = ++loadToken;
    clear();

    const res = await fetch(url);
    if (!res.ok) throw new Error(`stream: HTTP ${res.status} for ${url}`);
    const doc = await res.json();
    if (token !== loadToken) return null; // superseded

    pos.x = at.x || 0;
    pos.z = at.z || 0;

    if (doc.schema === SCHEMA_TILESET && doc.kind === 'tileset') {
      setupTileset(doc, url);
    } else if (doc.schema === SCHEMA_BLOCK || doc.schema === SCHEMA_TILESET) {
      setupMonolithic(doc, url);
    } else {
      throw new Error(
        `stream: schema ${doc.schema}/${doc.kind || 'block'} unsupported ` +
          `(this build reads ${SCHEMA_BLOCK} and ${SCHEMA_TILESET}). Re-run scripts/fetch-block.js.`
      );
    }

    refreshResidency();
    await whenSettled();
    // api.stats(), not stats(): the latter is a method on the returned object,
    // not a name in this closure, so a bare call is a ReferenceError that
    // rejects the load *after* the city is already resident.
    return api.stats();
  }

  function setupMonolithic(doc, url) {
    if (!Array.isArray(doc.buildings)) throw new Error('block asset has no buildings[]');
    sourceBuildings = doc.buildings;
    grid = createChunkGrid(gridSize);
    totalBuildings = doc.buildings.length;

    const assigned = assignBuildings(doc.buildings, grid);
    for (const [key, a] of assigned) {
      chunks.set(
        key,
        newChunk(key, a.cx, a.cz, {
          bounds: a.bounds,
          buildings: a.buildings,
          buildingCount: a.buildings.length,
          state: STATE.READY,
        })
      );
      touchData(chunks.get(key));
    }

    info = {
      url,
      kind: 'block',
      schema: doc.schema,
      buildings: totalBuildings,
      holes: doc.stats ? doc.stats.holes : 0,
      tallest: doc.stats ? doc.stats.tallest : 0,
      origin: doc.meta ? doc.meta.origin : null,
    };
    finishExtent();
  }

  function setupTileset(doc, url) {
    const tiles = Array.isArray(doc.tiles) ? doc.tiles : [];
    const size = doc.grid && Number(doc.grid.size);
    if (Number.isFinite(size) && size > 0 && size !== gridSize) {
      // The offline split and the runtime must agree on chunk size, or a tile's
      // contents do not line up with the lattice it is indexed by. Data wins.
      console.warn(
        `[stream] tileset grid size ${size} m overrides the configured ${gridSize} m`
      );
      gridSize = size;
    }
    grid = createChunkGrid(gridSize);

    const base = dirOf(url);
    totalBuildings = 0;
    for (const t of tiles) {
      const n = Number(t.buildings) || 0;
      totalBuildings += n;
      if (!n) continue; // empty tile: nothing to draw, nothing to collide with
      const key = `${t.cx},${t.cz}`;
      const parsed = parseChunkKey(key);
      if (!parsed) continue;
      chunks.set(
        key,
        newChunk(key, parsed.cx, parsed.cz, {
          url: base + t.url,
          buildingCount: n,
          bounds: t.bounds || grid.rectOf(parsed.cx, parsed.cz),
        })
      );
    }

    info = {
      url,
      kind: 'tileset',
      schema: doc.schema,
      buildings: totalBuildings,
      tiles: tiles.length,
      tallest: doc.stats ? doc.stats.tallest : 0,
      origin: doc.meta ? doc.meta.origin : null,
    };
    finishExtent();
  }

  /**
   * Re-partition a monolithic asset at a different chunk size. A tileset's grid
   * is fixed by the asset it was split with, so this refuses rather than
   * silently producing a lattice that does not match the tiles.
   */
  function setGridSize(n) {
    const v = Math.max(16, Math.min(2048, Math.round(Number(n))));
    if (!Number.isFinite(v)) return gridSize;
    if (info && info.kind === 'tileset') {
      throw new Error("setGridSize: a tileset's grid size is fixed by the asset");
    }
    gridSize = v;
    if (!sourceBuildings) {
      grid = createChunkGrid(v);
      return gridSize;
    }
    // clear() wipes sourceBuildings and info, so both have to be lifted out
    // before it runs or the re-chunk has nothing to re-chunk.
    const buildings = sourceBuildings;
    const prev = info;
    clear();
    setupMonolithic({ buildings, stats: prev }, prev ? prev.url : '');
    refreshResidency();
    return gridSize;
  }

  // --- public api -----------------------------------------------------------

  const api = {
    group,
    material: sharedMaterial,

    get loaded() {
      return info !== null;
    },
    get info() {
      return info;
    },
    get extent() {
      return extent;
    },
    get gridSize() {
      return gridSize;
    },
    get loadRadius() {
      return loadRadius;
    },
    get unloadRadius() {
      return unloadRadius;
    },
    get buildBudgetMs() {
      return buildBudgetMs;
    },

    load,
    clear,
    setGridSize,
    whenSettled,

    setLoadRadius(m) {
      const v = Number(m);
      if (!Number.isFinite(v) || v <= 0) return loadRadius;
      loadRadius = v;
      unloadRadius = Math.max(unloadRadius, loadRadius);
      return loadRadius;
    },

    setUnloadRadius(m) {
      const v = Number(m);
      if (!Number.isFinite(v) || v <= 0) return unloadRadius;
      unloadRadius = Math.max(v, loadRadius);
      return unloadRadius;
    },

    setBuildBudget(ms) {
      const v = Number(ms);
      if (!Number.isFinite(v) || v <= 0) return buildBudgetMs;
      buildBudgetMs = Math.min(v, 32);
      return buildBudgetMs;
    },

    /** Per frame. `pos` is the player's position; dt is unused but kept for symmetry. */
    update(playerPos) {
      if (!info) return;
      pos.x = playerPos.x;
      pos.z = playerPos.z;
      refreshResidency();
      serviceBuilds();
      maybeSettle();
    },

    /** Force every wanted chunk to be built now, ignoring the time budget. */
    flush() {
      if (!info) return;
      refreshResidency();
      let guard = 0;
      while (buildQueue.length && guard++ < 4096) {
        const key = buildQueue.shift();
        const c = chunks.get(key);
        if (c && c.state === STATE.READY) buildChunk(c);
      }
      trimDataCache();
    },

    stats() {
      let built = 0;
      let ready = 0;
      let fetching = 0;
      let idle = 0;
      let errored = 0;
      let buildingsResident = 0;
      let triangles = 0;
      let colliders = 0;
      let skipped = 0;
      let meshes = 0;

      for (const c of chunks.values()) {
        if (c.state === STATE.BUILT) {
          built++;
          buildingsResident += c.buildingCount;
          triangles += c.triangles;
          colliders += c.colliders;
          skipped += c.skipped;
          if (c.mesh) meshes++;
        } else if (c.state === STATE.READY) ready++;
        else if (c.state === STATE.FETCHING) fetching++;
        else if (c.state === STATE.ERROR) errored++;
        else idle++;
      }

      return {
        loaded: info !== null,
        url: info ? info.url : null,
        kind: info ? info.kind : null,
        gridSize,
        loadRadius,
        unloadRadius,
        buildBudgetMs,
        chunksTotal: chunks.size,
        chunksBuilt: built,
        chunksReady: ready,
        chunksFetching: fetching,
        chunksIdle: idle,
        chunksErrored: errored,
        drawCalls: meshes,
        buildingsTotal: totalBuildings,
        buildingsResident,
        buildingsSkipped: skipped,
        triangles: Math.round(triangles),
        colliders,
        dataCached: dataOrder.size,
        dataCacheLimit: maxCachedTiles,
        builds: buildCount,
        lastBuildMs: Number(lastBuildMs.toFixed(2)),
        totalBuildMs: Number(totalBuildMs.toFixed(1)),
        extent,
        errors: errors.slice(),
      };
    },

    /** Resident chunk keys, nearest first. Used by the console and the tests. */
    resident() {
      const out = [];
      for (const c of chunks.values()) {
        if (c.state !== STATE.BUILT) continue;
        out.push({
          key: c.key,
          buildings: c.buildingCount,
          triangles: Math.round(c.triangles),
          colliders: c.colliders,
          distance: Number(c.distance.toFixed(1)),
          buildMs: Number(c.buildMs.toFixed(2)),
        });
      }
      out.sort((a, b) => a.distance - b.distance);
      return out;
    },
  };

  return api;
}