import * as THREE from 'three';

/**
 * Ray-traced sun visibility and ambient occlusion (step 13a).
 *
 * WHAT THIS IS
 * One compute dispatch per frame writes a screen-space mask — R = the fraction
 * of the sun's disc that sees this texel, G = the fraction of the hemisphere
 * that is unoccluded inside `AO_RADIUS` — by tracing rays against a BVH built on
 * the CPU over the geometry that is resident right now. Step 13b reads it:
 * src/tracedmask.js samples it per fragment by screenUV and scales the sun and
 * fill terms of the ground and massing materials by R and G. What lands here is
 * the pass, its lifecycle against the streaming layer, its counters, and the
 * readback the tests measure.
 *
 * WHAT IS TRACED, AND WHAT IS NOT
 * Four sources feed the acceleration structure: the ground quad (src/world.js,
 * rewritten in place as the player walks), the hand-placed solid casters
 * (src/solids.js `casters`), the chunk meshes the streaming layer has resident
 * (`stream.group.children`), and the merged massing mesh the spike block loader
 * puts in the scene (`block.mesh`, one mesh over all 145 footprints of
 * assets/blocks/midtown.json). The fourth is the one that was missing: the
 * block path merges to a single mesh that is in no chunk group, so diffing the
 * stream group's children alone left every spiked building out of the traced
 * set — the buildings cast nothing and the street stayed sunlit under them.
 * Props are NOT traced, before 13b or in it: a GLB instance is in none of those
 * four lists — it belongs to src/props.js and is never added to `solids`, to the
 * stream group or to the block — so a prop neither blocks the sun nor occludes
 * ambient light, and src/tracedmask.js leaves the prop material unmodulated to
 * match: a prop is lit as if nothing existed, in shadow or out. Modulating it
 * against a mask that never traced it would be worse in both directions — a car
 * in open sun with a shadowed facade behind it would darken, and the car's own
 * shadow on the street would never appear — so the gap stays visible and closing
 * it means putting props in one of the four lists above, not sampling harder.
 *
 * WHY RAW WGSL AND NOT TSL
 * `computeAsync` is not usable on this renderer: it threw `RangeError` out of
 * `GPUDevice.createBuffer` with `mappedAtCreation` set on the descriptor. So the
 * pipeline is built straight on `renderer.backend.device` — createShaderModule /
 * createComputePipeline / createBindGroupLayout — and submitted on the same
 * queue as the frame, in a command encoder of its own. A queue is FIFO, so
 * submitting before `renderer.render()` in the same frame puts this frame's
 * mask ahead of the frame's draws and behind the previous frame's.
 *
 * WHY THE BVH IS THE LOAD-BEARING HALF
 * Brute-force Möller–Trumbore over 262144 rays measured 0.30 / 4.58 / 19.64 ms
 * at T = 256 / 4096 / 16384 on the RTX 4080 SUPER (~7.7 TFLOP/s) — that figure
 * is historical, taken before the Midtown tileset was finalised, and it is a
 * property of the tracer rather than of the city. What the city contributes is
 * the ray count: a 1280×720 mask is 921600 primary rays plus four sun and eight
 * AO rays each, traced against 2,030,928 triangles (the measured resident set,
 * the same number the MASK_CAP block below quotes), so the ray×triangle pair
 * count is what 19.64 ms is paying for. Cutting it to a few dozen node visits
 * per ray is the whole point; the BVH is not an optimisation of the pass, it is
 * what makes the pass affordable.
 *
 * THE MASK CONVENTION (rgba8, one texel per pixel)
 *   hit — (visibility, ao, 0, 255)
 *   sky — (1, 1, 0, 0)
 * Alpha is the "is there a surface here" flag: it is what separates "traced a
 * ground texel that happens to be lit" from "traced nothing". The step-13b
 * composite does not read it — sky texels carry R = G = 1 (the store above
 * writes (1, 1, 0, 0)), so they modulate nothing on their own and no matte is
 * needed for them — and it stays for whatever later wants one. Row 0 is the
 * TOP of the image (NDC y = +1),
 * which is how the readback is laid out, so a world point projected with
 * `vector.project(camera)` lands at `py = (0.5 - ndc.y * 0.5) * maskHeight`.
 *
 * WHY ONE ARENA AND NOT A BUFFER PER CHUNK
 * WebGPU cannot index a bind group — WGSL has no way to ask which group a
 * binding came from — so "one buffer pair per resident chunk, picked by the
 * shader" is not expressible, and a layout with 64 storage bindings would need
 * 64 declared bindings the shader could only reach with 64 branches per ray. So
 * every resident subtree lives in ONE pair of storage buffers and the top level
 * addresses them by node offset. Slots are stable: a chunk keeps its offset
 * until it is evicted, and its space then goes on a free list for the next
 * chunk to reuse. That is what makes a residency change cost one writeBuffer of
 * the new chunk plus a rewrite of the root list, instead of a re-upload of the
 * whole city. Growing the arena is a GPU-side copyBufferToBuffer at double the
 * size, so no existing offset moves and no CPU mirror of the subtrees exists.
 */

/** Triangles per leaf. Balanced median split: depth ~log2(T/8), ~50 node visits. */
const LEAF_SIZE = 8;

/**
 * Sun disc half-angle, rad. The sun subtends 0.533° from Earth, so its angular
 * RADIUS is 0.266° = 0.00465 rad. A point light gives every surface the same
 * hard edge; this is the difference between a shadow with a penumbra and one
 * without, and it is why the sun sample is a cone and not a direction. A
 * per-frame uniform element (uniformData[19]) rather than a shader constant, so
 * a wide-disc debug view can change it at runtime without recompiling the
 * pipeline — the console knob that was to drive it did not land in step 13b.
 */
const SUN_DISC_RAD = 0.00465;

/**
 * AO reach, m. One metre is about a doorway: it darkens the crease where a wall
 * meets the ground and the floor of a street canyon, and leaves a facade's own
 * flat wall at 1.0 because nothing is within a metre of it.
 */
const AO_RADIUS = 1.0;

const SUN_SAMPLES = 4;
const AO_SAMPLES = 8;

/**
 * Shadow-ray origin offset, m. The shadow ray starts on the surface it came
 * from, so it has to be pushed off that surface by more than the precision of
 * the coordinates it is measured in, and by less than a pixel — otherwise the
 * surface shadows itself (acne) or the contact shadow detaches (peter-panning).
 *
 * The pixel end of that window is set by the mask's resolution, and the mask is
 * not a fixed size: MASK_CAP is an area (640×360 = 230400 texels) and
 * `maskSizeFor` scales it by the viewport's aspect, so the row count moves with
 * the window. At the cap's own 16:9 shape the mask is 360 rows, and the vertical
 * footprint of one texel at the nearest depth the mask is judged at (10 m, with
 * a 75° vertical FOV, half-angle 37.5°) is
 *
 *     2 · 10 · tan(37.5°) / 360 = 42.6 mm
 *
 * so EPS = 10 mm is 0.23 of a texel there — sub-pixel by 4.3×, which is the
 * margin a self-intersecting float comparison needs. On the suite's 800×600
 * viewport the cap scales to 554×415 and the footprint is 37.0 mm, i.e. 0.27 of
 * a texel; a squarer window shrinks the footprint and a wider one grows it, and
 * EPS stays inside the texel across the whole range the cap allows.
 *
 * The float end: world coordinates here reach 2000 m (the ground quad's
 * half-size), where an f32 step is 2000·2⁻²³ ≈ 2.4e-4 m. EPS is 42× that, so
 * the offset clears the noise the 4000 m quad is authored at by a wide margin
 * while still being 1 cm — small next to the 2 m doorway whose crease the AO
 * radius is meant to darken, which is what keeps a contact shadow attached.
 */
const EPS = 0.01;

/**
 * Sun rays stop at 5 km. That is past the 380 m fog and past the ground quad's
 * 2000 m half-size, so anything beyond is sky, and a cap keeps a nearly
 * horizontal ray from walking the whole acceleration structure to find out.
 */
const SUN_FAR = 5000;

/**
 * Traversal stack, entries. The descent defers the farther child instead of
 * pushing both, so the stack holds one entry per tree level rather than one per
 * frontier node, and the top-level chunk list is walked one root at a time
 * rather than seeded — so 32 is depth with room. The room is measured, not
 * spare: the deepest city subtree asked for ~13.5 entries, and 32 is ~2.4×
 * that. The bound is chosen against tree depth, not against a workgroup limit
 * — this array is function-scope and lives per invocation, while
 * `maxComputeWorkgroupStorageSize` governs `var<workgroup>`, which it is not —
 * and the headroom is load-bearing because overflow is silent: at `sp ==
 * STACK` trace() drops the deferred sibling instead of pushing it, so a deeper
 * tree would lose that subtree's hits with no error anywhere.
 */
const STACK_DEPTH = 32;

/**
 * Trace budget, texels. The mask wants to run at CSS resolution, and this is
 * the ceiling on that: at device pixel ratio 2 a 4K display is 36 M texels,
 * 156× what this cap allows, and no dispatch may cost more than the frame it is
 * submitted in. So the cap is a frame-budget number wearing a texel-budget
 * disguise — it bounds the dispatch, and the resolution follows from it.
 *
 * The numbers behind 640×360, measured on the RTX 4080 SUPER with the full
 * Midtown set resident (51 chunks, 2.03 M tris) and the render loop stopped so
 * the queue holds nothing but this pass: 1280×720 costs 30.7-32.4 ms per
 * dispatch, 640×360 costs 12.8-13.7 ms, 320×180 costs 10.6 ms — against 0.5 ms
 * for the frame's own draws. 1280×720 is nearly twice the 16.7 ms 60 fps budget
 * on its own, before anything else is drawn. Step 13b turned this from an
 * interim measurement into a live trade: the mask buys visible pixels now
 * (src/tracedmask.js samples it per fragment), so 640×360 is not a placeholder
 * that "cannot be spending the frame" — it is the highest of the three that
 * fits at all, at 77-82% of the budget, and the traced picture is what that
 * fraction buys.
 *
 * Raising it later is a measurement, not a guess, and the shape of the curve is
 * the reason: 16× the texels cost 2.9× the time (10.6 → 30.7 ms from 320×180 to
 * 1280×720), so the cost is walking the 2 M-triangle BVH, not launching rays —
 * halving the mask halves the rays but not the memory they pull. A mask that
 * feeds the materials at full resolution therefore has to be re-measured
 * against the budget with the city resident, not scaled up from this number.
 */
const MASK_CAP = 640 * 360;

/** Awaited-GPU samples: every 30th dispatch, twice a second at 60 fps. */
const SAMPLE_EVERY = 30;

/**
 * Compaction threshold: live bytes over held bytes, tested PER ARENA and read as
 * the worse of the two (see liveFraction). See compact() for the measurement
 * behind it: the arenas ratchet with allocation history, and 231.8 MB of triBuf
 * against 102 MB of live soup is the shape that ratchet takes.
 */
const COMPACT_AT = 0.5;

/**
 * Smallest arena worth compacting, bytes. Below this the readback that the node
 * payload needs costs more in hitch than the fragmentation it removes — the
 * whole node arena is copied into a staging buffer, mapped, patched and written
 * back — so a page that has only ever held a few boxes keeps its waste.
 */
const COMPACT_MIN_BYTES = 4 * 1024 * 1024;

/**
 * Node layout: six f32 for the box, four u32 for the children and the payload.
 * NODE_SLOTS is the stride in ELEMENTS of either view over the one 40-byte
 * record — not NODE_FLOATS, which is only how many of them are floats. Writing
 * the box at `node * NODE_FLOATS` puts it 16 bytes short of where the shader
 * reads it, and a node whose box is another node's children is a traversal that
 * never terminates.
 */
const NODE_FLOATS = 6;
const NODE_U32 = 4;
const NODE_SLOTS = NODE_FLOATS + NODE_U32; // 10 elements per node, either view
const NODE_BYTES = NODE_SLOTS * 4; // 40

const IDENTITY = new THREE.Matrix4();

const WGSL = /* wgsl */ `
const EPS: f32 = ${EPS.toFixed(4)};
const T_MIN: f32 = 0.0001;   // below the float resolution of a 2000 m coordinate
const SUN_FAR: f32 = ${SUN_FAR.toFixed(1)};
const SUN_SAMPLES: u32 = ${SUN_SAMPLES}u;
const AO_SAMPLES: u32 = ${AO_SAMPLES}u;
const STACK: u32 = ${STACK_DEPTH}u;
const TAU: f32 = 6.283185307179586;

// One 112-byte uniform, written once per frame. Every field is a mat4 or a
// vec4 on purpose: WGSL gives vec3 a 16-byte alignment with a 12-byte size, so
// a bare vec3 in a struct is silently padded and the CPU side has to agree.
// The two scalars at the end end at byte 108 and the struct still rounds up to
// 112, because a mat4 member sets the struct's alignment to 16 — the padding is
// not ours to reclaim, and the CPU side writes 128 bytes anyway.
struct Frame {
  invVP: mat4x4<f32>,       // inverse(view * projection)
  eyeAndDisc: vec4<f32>,    // xyz = camera origin (m), w = sun disc half-angle (rad)
  sunAndRadius: vec4<f32>,  // xyz = unit vector TOWARD the sun, w = AO radius (m)
  maskSize: vec2<f32>,      // mask extent in pixels, x then y
  rootCount: u32,           // resident subtrees, i.e. the length of roots[]
};

// 40 bytes: a ray visits on the order of fifty of these, and the twelve bytes a
// vec4 pair would add cost ~0.6 KiB per texel of storage traffic. Every field
// is a scalar so the array stride stays 40 rather than being rounded to 48.
struct Node {
  minX: f32, minY: f32, minZ: f32,
  maxX: f32, maxY: f32, maxZ: f32,
  child0: u32, child1: u32, triStart: u32, triCount: u32,
};

// The top level: one node index per resident subtree. The root's own box is
// read from nodes[], so there is nothing else to keep in step when a chunk is
// built or evicted, and an evicted chunk simply drops out of this list.
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> tris: array<f32>;
@group(0) @binding(3) var<storage, read> roots: array<u32>;
@group(0) @binding(4) var mask: texture_storage_2d<rgba8unorm, write>;

struct Hit { t: f32, base: u32 };

// Deterministic per (texel, sample): the mask must not shimmer between frames,
// because a composite that flickers reads as a bug even when every individual
// frame is correct.
fn hash(a: u32, b: u32, c: u32) -> f32 {
  var h = a * 374761393u + b * 668265263u + c * 1440662683u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32(h ^ (h >> 16u)) * (1.0 / 4294967296.0);
}

// A unit vector perpendicular to n. 0.57735 is 1/sqrt(3): below it the chosen
// axis is the one least aligned with n, so the cross product cannot vanish.
fn perp(n: vec3<f32>) -> vec3<f32> {
  let a = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.x) < 0.57735);
  return normalize(cross(n, a));
}

fn nodeMin(n: Node) -> vec3<f32> { return vec3<f32>(n.minX, n.minY, n.minZ); }
fn nodeMax(n: Node) -> vec3<f32> { return vec3<f32>(n.maxX, n.maxY, n.maxZ); }

/**
 * Möller–Trumbore, DOUBLE-SIDED: the sign of the determinant is not a cull
 * test. The city's casters are closed boxes and src/massing.js asks for
 * DoubleSide, so a face seen from behind still blocks the sun; and the ground
 * is a single quad whose winding only ever faces up.
 */
fn hitTri(o: vec3<f32>, d: vec3<f32>, base: u32, tmax: f32) -> f32 {
  let v0 = vec3<f32>(tris[base], tris[base + 1u], tris[base + 2u]);
  let v1 = vec3<f32>(tris[base + 3u], tris[base + 4u], tris[base + 5u]);
  let v2 = vec3<f32>(tris[base + 6u], tris[base + 7u], tris[base + 8u]);
  let e1 = v1 - v0;
  let e2 = v2 - v0;
  let p = cross(d, e2);
  let det = dot(e1, p);
  if (abs(det) < 1e-12) { return -1.0; }
  let inv = 1.0 / det;
  let s = o - v0;
  let u = dot(s, p) * inv;
  if (u < 0.0 || u > 1.0) { return -1.0; }
  let q = cross(s, e1);
  let v = dot(d, q) * inv;
  if (v < 0.0 || u + v > 1.0) { return -1.0; }
  let t = dot(e2, q) * inv;
  if (t < T_MIN || t > tmax) { return -1.0; }
  return t;
}

/**
 * Slab test against a node box, clipped to the caller's current nearest hit —
 * so a node the ray can only reach past something already found is rejected
 * here rather than descended into. Returns the entry distance, or -1.
 */
fn slab(o: vec3<f32>, invD: vec3<f32>, bmin: vec3<f32>, bmax: vec3<f32>, best: f32) -> f32 {
  var tmin = 0.0;
  var tmax = best;
  var t1 = (bmin.x - o.x) * invD.x;
  var t2 = (bmax.x - o.x) * invD.x;
  if (t1 > t2) { let s = t1; t1 = t2; t2 = s; }
  tmin = max(tmin, t1);
  tmax = min(tmax, t2);
  t1 = (bmin.y - o.y) * invD.y;
  t2 = (bmax.y - o.y) * invD.y;
  if (t1 > t2) { let s = t1; t1 = t2; t2 = s; }
  tmin = max(tmin, t1);
  tmax = min(tmax, t2);
  t1 = (bmin.z - o.z) * invD.z;
  t2 = (bmax.z - o.z) * invD.z;
  if (t1 > t2) { let s = t1; t1 = t2; t2 = s; }
  tmin = max(tmin, t1);
  tmax = min(tmax, t2);
  if (tmax < tmin || tmax < 0.0) { return -1.0; }
  return tmin;
}

// An axis-aligned ray component is not hypothetical here: the city is a grid of
// boxes and the camera looks down axes. 1/0 is +-inf, and (b - o) * inf is NaN
// when o sits exactly on the slab face — and every comparison against NaN is
// false, so the slab would answer "hit" for a node the ray never touches.
// Clamping the component to 1e-7 keeps the ray axis-parallel and finite.
fn safeInvDir(d: vec3<f32>) -> vec3<f32> {
  let sx = select(-1.0, 1.0, d.x >= 0.0);
  let sy = select(-1.0, 1.0, d.y >= 0.0);
  let sz = select(-1.0, 1.0, d.z >= 0.0);
  let dx = select(1e-7 * sx, d.x, abs(d.x) > 1e-7);
  let dy = select(1e-7 * sy, d.y, abs(d.y) > 1e-7);
  let dz = select(1e-7 * sz, d.z, abs(d.z) > 1e-7);
  return vec3<f32>(1.0) / vec3<f32>(dx, dy, dz);
}

/**
 * Nearest hit along a ray, or t < 0. Descends into the nearer child and defers
 * the farther one, so the stack holds one entry per tree level; a deferred node
 * is re-tested against the best t when it is popped, which is what prunes the
 * rest of the tree once something close has been found.
 */
fn trace(o: vec3<f32>, d: vec3<f32>, tmax: f32, rootCount: u32) -> Hit {
  var best = tmax;
  var base = 0xffffffffu;
  var stack: array<u32, STACK>;
  var sp: u32 = 0u;
  var cursor: u32 = 0u; // next unvisited top-level root
  var cur: u32 = 0u;
  var live: bool = false;
  let invD = safeInvDir(d);

  loop {
    if (!live) {
      if (sp == 0u) {
        // Take the next resident subtree whose root box the ray enters. Roots
        // are visited one at a time, so the stack never holds more than one
        // root plus the deferred siblings of the current descent.
        var taken = false;
        while (cursor < rootCount) {
          let r = nodes[roots[cursor]];
          cursor = cursor + 1u;
          if (slab(o, invD, nodeMin(r), nodeMax(r), best) >= 0.0) {
            cur = roots[cursor - 1u];
            live = true;
            taken = true;
            break;
          }
        }
        if (!taken) { break; }
      } else {
        sp = sp - 1u;
        cur = stack[sp];
        let n = nodes[cur];
        if (slab(o, invD, nodeMin(n), nodeMax(n), best) < 0.0) { continue; }
        live = true;
      }
    }

    let n = nodes[cur];
    live = false;
    if (n.triCount > 0u) {
      let start = n.triStart;
      for (var i = 0u; i < n.triCount; i = i + 1u) {
        let t = hitTri(o, d, (start + i) * 9u, best);
        if (t >= 0.0) {
          best = t;
          base = (start + i) * 9u;
        }
      }
      continue;
    }

    let a = nodes[n.child0];
    let b = nodes[n.child1];
    let ta = slab(o, invD, nodeMin(a), nodeMax(a), best);
    let tb = slab(o, invD, nodeMin(b), nodeMax(b), best);
    if (ta >= 0.0 && tb >= 0.0) {
      if (sp < STACK) {
        stack[sp] = select(n.child0, n.child1, ta < tb);
        sp = sp + 1u;
      }
      cur = select(n.child1, n.child0, ta < tb);
      live = true;
    } else if (ta >= 0.0) {
      cur = n.child0;
      live = true;
    } else if (tb >= 0.0) {
      cur = n.child1;
      live = true;
    }
  }

  // best doubles as the pruning bound, so it is still tmax when nothing was hit;
  // reporting that as a distance would make every miss read as a hit at the far
  // plane. base is the record that a triangle was actually found.
  return Hit(select(-1.0, best, base != 0xffffffffu), base);
}

/** Geometric normal of the hit triangle, flipped to face the incoming ray. */
fn faceNormal(base: u32, d: vec3<f32>) -> vec3<f32> {
  let v0 = vec3<f32>(tris[base], tris[base + 1u], tris[base + 2u]);
  let v1 = vec3<f32>(tris[base + 3u], tris[base + 4u], tris[base + 5u]);
  let v2 = vec3<f32>(tris[base + 6u], tris[base + 7u], tris[base + 8u]);
  var n = normalize(cross(v1 - v0, v2 - v0));
  if (dot(n, d) > 0.0) { n = -n; }
  return n;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = frame.maskSize;
  let px = gid.x;
  let py = gid.y;
  if (f32(px) >= size.x || f32(py) >= size.y) { return; }

  let rootCount = frame.rootCount;

  // Pixel centre -> world. Row 0 is the top of the image, so NDC y flips.
  let uv = (vec2<f32>(f32(px), f32(py)) + 0.5) / size;
  let ndc = vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let far = frame.invVP * vec4<f32>(ndc, 1.0, 1.0);
  let eye = frame.eyeAndDisc.xyz;
  let dir = normalize(far.xyz / far.w - eye);

  let hit = trace(eye, dir, 1.0e30, rootCount);
  if (hit.t < 0.0) {
    // Sky: nothing to shade, and alpha 0 is what says so.
    textureStore(mask, vec2<i32>(i32(px), i32(py)), vec4<f32>(1.0, 1.0, 0.0, 0.0));
    return;
  }

  let base = hit.base;
  let p = eye + dir * hit.t;
  let n = faceNormal(base, dir);
  let origin = p + n * EPS;
  let sunDir = frame.sunAndRadius.xyz;
  let discRad = frame.eyeAndDisc.w;
  let aoRadius = frame.sunAndRadius.w;

  // Sun: a stratified 2x2 set of samples inside the disc, jittered by the
  // texel hash. Four is the cheapest thing that turns the disc's hard edge into
  // a gradient; the jitter is what stops all four from landing on the same
  // feature of every texel in a row.
  let tu = perp(sunDir);
  let tv = normalize(cross(sunDir, tu));
  var lit = 0.0;
  for (var i = 0u; i < SUN_SAMPLES; i = i + 1u) {
    let jx = hash(px, py, i * 2u);
    let jy = hash(px, py, i * 2u + 1u);
    let cell = vec2<f32>(f32(i % 2u) + jx, f32(i / 2u) + jy) * 0.5;
    let r = discRad * sqrt(cell.x);
    let a = TAU * cell.y;
    let sd = normalize(sunDir + tu * (r * cos(a)) + tv * (r * sin(a)));
    if (trace(origin, sd, SUN_FAR, rootCount).t < 0.0) { lit = lit + 1.0; }
  }

  // AO: cosine-weighted hemisphere, so a flat unoccluded surface averages to
  // exactly 1 and a corner loses the samples that point into it. Binary per
  // sample on purpose — distance falloff wants a second radius and a second
  // weight, and one metre is already the scale the creases live at.
  let nu = perp(n);
  let nv = normalize(cross(n, nu));
  var occ = 0.0;
  for (var i = 0u; i < AO_SAMPLES; i = i + 1u) {
    let u1 = hash(px, py, 100u + i * 2u);
    let u2 = hash(px, py, 101u + i * 2u);
    let r = sqrt(u1);
    let phi = TAU * u2;
    let ad = normalize(nu * (r * cos(phi)) + nv * (r * sin(phi)) + n * sqrt(max(0.0, 1.0 - u1)));
    if (trace(origin, ad, aoRadius, rootCount).t >= 0.0) { occ = occ + 1.0; }
  }

  textureStore(mask, vec2<i32>(i32(px), i32(py)),
                vec4<f32>(lit / f32(SUN_SAMPLES), 1.0 - occ / f32(AO_SAMPLES), 0.0, 1.0));
}
`;

// --- the build ---------------------------------------------------------------
//
// Every build reuses these; they grow to the largest build seen and stay. The
// cost is 112 bytes a triangle — scIdx 4, scCent 12, scAabb 24, scTri 36,
// outTri 36 — plus the node buffer at 40 bytes a node, and growScratch doubles
// the capacity instead of sizing it exactly, so every figure here is a floor.
// These arrays exist for the streamed city: README's full Midtown set is 51
// chunks and 2 030 928 triangles, so an AVERAGE chunk — 39 822 triangles, and
// the repo documents no per-chunk maximum — costs 4.25 MiB of arrays plus
// 0.62 MiB of nodes, 4.88 MiB against the block build's 50.1 MiB, or 10.3x.
// The block path is what sets it: buildSubtree runs ONCE over the whole merged
// mesh, so midtown.json's 421 959 triangles are 45.1 MiB of arrays and 5.0 MiB
// of nodes held for the page life, not one chunk's worth.
let scIdx = new Uint32Array(0); // triangle ids, in permutation order
let scCent = new Float32Array(0); // centroid, 3 per triangle (id order)
let scAabb = new Float32Array(0); // 6 per triangle (id order)
let scTri = new Float32Array(0); // transformed soup, 9 per triangle (id order)
let outNodes = new ArrayBuffer(0); // one buffer, two views: 40 B per node
let outNodeF = new Float32Array(outNodes);
let outNodeU = new Uint32Array(outNodes);
let outTri = new Float32Array(0); // emitted soup, leaf order

const leafMemo = new Map();

/**
 * Leaf count for a median split, memoised. The split is positional (always
 * floor/ceil), so the shape of the tree is a function of n alone and the node
 * count is exact rather than bounded — the arena pays no slack for it.
 */
function leafCount(n) {
  if (n <= LEAF_SIZE) return 1;
  const known = leafMemo.get(n);
  if (known !== undefined) return known;
  const half = n >> 1;
  const v = leafCount(half) + leafCount(n - half);
  leafMemo.set(n, v);
  return v;
}

function growScratch(triCount) {
  if (scIdx.length >= triCount) return;
  const cap = Math.max(triCount, scIdx.length * 2);
  scIdx = new Uint32Array(cap);
  scCent = new Float32Array(cap * 3);
  scAabb = new Float32Array(cap * 6);
  scTri = new Float32Array(cap * 9);
  const nodes = 2 * leafCount(cap) - 1;
  outNodes = new ArrayBuffer(nodes * NODE_BYTES);
  outNodeF = new Float32Array(outNodes);
  outNodeU = new Uint32Array(outNodes);
  outTri = new Float32Array(cap * 9);
}

/** Longest axis of the centroid bounding box over [lo, hi). */
function longestAxis(lo, hi) {
  let mnx = Infinity;
  let mny = Infinity;
  let mnz = Infinity;
  let mxx = -Infinity;
  let mxy = -Infinity;
  let mxz = -Infinity;
  for (let i = lo; i < hi; i++) {
    const o = scIdx[i] * 3;
    const x = scCent[o];
    const y = scCent[o + 1];
    const z = scCent[o + 2];
    if (x < mnx) mnx = x;
    if (x > mxx) mxx = x;
    if (y < mny) mny = y;
    if (y > mxy) mxy = y;
    if (z < mnz) mnz = z;
    if (z > mxz) mxz = z;
  }
  const dx = mxx - mnx;
  const dy = mxy - mny;
  if (dx >= dy && dx >= mxz - mnz) return 0;
  return dy >= mxz - mnz ? 1 : 2;
}

/**
 * Partial selection: put the k-th smallest centroid[axis] where it belongs.
 *
 * Lomuto, with the median-of-three pivot parked at the end, because that is the
 * form that always shrinks the range. A Hoare partition can hand back `hi = hi`
 * when the pivot lands exactly on k, which is an infinite loop, and duplicated
 * centroids — two coplanar facade quads, say — make that reachable. The split
 * afterwards is positional, so a poor partition costs spatial tightness and
 * never termination.
 */
function select(lo, hi, k, axis) {
  const key = (i) => scCent[scIdx[i] * 3 + axis];
  while (hi - lo > 1) {
    const mid = lo + ((hi - lo) >> 1);
    const ka = key(lo);
    const kb = key(mid);
    const kc = key(hi - 1);
    let pivotAt = hi - 1;
    if ((ka < kb) !== (ka < kc)) pivotAt = lo;
    else if ((kb < kc) !== (kb < ka)) pivotAt = mid;
    if (pivotAt !== hi - 1) {
      const t = scIdx[pivotAt];
      scIdx[pivotAt] = scIdx[hi - 1];
      scIdx[hi - 1] = t;
    }
    const pivot = key(hi - 1);
    let i = lo;
    for (let j = lo; j < hi - 1; j++) {
      if (key(j) <= pivot) {
        const t = scIdx[i];
        scIdx[i] = scIdx[j];
        scIdx[j] = t;
        i++;
      }
    }
    const t = scIdx[i];
    scIdx[i] = scIdx[hi - 1];
    scIdx[hi - 1] = t;
    if (k < i) hi = i;
    else if (k > i) lo = i + 1;
    else return;
  }
}

/**
 * Build one subtree over one or more world-space sources.
 *
 * Several sources become ONE tree on purpose: the static half of the world (the
 * ground quad plus the hand-placed boxes) is a handful of triangles, and a
 * separate root per source would cost a top-level entry and a traversal step
 * each for nothing.
 *
 * @param {{geometry: THREE.BufferGeometry, matrix: THREE.Matrix4}[]} sources
 * @returns {?{nodeCount: number, triCount: number}} the build leaves the result
 *   in the module scratch (`outNodeF`/`outNodeU`/`outTri`); the caller uploads
 *   from there before the next build.
 */
function buildSubtree(sources) {
  const index = [];
  let triCount = 0;
  for (const s of sources) {
    const pos = s.geometry && s.geometry.getAttribute('position');
    if (!pos || !pos.count) continue;
    const idx = s.geometry.index;
    const n = Math.floor((idx ? idx.count : pos.count) / 3);
    if (n < 1) continue;
    index.push({ src: s, pos, idx, from: triCount, count: n });
    triCount += n;
  }
  if (!triCount) return null;
  growScratch(triCount);

  const m = new THREE.Matrix4();
  for (const part of index) {
    const src = part.pos.array;
    const gi = part.idx ? part.idx.array : null;
    const identity = part.src.matrix.equals(IDENTITY);
    if (!identity) m.copy(part.src.matrix);
    const e = m.elements;
    for (let t = 0; t < part.count; t++) {
      const i3 = part.from + t;
      const k = t * 3;
      const ia = (gi ? gi[k] : k) * 3;
      const ib = (gi ? gi[k + 1] : k + 1) * 3;
      const ic = (gi ? gi[k + 2] : k + 2) * 3;
      let x0 = src[ia];
      let y0 = src[ia + 1];
      let z0 = src[ia + 2];
      let x1 = src[ib];
      let y1 = src[ib + 1];
      let z1 = src[ib + 2];
      let x2 = src[ic];
      let y2 = src[ic + 1];
      let z2 = src[ic + 2];
      if (!identity) {
        // Baked once per build: the shader traces world space, and every caster
        // here is either at the identity (a chunk mesh) or a moved box.
        const tx = x0, ty = y0, tz = z0;
        x0 = e[0] * tx + e[4] * ty + e[8] * tz + e[12];
        y0 = e[1] * tx + e[5] * ty + e[9] * tz + e[13];
        z0 = e[2] * tx + e[6] * ty + e[10] * tz + e[14];
        const ux = x1, uy = y1, uz = z1;
        x1 = e[0] * ux + e[4] * uy + e[8] * uz + e[12];
        y1 = e[1] * ux + e[5] * uy + e[9] * uz + e[13];
        z1 = e[2] * ux + e[6] * uy + e[10] * uz + e[14];
        const vx = x2, vy = y2, vz = z2;
        x2 = e[0] * vx + e[4] * vy + e[8] * vz + e[12];
        y2 = e[1] * vx + e[5] * vy + e[9] * vz + e[13];
        z2 = e[2] * vx + e[6] * vy + e[10] * vz + e[14];
      }
      const o = i3 * 9;
      scTri[o] = x0;
      scTri[o + 1] = y0;
      scTri[o + 2] = z0;
      scTri[o + 3] = x1;
      scTri[o + 4] = y1;
      scTri[o + 5] = z1;
      scTri[o + 6] = x2;
      scTri[o + 7] = y2;
      scTri[o + 8] = z2;
      scIdx[i3] = i3;
      const c = i3 * 3;
      scCent[c] = (x0 + x1 + x2) / 3;
      scCent[c + 1] = (y0 + y1 + y2) / 3;
      scCent[c + 2] = (z0 + z1 + z2) / 3;
      const a = i3 * 6;
      scAabb[a] = Math.min(x0, Math.min(x1, x2));
      scAabb[a + 1] = Math.min(y0, Math.min(y1, y2));
      scAabb[a + 2] = Math.min(z0, Math.min(z1, z2));
      scAabb[a + 3] = Math.max(x0, Math.max(x1, x2));
      scAabb[a + 4] = Math.max(y0, Math.max(y1, y2));
      scAabb[a + 5] = Math.max(z0, Math.max(z1, z2));
    }
  }

  let nodeCount = 0;
  let triCursor = 0;

  function build(lo, hi) {
    const node = nodeCount++;
    const n = hi - lo;
    const nf = node * NODE_SLOTS; // the box, as six floats
    const nu = node * NODE_SLOTS; // the payload, as four u32 at +6
    if (n <= LEAF_SIZE) {
      let mnx = Infinity;
      let mny = Infinity;
      let mnz = Infinity;
      let mxx = -Infinity;
      let mxy = -Infinity;
      let mxz = -Infinity;
      for (let i = lo; i < hi; i++) {
        const o = scIdx[i] * 6;
        if (scAabb[o] < mnx) mnx = scAabb[o];
        if (scAabb[o + 1] < mny) mny = scAabb[o + 1];
        if (scAabb[o + 2] < mnz) mnz = scAabb[o + 2];
        if (scAabb[o + 3] > mxx) mxx = scAabb[o + 3];
        if (scAabb[o + 4] > mxy) mxy = scAabb[o + 4];
        if (scAabb[o + 5] > mxz) mxz = scAabb[o + 5];
      }
      outNodeF[nf] = mnx;
      outNodeF[nf + 1] = mny;
      outNodeF[nf + 2] = mnz;
      outNodeF[nf + 3] = mxx;
      outNodeF[nf + 4] = mxy;
      outNodeF[nf + 5] = mxz;
      outNodeU[nu + 6] = 0;
      outNodeU[nu + 7] = 0;
      outNodeU[nu + 8] = triCursor;
      outNodeU[nu + 9] = n;
      for (let i = lo; i < hi; i++) {
        const s = scIdx[i] * 9;
        const d = (triCursor + (i - lo)) * 9;
        for (let k = 0; k < 9; k++) outTri[d + k] = scTri[s + k];
      }
      triCursor += n;
      return;
    }
    const mid = lo + (n >> 1);
    const axis = longestAxis(lo, hi);
    select(lo, hi, mid, axis);
    const first = nodeCount;
    build(lo, mid);
    const second = nodeCount;
    build(mid, hi);
    // The parent's box is the union of its children's, read back out of the
    // nodes they just wrote: bottom-up, so the box work is O(n) over the whole
    // build instead of the O(n log n) a top-down pass would cost.
    const af = first * NODE_SLOTS;
    const bf = second * NODE_SLOTS;
    outNodeF[nf] = Math.min(outNodeF[af], outNodeF[bf]);
    outNodeF[nf + 1] = Math.min(outNodeF[af + 1], outNodeF[bf + 1]);
    outNodeF[nf + 2] = Math.min(outNodeF[af + 2], outNodeF[bf + 2]);
    outNodeF[nf + 3] = Math.max(outNodeF[af + 3], outNodeF[bf + 3]);
    outNodeF[nf + 4] = Math.max(outNodeF[af + 4], outNodeF[bf + 4]);
    outNodeF[nf + 5] = Math.max(outNodeF[af + 5], outNodeF[bf + 5]);
    outNodeU[nu + 6] = first;
    outNodeU[nu + 7] = second;
    outNodeU[nu + 8] = 0;
    outNodeU[nu + 9] = 0; // triCount 0 is what marks a node internal
  }

  build(0, triCount);
  return { nodeCount, triCount };
}

/**
 * The traced sun + AO pass. One instance per page, owned by src/main.js.
 *
 * @param {{renderer: object, camera: THREE.PerspectiveCamera, lighting: object}} deps
 */
export function createRaytrace({ renderer, camera, lighting }) {
  let device = null;
  let backend = null;

  let enabled = false;
  let initialised = false;

  // --- mask ------------------------------------------------------------------
  let maskTexture = null; // THREE.StorageTexture: the three-side handle
  let maskView = null; // GPUTextureView: what the bind group holds
  let maskW = 0;
  let maskH = 0;
  let groupsX = 0;
  let groupsY = 0;

  // --- arena -----------------------------------------------------------------
  let nodeBuf = null;
  let triBuf = null;
  let rootBuf = null;
  let nodeCap = 0; // nodes
  let triCap = 0; // floats
  let rootCap = 0; // roots
  let nodeUsed = 0;
  let triUsed = 0;
  // Ceilings the device sets, read once in ensureBuffers(): the largest arena a
  // bind group will accept and the largest buffer at all.
  let nodeCeil = 0;
  let triCeil = 0;
  let rootCeil = 0;
  let budgetExceeded = false; // the pass gave up; setEnabled can no longer revive it
  let compacting = false; // a compaction is in flight, allocations are blocked
  let compactWanted = false; // an allocation could not be satisfied
  let compactions = 0;
  let compactMs = 0;
  const freeNodes = []; // { off, count }: space an eviction left behind
  const freeTris = [];
  /** @type {Map<string, {node: number, nodes: number, tri: number, tris: number}>} */
  const slots = new Map(); // chunk mesh uuid -> arena slot
  const seen = new Set(); // scratch for the per-frame diff
  let groundSlot = null; // the ground's own 2-triangle subtree
  let groundAt = { x: NaN, z: NaN }; // where it was last written
  let boxSlot = null; // the hand-placed boxes
  let blockSlot = null; // the merged block mesh, when a block is loaded
  let blockAt = null; // the uuid blockSlot was built from (null = nothing live)
  let lastGround = null;
  let rootScratch = new Uint32Array(0);
  let rootCount = 0;
  // A syncStatic that had to be deferred because a compaction was in flight.
  // src/main.js only re-calls it when the caster COUNT moves, so nothing else
  // would ever pick the rebuild up again.
  let pendingStatic = null;

  // --- pipeline --------------------------------------------------------------
  let layout = null;
  let pipeline = null;
  let bindGroup = null;
  let uniformBuf = null;
  // One 128-byte block under two views. The floats carry the mat4 and the vec4s
  // and the two mask dimensions; `rootCount` is declared u32 in WGSL, which a
  // Float32Array cannot write, so element 26 of one view (byte 104) is element
  // 26 of the other. The struct itself ends at byte 108 and the mat4 rounds its
  // size up to 112 — the last 16 bytes of the block are padding the alignment
  // costs, never written and never read.
  const uniformMem = new ArrayBuffer(128);
  const uniformData = new Float32Array(uniformMem);
  const uniformU32 = new Uint32Array(uniformMem);

  // --- counters --------------------------------------------------------------
  let dispatches = 0;
  let submitMs = 0;
  let gpuMs = 0;
  let buildMs = 0;
  let maxBuildMs = 0;
  let totalBuildMs = 0;
  let builds = 0;

  const invVP = new THREE.Matrix4();
  const sunPos = new THREE.Vector3();
  const sunTarget = new THREE.Vector3();
  const sunDir = new THREE.Vector3(0, 1, 0);

  // --- arena helpers ---------------------------------------------------------

  function ensureBuffers() {
    if (nodeBuf) return;
    // The ceilings are the device's, not ours to pick. A storage buffer bound in
    // a bind group may not exceed `maxStorageBufferBindingSize` — the spec floor
    // is 128 MiB but a real device is allowed to be tighter — and no buffer may
    // exceed `maxBufferSize` at all. Reading both is what turns "the mask
    // quietly stopped drawing" into a number the pass can act on: over the first
    // one the bind group is invalid and the dispatch is a validation error, over
    // the second `createBuffer` throws, and an exception out of `grow()` lands
    // inside the animation loop with nothing to catch it.
    const lim = device.limits || {};
    const storage = lim.maxStorageBufferBindingSize || 128 * 1024 * 1024;
    const whole = lim.maxBufferSize || storage;
    const capBytes = Math.min(storage, whole);
    nodeCeil = Math.floor(capBytes / NODE_BYTES);
    triCeil = Math.floor(capBytes / 4);
    rootCeil = Math.floor(capBytes / 4);

    nodeCap = 1024;
    triCap = 1024 * 9;
    rootCap = 64;
    rootScratch = new Uint32Array(rootCap);
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    nodeBuf = device.createBuffer({ size: nodeCap * NODE_BYTES, usage, label: 'raytrace-nodes' });
    triBuf = device.createBuffer({ size: triCap * 4, usage, label: 'raytrace-tris' });
    rootBuf = device.createBuffer({
      size: rootCap * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'raytrace-roots',
    });
  }

  /**
   * Release a buffer the GPU may still be reading. A submitted dispatch or a
   * copyBufferToBuffer outlives the JS call that queued it, so destroying on the
   * spot is a use-after-free: the device reports it as lost rather than as a
   * wrong picture, which is the worst way to find out. onSubmittedWorkDone
   * resolves once everything queued SO FAR has finished, and the copy that needs
   * this buffer was queued before the call, so it is the earliest safe moment.
   */
  function retire(buf) {
    if (!buf) return;
    device.queue
      .onSubmittedWorkDone()
      .then(() => buf.destroy())
      .catch(() => {});
  }

  /**
   * Double an arena buffer and copy what is live into the new one at the SAME
   * offsets. The copy is GPU-side, so no CPU mirror of the subtrees has to
   * exist and no existing slot moves — the root list stays valid across it.
   *
   * Returns false when the ceiling cannot satisfy this request — the caller then
   * compacts and retries, and halts if the live set alone no longer fits. Nothing
   * here throws, because nothing here can be caught — the only callers are the
   * allocation path inside a frame.
   */
  function grow(which, need) {
    const isNode = which === 'node';
    const old = isNode ? nodeBuf : triBuf;
    const cap = isNode ? nodeCap : triCap;
    const ceil = isNode ? nodeCeil : triCeil;
    const bytes = cap * (isNode ? NODE_BYTES : 4);
    // Double, CLAMPED to the ceiling. The clamp is the whole reason the limits are
    // read; without it the doubling rule alone froze both arenas at ~70-85% of
    // what the device allows. Measured, asking for the whole Midtown set (320
    // chunks, 9,689,417 triangles, 6 km load radius): the triangle arena stopped
    // at 23,596,407 of the 33,554,432 floats it was entitled to — 12,843 floats
    // (1,427 triangles) short of full — and traced 78 chunks out of 320, 2.62 M of
    // 9.69 M triangles. It stayed there with budgetExceeded false and nothing on
    // the console, because every later request took the grow-failure path below,
    // set compactWanted, and was handed compact()'s early return (the live set
    // already filled the arena, so there was nothing to reclaim) — never reaching
    // the haltBudget() that was supposed to report it. A partial trace that
    // reports nothing is the worst of the three outcomes: the mask looks
    // plausible and is missing three quarters of the city.
    let nextCap = Math.max(need * 2, cap * 2);
    if (nextCap > ceil) nextCap = ceil;
    // False also when the ceiling is already spent or even all of it would not
    // hold `need`: the caller's `liveX() + count > ceiling` test is what decides
    // between a compaction and a halt, and it must not be skipped by a grow that
    // succeeded without actually making room.
    if (nextCap <= cap || nextCap < need) return false;
    const next = device.createBuffer({
      size: nextCap * (isNode ? NODE_BYTES : 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      label: isNode ? 'raytrace-nodes' : 'raytrace-tris',
    });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(old, 0, next, 0, bytes);
    device.queue.submit([enc.finish()]);
    retire(old);
    if (isNode) {
      nodeBuf = next;
      nodeCap = nextCap;
    } else {
      triBuf = next;
      triCap = nextCap;
    }
    bindGroup = null;
    return true;
  }

  /** Triangles and nodes a live slot holds, over every resident subtree. */
  function liveTris() {
    let n =
      (groundSlot ? groundSlot.tris : 0) +
      (boxSlot ? boxSlot.tris : 0) +
      (blockSlot ? blockSlot.tris : 0);
    for (const s of slots.values()) n += s.tris;
    return n;
  }
  function liveNodes() {
    let n =
      (groundSlot ? groundSlot.nodes : 0) +
      (boxSlot ? boxSlot.nodes : 0) +
      (blockSlot ? blockSlot.nodes : 0);
    for (const s of slots.values()) n += s.nodes;
    return n;
  }

  /**
   * Occupancy, in bytes: what the live subtrees take over what the arena holds.
   * The difference is the free lists plus the dead tail of the bump pointer, and
   * that difference is the ratchet — see COMPACT_AT.
   *
   * THE WORSE OF THE TWO ARENAS, NOT THE PAIR COMBINED. They ratchet
   * independently, and a node-heavy churn does not fragment the triangle arena the
   * way it fragments the node one. Measured on the state the unclamped grow() left
   * behind: the triangle arena was 99% live — 2,620,198 triangles' worth of soup
   * in 23,596,407 of its 23,609,250 floats — while the node arena held 2,851,959
   * nodes, 114 MB, for a live set a third of that. Combined, the two read 0.6205,
   * above COMPACT_AT, so no compaction ran and the 79 MB stayed held; per arena the
   * triangle side is 0.999 and the node side is what falls under the threshold, and
   * it is the node side that has to be tested. Both readings are still in (0, 1],
   * and stats() reports this one because the question it answers is "how much of
   * what the GPU holds is waste".
   */
  function liveFraction() {
    const tri = triUsed > 0 ? (liveTris() * 36) / (triUsed * 4) : 1;
    const node = nodeUsed > 0 ? liveNodes() / nodeUsed : 1;
    return Math.min(tri, node);
  }

  /**
   * Give up on the pass. Called only when the live set alone no longer fits the
   * device's ceiling, so no compaction can fix it: the alternative is a bind
   * group the validation layer rejects every frame, or a createBuffer that
   * throws into the animation loop. `enabled` is cleared here AND refused by
   * setEnabled, because src/main.js polls setEnabled(lighting.shadowsOn) every
   * frame and would otherwise switch the pass straight back on.
   */
  function haltBudget(what) {
    if (budgetExceeded) return;
    budgetExceeded = true;
    enabled = false;
    compactWanted = false;
    console.warn(
      `[raytrace] the resident set needs more than the device's storage-buffer ceiling for ${what}; ` +
        'the traced mask is off for the rest of this page'
    );
  }

  function allocNodes(count) {
    for (let i = 0; i < freeNodes.length; i++) {
      if (freeNodes[i].count >= count) {
        const s = freeNodes[i];
        freeNodes.splice(i, 1);
        // A node is one element wide in the arena, so the remainder's offset is
        // the offset plus the count — no unit conversion, and no room for the
        // mistake allocTris below used to make.
        if (s.count > count) freeNodes.push({ off: s.off + count, count: s.count - count });
        return s.off;
      }
    }
    if (nodeUsed + count > nodeCap && !grow('node', nodeUsed + count)) {
      if (liveNodes() + count > nodeCeil) haltBudget('nodes');
      else compactWanted = true;
      return -1;
    }
    const off = nodeUsed;
    nodeUsed += count;
    return off;
  }

  function allocTris(count) {
    for (let i = 0; i < freeTris.length; i++) {
      if (freeTris[i].count >= count) {
        const s = freeTris[i];
        freeTris.splice(i, 1);
        // `count` is TRIANGLES and `off` is FLOATS: nine of them per triangle.
        // Pushing the remainder at `off + count` instead put it count·8 floats
        // short of where the space actually starts, so the next allocation from
        // that entry wrote its soup over the tail of the slot that had just been
        // cut from the same entry — a live subtree traced as another's geometry,
        // with no error anywhere. The node free list above is immune only
        // because a node is one unit wide and the two expressions agree.
        if (s.count > count) freeTris.push({ off: s.off + count * 9, count: s.count - count });
        return s.off;
      }
    }
    if (triUsed + count * 9 > triCap && !grow('tri', triUsed + count * 9)) {
      // FLOATS against FLOATS. `liveTris()` and `count` are triangles and
      // `triCeil` is floats — nine per triangle — so comparing them directly put
      // the halt nine times out of reach: measured asking for the whole 320-chunk
      // set, the traced set froze at 3,727,767 triangles (the arena exactly at its
      // 33,554,432-float ceiling) with budgetExceeded false and no warning,
      // because 3,727,767 + count is nowhere near 33,554,432. The node branch
      // below needs no conversion: a node is one element wide, so its count and
      // its ceiling are the same unit already.
      if ((liveTris() + count) * 9 > triCeil) haltBudget('triangles');
      else compactWanted = true;
      return -1;
    }
    const off = triUsed;
    triUsed += count * 9;
    return off;
  }

  function freeSlot(slot) {
    if (!slot) return;
    if (slot.nodes > 0) freeNodes.push({ off: slot.node, count: slot.nodes });
    if (slot.tris > 0) freeTris.push({ off: slot.tri, count: slot.tris });
  }

  /**
   * Rebuild both arenas from the live slots and nothing else.
   *
   * WHY IT EXISTS. The bump pointer never moves back and the free lists only
   * ever hand out a span that fits the request exactly, so the arenas ratchet
   * with allocation HISTORY, not with the resident set: simulated over 400 walk
   * steps of evict-two/build-two with 15k-90k-triangle chunks, triBuf reached
   * 231.8 MB and nodeBuf 130.4 MB while ~2.85 M triangles were live — 102 MB of
   * it. Past `maxStorageBufferBindingSize` the bind group is invalid and the
   * mask silently stops; past `maxBufferSize` createBuffer throws.
   *
   * WHY 0.5. Compaction costs a full readback of the node arena plus a re-upload
   * of both, so it must not run often; fragmentation costs a ratchet that ends
   * in a halted pass. Half is the point where the waste is already large enough
   * to be worth a hitch and the reclaimed space is large enough that the next
   * thousand allocations will not bring it back. After a compaction the arenas
   * are exactly the live set, so the fraction is 1.0 and it takes a whole
   * generation of churn to fall back to the threshold.
   *
   * WHAT IT COSTS, MEASURED. RTX 4080 SUPER, headless Chrome on the ANGLE/Vulkan
   * pair: with the shipped 420 m radii the resident set is 51 chunks and
   * 2,030,928 triangles and the arenas sit exactly packed (liveFraction 1.0, zero
   * compactions, 69.7 MB of triangle arena and 24.7 MB of node arena). Walking
   * 400 teleport steps across the whole tileset — evict and rebuild most of the
   * city every few steps — peaks at 127 MB of triangle arena and 42.4 MB of node
   * arena against 128 MiB bindings each, so the ratchet is bounded by the device
   * rather than by allocation history, and it took four compactions to get there:
   * 34.9, 102.0 and 117.9 ms (min, median, max; 316.8 ms of hitch across 400
   * steps), the largest packing 2,414,493 live triangles across 61 slots. Both
   * sets of numbers move run to run — the walk is paced by frames, so which
   * generation of churn the threshold is crossed in depends on the machine — and
   * the spread inside one run is the bracket rather than the copy: compact()
   * times itself across onSubmittedWorkDone, so whatever the render queue already
   * holds is inside the number, the same reason stats().queueMs reads 119 ms
   * while a dispatch costs 9.4.
   *
   * The triangle soup is position-independent, so it moves with one
   * copyBufferToBuffer per slot and never touches the CPU. The node payload is
   * not: child indices and leaf triStarts are absolute arena offsets, so the
   * node arena is copied into a staging buffer, read back, patched against the
   * old and new slot bases, and written to the new buffer. That readback is the
   * whole cost, and it is why COMPACT_MIN_BYTES exists.
   */
  async function compact() {
    const t0 = performance.now();
    // Deterministic order: chunks in residency order, then the block, then the
    // two statics, so the same live set always packs to the same offsets. The
    // block is in this list because it is a live slot like any other: leaving it
    // out would make a compaction rebuild both arenas from everything except it,
    // and the mask would keep tracing a subtree whose payload had just been
    // overwritten by the next slot's soup.
    const live = [];
    for (const s of slots.values()) live.push(s);
    if (blockSlot) live.push(blockSlot);
    if (groundSlot) live.push(groundSlot);
    if (boxSlot) live.push(boxSlot);
    if (!live.length) {
      nodeUsed = 0;
      triUsed = 0;
      freeNodes.length = 0;
      freeTris.length = 0;
      rebuildRoots();
      bindGroup = null;
      // A full reset counts as a compaction: it is this function's other job —
      // the arenas end up holding exactly the live set, which here is nothing —
      // and stats().compactions skipping it would under-report what the
      // allocator did, in the very counter the occupancy witness reads.
      // compactMs is the measured cost of the reset itself (zeroing the
      // counters plus the root rewrite); there is no readback because there is
      // no payload to patch, so it reads far below a packing's.
      compactions++;
      compactMs = performance.now() - t0;
      return;
    }
    let newNodes = 0;
    let newTris = 0;
    for (const s of live) {
      newNodes += s.nodes;
      newTris += s.tris;
    }
    // Nothing to reclaim: the arenas are already packed to the live set, so
    // packing them again would cost a readback to move every slot to the offset
    // it is already at. The free lists stay as they are — they are the space the
    // next eviction will need, and dropping them would only push the bump pointer
    // up on the next build.
    if (newNodes >= nodeUsed && newTris * 9 >= triUsed) return;
    let nAcc = 0;
    let tAcc = 0;
    for (const s of live) {
      s.newNode = nAcc;
      s.newTri = tAcc;
      nAcc += s.nodes;
      // Floats, not triangles: newTri is a byte-offset source below and is
      // compared against s.tri, which allocTris handed back in floats. Nine per
      // triangle, the same conversion rebaseSlot() has to make.
      tAcc += s.tris * 9;
    }

    const oldNode = nodeBuf;
    const oldTri = triBuf;
    const nextNode = device.createBuffer({
      size: Math.max(newNodes, 1) * NODE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      label: 'raytrace-nodes',
    });
    const nextTri = device.createBuffer({
      size: Math.max(newTris * 9, 9) * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      label: 'raytrace-tris',
    });
    // Staging for the readback: MAP_READ is what mapAsync(READ) needs, COPY_DST
    // is what puts the old arena into it.
    const stage = device.createBuffer({
      size: Math.max(nodeUsed, 1) * NODE_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      label: 'raytrace-compact-stage',
    });

    const enc = device.createCommandEncoder();
    for (const s of live) {
      if (s.tris > 0) {
        enc.copyBufferToBuffer(oldTri, s.tri * 4, nextTri, s.newTri * 4, s.tris * 9 * 4);
      }
    }
    enc.copyBufferToBuffer(oldNode, 0, stage, 0, nodeUsed * NODE_BYTES);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await stage.mapAsync(GPUMapMode.READ, 0, nodeUsed * NODE_BYTES);
    const src = new Uint32Array(stage.getMappedRange());
    const dst = new Uint32Array(newNodes * NODE_SLOTS);
    for (const s of live) {
      const from = s.node * NODE_SLOTS;
      const to = s.newNode * NODE_SLOTS;
      dst.set(src.subarray(from, from + s.nodes * NODE_SLOTS), to);
      const nDelta = s.newNode - s.node;
      const tDelta = (s.newTri - s.tri) / 9;
      for (let i = 0; i < s.nodes; i++) {
        // THE QUESTION IS ASKED OF THE OLD COPY AND THE ANSWER IS WRITTEN TO THE
        // NEW ONE, and those are different offsets whenever the slot moved —
        // which is the entire point of compacting. `src` and `dst` need separate
        // indices; one index used for both asks the old arena what node sits at
        // the new offset, which is a different slot's node.
        //
        // Both wrong answers are silent and both destroy a subtree. A leaf read
        // as internal keeps its triStart at the OLD triangle offset — in the new
        // arena that is another slot's soup, or past the end, where the zero fill
        // makes a degenerate triangle at the origin — and its child slots take a
        // node delta they do not use. An internal node read as leaf gets its
        // (unused) triStart patched and its children left pointing at old-arena
        // offsets, so the traversal descends into whatever now lives there.
        // Measured before the split: one compaction of a 51-chunk Midtown set
        // mid-churn left 15% of the mask hitting (35,066 of 229,910 texels,
        // against 100% before it) with every counter unchanged, no console output
        // and no page error — the slots that moved went dark and the slots that
        // were rebuilt afterwards stayed lit.
        const v = from + i * NODE_SLOTS + 6;
        const w = to + i * NODE_SLOTS + 6;
        if (src[v + 3] > 0) {
          // a leaf: triStart is a triangle index and both bases are float
          // offsets, so the delta is divided by nine before it is added
          dst[w + 2] += tDelta;
        } else {
          dst[w] += nDelta;
          dst[w + 1] += nDelta;
        }
      }
    }
    stage.unmap();
    device.queue.writeBuffer(nextNode, 0, dst);

    nodeBuf = nextNode;
    triBuf = nextTri;
    nodeUsed = newNodes;
    triUsed = newTris * 9;
    // THE CAP IS THE BUFFER'S SIZE, NOT A CEILING TO CARRY ACROSS. nextNode and
    // nextTri were just created exactly the size of the live set, so keeping the
    // old — larger — cap would break the one invariant the two allocation paths
    // rely on: allocNodes/allocTris treat the cap as room that exists, and grow()
    // copies `cap * UNIT` bytes out of the buffer it is replacing. A cap wider
    // than the buffer therefore hands out offsets no writeBuffer can reach (the
    // validation layer rejects the write and drops it) and makes the next grow()
    // read past the end of a buffer it believes is cap-long, which drops that
    // submit too — leaving the replacement arena zero-filled while every counter
    // still reports the live set. It was found chasing a dark picture that turned
    // out to be the patch loop above; the invariant is required on its own terms,
    // so it stays.
    nodeCap = Math.max(newNodes, 1);
    triCap = Math.max(newTris * 9, 9);
    freeNodes.length = 0;
    freeTris.length = 0;
    for (const s of live) {
      s.node = s.newNode;
      s.tri = s.newTri;
      delete s.newNode;
      delete s.newTri;
    }
    rebuildRoots();
    bindGroup = null;
    compactions++;
    compactMs = performance.now() - t0;
    retire(oldNode);
    retire(oldTri);
    retire(stage);
  }

  /**
   * Start a compaction if the arenas are mostly waste and one was asked for.
   * Pumped from the entry points that allocate, never from inside the allocation
   * path: compact() snapshots the live slots, and a half-applied syncStatic
   * would snapshot a set missing the slot it is mid-way through rebuilding.
   */
  function pumpCompact() {
    if (compacting || budgetExceeded) return;
    const wanted = compactWanted;
    compactWanted = false;
    if (!wanted && liveFraction() >= COMPACT_AT) return;
    if (!wanted && triUsed * 4 + nodeUsed * NODE_BYTES < COMPACT_MIN_BYTES) return;
    compacting = true;
    compact()
      .catch((e) => {
        console.warn('[raytrace] compaction failed, the arenas keep their fragmentation', e);
      })
      .finally(() => {
        compacting = false;
      });
  }

  /**
   * Rebase a built subtree's payload from the builder's local numbering onto
   * its arena slot, in the scratch it was just built into.
   *
   * The builder numbers nodes and triangles from zero and hands back a flat
   * tree; the arena is shared by every resident subtree, so BOTH halves of the
   * payload have to be shifted before they reach the GPU, and missing either is
   * silent. Left local, a subtree's children point at its own index and the
   * traversal descends into itself forever — a wedged GPU, not a wrong picture.
   * A leaf's triStart left local is worse, because it is not obvious: the shader
   * indexes the shared triangle buffer from 0 (`let start = n.triStart`), so the
   * leaf traces whatever sits at the HEAD of the buffer instead of its own soup.
   * A subtree allocated at offset 0 is the one case that works by accident,
   * which is why a wrong picture survives a suite built on one box.
   *
   * `triCount > 0` is what marks a leaf — an internal node writes 0 there — and
   * a leaf's child slots are unused, so the two cases are disjoint.
   *
   * THE TWO BASES ARE IN DIFFERENT UNITS, and that is the whole trick of this
   * function. `nodeBase` is a node INDEX: the node arena is one element per node,
   * so allocNodes' offset is the index. `triBase` is a FLOAT offset: the triangle
   * arena holds nine floats per triangle and allocTris walks it in floats, but a
   * leaf's triStart is a TRIANGLE index, because the shader computes
   * `(start + i) * 9u` itself. Hence the division. Adding triBase untouched put
   * the leaf nine times too far into the arena — past triUsed, into the zero fill
   * createBuffer leaves — and a run of zero floats is a degenerate triangle at
   * the origin: the subtree stayed resident in every counter and invisible to
   * every ray, which is what a wrong picture looks like when nothing throws.
   */
  function rebaseSlot(built, nodeBase, triBase) {
    const triBaseIdx = triBase / 9;
    for (let i = 0; i < built.nodeCount; i++) {
      const u = i * NODE_SLOTS + 6;
      if (outNodeU[u + 3] > 0) {
        outNodeU[u + 2] += triBaseIdx;
        continue;
      }
      outNodeU[u] += nodeBase;
      outNodeU[u + 1] += nodeBase;
    }
  }

  /**
   * Upload a freshly built subtree into its own slot, or return null when the
   * arenas could not take it. Null means the caller must retry the whole build
   * later — `allocNodes`/`allocTris` have already asked for a compaction, and
   * there is no partial state to clean up because nothing was written.
   */
  function uploadSlot(built) {
    const node = allocNodes(built.nodeCount);
    const tri = allocTris(built.triCount);
    // allocNodes can succeed where allocTris fails, and the node span that one
    // bumped is then owned by nobody — this returns null and the caller
    // records no slot. Not a leak: the failed allocTris has already asked for
    // a compaction (or halted), and compact() rebuilds nodeUsed as the sum of
    // the live slots, so the orphaned span is reclaimed by the next compaction.
    if (node < 0 || tri < 0) return null;
    rebaseSlot(built, node, tri);
    // One write covers both halves: outNodeU and outNodeF are two views of the
    // same 40 bytes per node, so the u32 view carries the box bits too.
    device.queue.writeBuffer(nodeBuf, node * NODE_BYTES, outNodeU.subarray(0, built.nodeCount * NODE_SLOTS));
    device.queue.writeBuffer(triBuf, tri * 4, outTri.subarray(0, built.triCount * 9));
    return { node, nodes: built.nodeCount, tri, tris: built.triCount };
  }

  /**
   * The root list, rewritten whenever the resident set changes. One entry per
   * live subtree: the stream chunks, the merged block mesh, the ground and the
   * hand-placed boxes — every slot that exists has to be in here or the tracer
   * never sees it, which is the same failure as not having uploaded it.
   */
  function rebuildRoots() {
    const need = slots.size + (blockSlot ? 1 : 0) + (groundSlot ? 1 : 0) + (boxSlot ? 1 : 0);
    if (need > rootCap) {
      const nextCap = Math.max(need * 2, rootCap * 2);
      if (nextCap > rootCeil) {
        // One root per resident subtree, so this needs a city of 32 million
        // chunks to reach; halting rather than throwing is still the rule.
        haltBudget('root list');
        return;
      }
      const next = device.createBuffer({
        size: nextCap * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        label: 'raytrace-roots',
      });
      retire(rootBuf);
      rootBuf = next;
      rootCap = nextCap;
      rootScratch = new Uint32Array(rootCap);
      bindGroup = null;
    }
    let i = 0;
    for (const s of slots.values()) rootScratch[i++] = s.node;
    if (blockSlot) rootScratch[i++] = blockSlot.node;
    if (groundSlot) rootScratch[i++] = groundSlot.node;
    if (boxSlot) rootScratch[i++] = boxSlot.node;
    rootCount = i;
    device.queue.writeBuffer(rootBuf, 0, rootScratch.subarray(0, i));
  }

  // --- mask ------------------------------------------------------------------

  function maskSizeFor() {
    const w = Math.max(1, Math.floor(window.innerWidth));
    const h = Math.max(1, Math.floor(window.innerHeight));
    const scale = Math.min(1, Math.sqrt(MASK_CAP / (w * h)));
    return [Math.max(1, Math.floor(w * scale)), Math.max(1, Math.floor(h * scale))];
  }

  function ensureMask() {
    const [w, h] = maskSizeFor();
    if (maskTexture && w === maskW && h === maskH) return;
    if (maskTexture) {
      // Deferred, for the reason retire() gives for buffers: a submitted
      // dispatch or the frame's draws may still reference the old view, and
      // GPUTexture.destroy() is immediate (vendor/three.webgpu.js:41216). Since
      // step 13b the mask is sampled by every ground and massing fragment every
      // frame, so the window for a use-after-free is the whole frame, not just
      // the dispatch. Freeing is the backend's job, not Texture.dispose()'s:
      // destroyTexture is the documented way to release the GPU texture
      // (:51178).
      const old = maskTexture;
      device.queue
        .onSubmittedWorkDone()
        .then(() => backend.destroyTexture(old))
        .catch(() => {});
    }
    maskW = w;
    maskH = h;
    groupsX = Math.ceil(w / 8);
    groupsY = Math.ceil(h / 8);
    maskTexture = new THREE.StorageTexture(w, h);
    // Pinned rather than left to the default: getFormat() returns
    // RGBA8UnormSRGB whenever the colour space is sRGB (vendor
    // :42414), and a storage texture whose real format disagrees with the
    // shader's declared rgba8unorm is a pipeline validation error, not a
    // colour cast.
    maskTexture.colorSpace = THREE.NoColorSpace;
    // And off rather than left on: Texture defaults generateMipmaps to true
    // (vendor/three.core.js:7480), so the manager below would allocate a full
    // mip chain the compute shader never writes — the dispatch only ever
    // touches level 0, and a sampled upper level would read zero-filled texels.
    // The composite samples with LinearFilter and never minifies into a mip
    // anyway (vendor/three.webgpu.js:52867, :52874).
    maskTexture.generateMipmaps = false;
    // Created through the TEXTURE manager, not backend.createTexture directly:
    // step 13b binds this texture in a node material, and the binding path
    // calls Textures.updateTexture on it (vendor/three.webgpu.js:8980), which
    // for a StorageTexture runs backend.createTexture again — and
    // textureUtils.createTexture throws 'Texture already initialized' when the
    // backend's own map already holds it (:41041-41051). The manager and the
    // backend keep separate WeakMaps, so creating behind the manager's back is
    // exactly that collision. Going through the manager makes it the one
    // creator; what it grants is the same set the direct call granted —
    // STORAGE_BINDING because isStorageTexture is set (:41107), and
    // TEXTURE_BINDING|COPY_DST|COPY_SRC unconditionally (:41104), the last
    // three being what the readback and the fragment-stage sample need.
    // getSize reads the {width, height} image a StorageTexture carries
    // (:10641-10647), so the allocation is the same one.
    renderer._textures.updateTexture(maskTexture);
    maskView = backend.get(maskTexture).texture.createView();
    bindGroup = null;
  }

  function ensurePipeline() {
    if (pipeline) return;
    layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format: 'rgba8unorm', access: 'write-only', viewDimension: '2d' },
        },
      ],
    });
    pipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        module: device.createShaderModule({ code: WGSL, label: 'raytrace' }),
        entryPoint: 'main',
      },
      label: 'raytrace',
    });
  }

  function ensureBindGroup() {
    if (bindGroup) return;
    if (!uniformBuf) {
      uniformBuf = device.createBuffer({
        size: uniformData.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        label: 'raytrace-frame',
      });
    }
    bindGroup = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: uniformBuf } },
        { binding: 1, resource: { buffer: nodeBuf } },
        { binding: 2, resource: { buffer: triBuf } },
        { binding: 3, resource: { buffer: rootBuf } },
        { binding: 4, resource: maskView },
      ],
    });
  }

  // --- lifecycle -------------------------------------------------------------

  function init() {
    backend = renderer.backend;
    device = backend && backend.device;
    if (!device || backend.isWebGPUBackend !== true) {
      // Renderer.init() swaps in the WebGL2 backend with a warn() instead of
      // throwing (vendor/three.webgpu.js:23149). There is no GPUDevice to build
      // a pipeline on, so the pass stays off rather than taking the page down.
      console.warn('[raytrace] no WebGPU device — the traced mask is off');
      enabled = false;
      return false;
    }
    ensurePipeline();
    ensureBuffers();
    ensureMask();
    initialised = true;
    return true;
  }

  /**
   * Diff the resident chunk meshes against the slots: build what appeared, free
   * what vanished, rewrite the root list. Called every frame from src/main.js
   * with `stream.group.children` — three's own array, so this is one Map
   * lookup per resident chunk (51 for Midtown) and nothing else until a chunk
   * actually changes.
   */
  function syncChunks(meshes) {
    if (!initialised) return;
    // A disabled pass does not build, and `enabled` is the one flag that covers
    // both ways this can be right: shadows are off (main.js polls
    // setEnabled(lighting.shadowsOn) every frame), or the budget is spent —
    // haltBudget clears enabled and setEnabled refuses to re-arm it. Without
    // this guard the halted case is a storm: measured at the 6 km radii wedge
    // (320 chunks, 9,689,417 triangles — DEBUG.setStreamRadii has no upper
    // clamp), the diff kept iterating stream.group.children and rebuilding +
    // re-uploading every subtree that failed to fit, hundreds of builds per
    // frame forever, because a chunk whose uploadSlot returned null is simply
    // not in `slots` and the next frame's diff reads it as new again. Skipping
    // is safe in both cases — the diff is stateless, so the frame the pass
    // comes back on rebuilds the whole resident set, and main.js orders
    // setEnabled ahead of this call so that frame syncs before it dispatches.
    if (!enabled) return;
    // A compaction rebuilds the arenas the slots point into, so the diff has to
    // wait for it: building against the old buffers while they are being
    // replaced would hand out offsets into a buffer that is about to be retired.
    // Deferring is free here — the diff is stateless, so the next frame sees the
    // same resident set and builds what this one skipped.
    pumpCompact();
    if (compacting) return;
    let changed = false;
    seen.clear();
    for (const mesh of meshes) {
      seen.add(mesh.uuid);
      if (slots.has(mesh.uuid)) continue;
      if (!mesh.geometry || !mesh.geometry.getAttribute('position')) continue;
      // A chunk built this frame has not been through scene.updateMatrixWorld
      // yet; chunk meshes are at the identity, but reading the matrix rather
      // than assuming it is what keeps a moved chunk correct.
      mesh.updateMatrixWorld();
      const t0 = performance.now();
      const built = buildSubtree([{ geometry: mesh.geometry, matrix: mesh.matrixWorld }]);
      const ms = performance.now() - t0;
      if (!built) continue;
      const slot = uploadSlot(built);
      // Null means the arenas could not take it and a compaction has been asked
      // for. The chunk is simply not in `slots`, so the next frame's diff sees it
      // as new and builds it again — there is no state to unwind.
      if (!slot) continue;
      slots.set(mesh.uuid, slot);
      buildMs = ms;
      // The streaming layer spends a budget per frame on building chunks, and
      // this build rides inside that frame: the figure that matters is the
      // worst single chunk, not the mean.
      if (ms > maxBuildMs) maxBuildMs = ms;
      totalBuildMs += ms;
      builds++;
      changed = true;
    }
    for (const [uuid, slot] of slots) {
      if (seen.has(uuid)) continue;
      freeSlot(slot);
      slots.delete(uuid);
      changed = true;
    }
    if (changed) rebuildRoots();
  }

  /**
   * The merged block mesh: the spike loader's one-mesh city, diffed the way
   * syncChunks diffs a stream, over a single identity.
   *
   * WHY IT IS A SEPARATE CALL. The two loaders end in different places in the
   * scene graph. A streamed chunk is a child of `stream.group`, so iterating
   * that array IS the diff; the block merges all 145 footprints of
   * assets/blocks/midtown.json into one mesh under its own group and is in no
   * chunk group at all. Without this call those buildings are in no slot, in no
   * root and trace nothing — which is what the user's report read as: the spiked
   * city cast no shadow anywhere, and a hand-placed box kept its sun shadow
   * indoors, because the box was traced and the building beside it was not.
   *
   * COST. Per frame: one property read (`block.mesh`) and one uuid compare, and
   * nothing else until the mesh changes — the same shape as syncChunks' per-chunk
   * Map lookup, over one mesh instead of 51. The build is NOT per frame: it is
   * one synchronous subtree over the whole merged geometry, 421959 triangles for
   * midtown.json, once per load, and it rides the counters every other subtree
   * build rides with unchanged semantics — buildMs is the build that just
   * finished, maxBuildMs the worst single build in the pass (for the block path
   * that is this build, not a mean over chunks), totalBuildMs the sum, builds
   * the count of builds.
   *
   * FAILURE. uploadSlot returning null means the arenas could not take it. The
   * old slot is freed first, so the block traces nothing rather than tracing the
   * building that used to be there — the fail-closed order syncStatic uses.
   * Nothing records the failure, though: blockAt takes a uuid only inside
   * `if (slot)`; the one other site is the `!mesh` teardown a re-load never
   * reaches. It keeps what it held — null on a first load, the previous block's
   * uuid on a re-load, block.load() swapping the mesh in one synchronous tick
   * so this never sees the null in between. The next frame retries regardless:
   * main.js calls this every frame, and the incoming uuid differs from what
   * it held, so the identity check below does not fire. The retry is bounded: a
   * failed allocNodes/allocTris either halts the pass (enabled = false, and the
   * guard below stops every caller) or asks for a compaction, and after a
   * compaction the arenas hold exactly the live set, so any request that fits
   * the ceiling succeeds. At most one extra build per compaction.
   */
  function syncBlock(mesh) {
    if (!initialised) return;
    // Same guard as the other two syncs, for the same two reasons: shadows are
    // off (main.js polls setEnabled(lighting.shadowsOn) every frame), or the
    // budget is spent and haltBudget has cleared enabled for good.
    if (!enabled) return;
    // Same deferral as syncChunks — a build writes into the arenas a compaction
    // is replacing — and free to skip here for the reason syncChunks' skip is
    // free: main.js calls this every frame, so the next call sees the same mesh.
    // pendingStatic exists for syncStatic because main.js only re-calls it when
    // the caster count moves; nothing of that kind can happen to the block.
    pumpCompact();
    if (compacting) return;
    const uuid = mesh ? mesh.uuid : null;
    // The whole steady state. blockAt is only ever assigned next to a live slot,
    // so an identity match means the slot is there and there is nothing to do.
    if (uuid === blockAt) return;
    if (!mesh) {
      freeSlot(blockSlot);
      blockSlot = null;
      blockAt = null;
      rebuildRoots();
      return;
    }
    if (!mesh.geometry || !mesh.geometry.getAttribute('position')) return;
    // A mesh built this frame has not been through scene.updateMatrixWorld yet.
    // buildChunkMesh leaves the block at the identity with matrixAutoUpdate off,
    // but reading matrixWorld rather than assuming it is what keeps a transformed
    // block correct, and it is what syncChunks does for the same reason.
    mesh.updateMatrixWorld();
    // Free the old slot BEFORE the new subtree is built and uploaded, for two
    // reasons: allocNodes/allocTris first-fit, so a re-load hands back the span
    // the previous block held instead of bumping the arena past it; and a build
    // or an upload that fails then leaves the block tracing NOTHING rather than
    // the building that used to be there — the fail-closed order syncStatic
    // uses. Every exit below goes through the one rebuildRoots().
    freeSlot(blockSlot);
    blockSlot = null;
    const t0 = performance.now();
    const built = buildSubtree([{ geometry: mesh.geometry, matrix: mesh.matrixWorld }]);
    const ms = performance.now() - t0;
    const slot = built ? uploadSlot(built) : null;
    blockSlot = slot;
    if (slot) {
      blockAt = uuid;
      buildMs = ms;
      if (ms > maxBuildMs) maxBuildMs = ms;
      totalBuildMs += ms;
      builds++;
    }
    // Failure or not: the old slot is gone, so the root list has to drop it or
    // the tracer keeps walking a node the free list has already handed to
    // somebody else.
    rebuildRoots();
  }

  /**
   * The static half: the ground quad and the hand-placed boxes. Two subtrees,
   * because they change on different signals — the ground rides with the player
   * every frame (src/world.js follow), the boxes change when the solid count
   * does — and the ground is rewritten in place rather than rebuilt.
   */
  function syncStatic(ground, casters) {
    if (!initialised || !ground) return;
    // Same rule as syncChunks: a disabled pass pays no build and no upload,
    // halted or not. What a skipped call costs changed in step 13b: the mask is
    // sampled every frame now, so a static half that stays stale stays visibly
    // stale — a removed box keeps casting its traced shadow. src/main.js holds
    // its caster-count gate back while the pass is disabled so the page's own
    // path cannot lose the rebuild, but a direct caller that syncStatics while
    // disabled still does.
    if (!enabled) return;
    // Same rule as syncChunks — a rebuild writes into the arenas a compaction is
    // replacing — but this one cannot just be skipped: src/main.js only calls
    // syncStatic when the caster COUNT moves, so a dropped call would leave a
    // stale static subtree for the rest of the page. It goes in pendingStatic and
    // updateFrame retries it.
    pumpCompact();
    if (compacting) {
      pendingStatic = { ground, casters: casters || null };
      return;
    }
    lastGround = ground;
    const t0 = performance.now();
    ground.updateMatrixWorld();
    const g = buildSubtree([{ geometry: ground.geometry, matrix: ground.matrixWorld }]);
    freeSlot(groundSlot);
    groundSlot = g ? uploadSlot(g) : null;
    groundAt = { x: ground.position.x, z: ground.position.z };
    let failed = !!g && !groundSlot;

    const list = (casters || []).filter((mesh) => mesh.geometry && mesh.geometry.getAttribute('position'));
    let b = null;
    if (list.length) {
      for (const mesh of list) mesh.updateMatrixWorld();
      b = buildSubtree(list.map((mesh) => ({ geometry: mesh.geometry, matrix: mesh.matrixWorld })));
    }
    freeSlot(boxSlot);
    boxSlot = b ? uploadSlot(b) : null;
    if (b && !boxSlot) failed = true;

    rebuildRoots();
    if (failed) {
      // The arenas are full and allocTris/allocNodes have asked for a compaction.
      // The slots freed above are free again and the retry rebuilds both halves
      // from source, so the only cost is the frames between here and then.
      pendingStatic = { ground, casters: casters || null };
      return;
    }
    pendingStatic = null;
    buildMs = performance.now() - t0;
    totalBuildMs += buildMs;
    builds++;
  }

  /**
   * The ground quad moved. Same 2 triangles and the same 1 node, so this is a
   * rebuild into scratch and a rewrite of the SAME slot — 112 bytes of
   * triangles and 80 of node, once per frame while walking, versus a full
   * static rebuild.
   */
  function refreshGround(ground) {
    ground.updateMatrixWorld();
    const built = buildSubtree([{ geometry: ground.geometry, matrix: ground.matrixWorld }]);
    if (!built || !groundSlot) return;
    if (built.nodeCount !== groundSlot.nodes || built.triCount !== groundSlot.tris) {
      // Not the shape the slot was cut for (a resized quad): cut a new one.
      freeSlot(groundSlot);
      groundSlot = uploadSlot(built);
      rebuildRoots();
      return;
    }
    // The fast path bypasses uploadSlot, which is where rebaseSlot() normally
    // runs, so it runs here instead: scratch is 0-based and the slot is at
    // groundSlot.node/tri in the shared arenas. Without it the ground's single
    // node points at arena nodes 0-1 — whatever was allocated there first, which
    // is nobody's ground once the arena has been recycled.
    rebaseSlot(built, groundSlot.node, groundSlot.tri);
    device.queue.writeBuffer(nodeBuf, groundSlot.node * NODE_BYTES, outNodeU.subarray(0, built.nodeCount * NODE_SLOTS));
    device.queue.writeBuffer(triBuf, groundSlot.tri * 4, outTri.subarray(0, built.triCount * 9));
  }

  function setEnabled(on) {
    // `budgetExceeded` is sticky: once the arena hit the device ceiling the pass
    // is off for the life of the page, and main.js polls this every frame, so
    // honouring it here is what keeps a stray lighting.setShadows(true) from
    // silently re-arming a dispatch whose buffers are gone.
    enabled = !!on && initialised && !budgetExceeded;
  }

  /**
   * One dispatch. Called before renderer.render(), so the mask the composite
   * (src/tracedmask.js) reads is the one this frame's camera produced.
   */
  function updateFrame() {
    if (!initialised) return;
    // The one entry point that runs every frame, so this is where a pending
    // compaction gets started (pumpCompact cannot start one from inside the
    // allocation path — it snapshots the live slots, and a syncStatic mid-flight
    // is not a settled set). While one is in flight the arenas, the root list and
    // the bind group are all being replaced, so the dispatch is skipped; the
    // skipped frame keeps the previous mask, which the composite then samples one
    // frame late — a single-frame artifact riding inside the compaction's own
    // hitch, and one the composite has no way to tell from a fresh mask.
    pumpCompact();
    if (pendingStatic && !compacting) {
      // syncStatic was called while a compaction was in flight and deferred. It
      // is retried here because src/main.js only calls it when the caster COUNT
      // moves, so nothing would ever call it again. The clear happens BEFORE the
      // retry rather than after it, so a disable landing between the deferral and
      // this frame drops the rebuild instead of deferring it once more:
      // syncStatic returns at its `!enabled` guard and the static half stays as
      // it was — the same loss the caster change documented at that guard costs,
      // and since step 13b a visible one: the mask is sampled every frame, so a
      // stale static half keeps tracing geometry that is no longer there until
      // the next caster change.
      const retry = pendingStatic;
      pendingStatic = null;
      syncStatic(retry.ground, retry.casters);
    }
    if (!enabled || compacting) return;
    ensureMask();
    ensureBindGroup();

    if (lastGround && (lastGround.position.x !== groundAt.x || lastGround.position.z !== groundAt.z)) {
      groundAt = { x: lastGround.position.x, z: lastGround.position.z };
      refreshGround(lastGround);
    }

    // The camera is not in the scene graph, so nothing updates its matrixWorld
    // until the renderer does it inside render() — one frame late. Doing it
    // here is what makes the mask match the camera of the frame it runs in, and
    // it is what keeps matrixWorldInverse current with it: Camera's override of
    // updateMatrixWorld recomputes the inverse from matrixWorld (checked equal
    // to it element-wise after this call).
    camera.updateMatrixWorld();
    // The VIEW matrix is the inverse of the camera's world matrix — the
    // world-to-camera transform, not the camera-to-world one — so VP is
    // projection * matrixWorldInverse and the unprojection is its inverse.
    // Feeding matrixWorld in instead puts every primary ray out of the eye
    // pointing the wrong way: measured with the eye at 1.7 m pitched 25° down,
    // the pixel over the ground 5 m ahead came back at +30.9° elevation instead
    // of -18.8°, and the mask traced sky where the box was (the ground's horizon
    // landed at row 482 of 600 instead of row 118).
    invVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).invert();

    lighting.sun.updateWorldMatrix(true, false);
    lighting.sun.target.updateWorldMatrix(true, false);
    sunPos.setFromMatrixPosition(lighting.sun.matrixWorld);
    sunTarget.setFromMatrixPosition(lighting.sun.target.matrixWorld);
    sunDir.copy(sunPos).sub(sunTarget);
    if (sunDir.lengthSq() < 1e-12) sunDir.set(0, 1, 0);
    sunDir.normalize();

    // Matrix4.elements is column-major, which is the layout WGSL's mat4x4
    // expects, so the 16 floats copy straight across.
    for (let i = 0; i < 16; i++) uniformData[i] = invVP.elements[i];
    uniformData[16] = camera.position.x;
    uniformData[17] = camera.position.y;
    uniformData[18] = camera.position.z;
    uniformData[19] = SUN_DISC_RAD;
    uniformData[20] = sunDir.x;
    uniformData[21] = sunDir.y;
    uniformData[22] = sunDir.z;
    uniformData[23] = AO_RADIUS;
    uniformData[24] = maskW;
    uniformData[25] = maskH;
    uniformU32[26] = rootCount;
    device.queue.writeBuffer(uniformBuf, 0, uniformData);

    const t0 = performance.now();
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(groupsX, groupsY);
    pass.end();
    device.queue.submit([enc.finish()]);
    submitMs = performance.now() - t0;
    dispatches++;

    // Coarse by design, and honest about what it measures: onSubmittedWorkDone
    // brackets everything queued so far — the tail of the previous frame's
    // render and any backlog behind it — and it is awaited on every 30th
    // dispatch only, because awaiting it every frame would serialise the
    // pipeline it is meant to measure. Measured at 1280x720 with the full
    // Midtown set resident (2.03 M tris) it read 447-463 ms, while the dispatch
    // alone, measured with the render loop stopped so nothing else is in the
    // queue, was 30.7-32.4 ms. The gap is the backlog a 60 fps loop builds when
    // a frame submits more work than the GPU drains, so read stats().queueMs as
    // "the queue is behind", never as the cost of one mask.
    if (dispatches % SAMPLE_EVERY === 0) {
      const start = performance.now();
      device.queue
        .onSubmittedWorkDone()
        .then(() => {
          const ms = performance.now() - start;
          gpuMs = gpuMs > 0 ? gpuMs * 0.8 + ms * 0.2 : ms;
        })
        .catch(() => {});
    }
  }

  function stats() {
    let tris = 0;
    for (const s of slots.values()) tris += s.tris;
    // The block rides in `tris`, and `chunks` stays the STREAM count. `tris` was
    // the per-frame-diffed half of the traced set (the stream chunks) and
    // `staticTris` the static half; the block is neither a chunk nor static, and
    // putting it in a third field would break the identity the compaction test
    // reads — triUsed is the sum over every live slot, so `tris + staticTris` has
    // to stay the whole live set for `triUsed === (tris + staticTris) * 9` to be
    // true. Additive is also what keeps the residency test green: it loads no
    // block, so blockSlot is null and `tris` is exactly the stream's own
    // triangle count there, as it always was.
    if (blockSlot) tris += blockSlot.tris;
    return {
      enabled,
      dispatches,
      // Named for what it brackets: everything queued so far — the tail of the
      // previous frame's render and any backlog — sampled on every 30th
      // dispatch, not the cost of one mask. It read 119.2 ms while the dispatch
      // alone measured 9.425 ms with the loop stopped; `submitMs` is the
      // dispatch's own CPU-side cost.
      queueMs: Number(gpuMs.toFixed(3)),
      submitMs: Number(submitMs.toFixed(3)),
      chunks: slots.size,
      tris,
      staticTris: (groundSlot ? groundSlot.tris : 0) + (boxSlot ? boxSlot.tris : 0),
      buildMs: Number(buildMs.toFixed(3)),
      maxBuildMs: Number(maxBuildMs.toFixed(3)),
      totalBuildMs: Number(totalBuildMs.toFixed(2)),
      builds,
      maskWidth: maskW,
      maskHeight: maskH,
      // --- arena occupancy ---------------------------------------------------
      // triUsed/triCap are FLOATS (9 per triangle), nodeUsed/nodeCap are node
      // counts, so `triUsed * 4 + nodeUsed * NODE_BYTES` is the arena in bytes
      // and `liveFraction()` is live over that. Below 1 is fragmentation, not a
      // leak: it is the free lists plus the bump pointer's dead tail, and
      // compaction is what takes it back to 1. The ceilings are the device's
      // (maxStorageBufferBindingSize, maxBufferSize), read at init.
      triUsed,
      triCap,
      triCeil,
      nodeUsed,
      nodeCap,
      nodeCeil,
      liveFraction: Number(liveFraction().toFixed(4)),
      budgetExceeded,
      compactions,
      compactMs: Number(compactMs.toFixed(2)),
    };
  }

  /**
   * Read the mask back. `backend.copyTextureToBuffer` (vendor/three.webgpu.js
   * :51196 -> textureUtils :41546) is the readback this environment is known to
   * support: it pads the row stride to 256 B, maps a COPY_DST|MAP_READ buffer
   * and unpads it, and resolves with a tightly packed Uint8Array. It costs one
   * submission and one mapAsync, so it is a test and measurement call, not a
   * per-frame one.
   */
  async function readMaskAsync(x = 0, y = 0, w = maskW, h = maskH) {
    if (!initialised) throw new Error('raytrace: readMaskAsync before init()');
    const ww = Math.max(0, Math.min(w, maskW - x));
    const hh = Math.max(0, Math.min(h, maskH - y));
    if (!ww || !hh) return new Uint8Array(0);
    return backend.copyTextureToBuffer(maskTexture, x, y, ww, hh, 0);
  }

  return {
    init,
    syncChunks,
    // `block.mesh`, or null when no block is loaded — one mesh, identity-diffed,
    // called every frame from src/main.js right after syncChunks.
    syncBlock,
    syncStatic,
    setEnabled,
    updateFrame,
    stats,
    readMaskAsync,
    // Both change without the caller's knowledge, so src/main.js re-reads them
    // every frame: ensureMask recreates the texture when the viewport aspect
    // moves the mask size, and `enabled` is the pass's real state — the master
    // flag AND initialised AND not budget-halted — which is what the composite's
    // toggle has to follow for a halted pass not to keep applying a frozen mask
    // to a moving camera.
    get maskTexture() {
      return maskTexture;
    },
    get enabled() {
      return enabled;
    },
  };
}