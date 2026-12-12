/**
 * The traced sun-visibility + AO mask (step 13a): src/raytrace.js, one raw WGSL
 * compute dispatch per frame over a CPU-built BVH of the resident geometry,
 * written to an rgba8 storage texture (R = the fraction of the sun's disc that
 * sees the texel, G = the fraction of the hemisphere unoccluded within 1 m).
 *
 * WHAT IS READ HERE AND HOW
 * Two ways, and the last test in the group uses the second. The mask itself is
 * read through the pass's own readback: `readMaskAsync(x, y, w, h)` goes
 * through `backend.copyTextureToBuffer`, which pads the row stride to 256 B,
 * maps a COPY_DST|MAP_READ buffer and resolves with a tightly packed RGBA
 * Uint8Array. It needs no presentation, so it works headlessly under either
 * renderer. Row 0 is the TOP of the image (NDC y = +1), which is how the shader
 * lays the texels out, so a world point becomes a pixel with
 * `px = (ndc.x * 0.5 + 0.5) * W`, `py = (0.5 - ndc.y * 0.5) * H`.
 *
 * The composite test (step 13b) reads the rendered FRAME instead: the page's
 * own scene and camera drawn to a small offscreen target and read back with
 * `readRenderTargetPixelsAsync` — the mechanism scripts/test/interior-light.js
 * established for this suite (three.webgpu.js:25808; the 256-byte row padding
 * is stripped at :41595 and the layout is top-to-bottom, the same row 0 = NDC
 * +1 convention as the mask). The mask is screen-space and `screenUV`
 * normalizes by the CURRENT target's size (three.tsl.js:16420-16424), so the
 * uv a fragment reads is a pure function of its NDC: the mask traced for the
 * 800x600 page stays aligned with a 320x240 target drawn by the same camera,
 * which is what makes a small, fast target a valid witness of the composite.
 *
 * THE SYNTHETIC WORLD, AND THE ARITHMETIC THAT PLACES ITS SAMPLES
 * One box and the ground quad is the smallest scene in which "shadowed", "open"
 * and "crease" are all measurable, and it is deterministic: no streaming, no
 * props, no fetch. The box is 2 x 2 m in footprint and 3 m tall at
 * x ∈ [-1, 1], z ∈ [-8, -6]; the eye is at 1.7 m (PLAYER_DEFAULTS.eyeHeight)
 * looking 25° down through a 75° vertical FOV.
 *
 *   sun az 180 / el 60  ->  the light travels (0, -0.866, +0.5), so the shadow
 *                          falls on the box's +Z face, toward the camera, and
 *                          reaches 3/tan(60°) = 1.73 m: z ∈ [-6, -4.27].
 *   sun az 180 / el 20  ->  the same azimuth, so the same side, but the shadow
 *                          now reaches 3/tan(20°) = 8.24 m: z ∈ [-6, +2.24].
 *
 * Those two numbers are the whole of the sun-direction test: a point at z = -1.5
 * is 0.73 m outside the high sun's shadow and 6.7 m inside the low one's, so the
 * same pixel flips from lit to dark when only the elevation changes. The samples
 * are chosen to sit well inside those strips and well inside the frustum — the
 * NDC of each is reported, and a point that had drifted off screen would show it
 * there rather than being read as a wrong texel.
 *
 * A 5x5 patch is averaged per sample rather than a single texel: one texel can
 * land on a silhouette edge, where a legitimate penumbra reads as a wrong
 * answer. `alphaMin` over the same patch is what makes that honest — alpha is
 * the shader's "a surface is here" flag, so a patch that is not all 255 is not
 * measuring the ground it claims to.
 *
 * THE FOUR WITNESS TESTS, AND WHY THE FIRST THREE CANNOT REPLACE THEM
 * The three tests above share one caster slot sitting at float 18 (triangle 2)
 * with 12 triangles, which is the one arena layout in which the two blockers
 * this step had are invisible: a leaf's un-rebased triangle window [0,108)
 * still contains the caster's own first ten triangles, and a free-list
 * remainder that is eight floats per triangle short only corrupts a slot when
 * a LATER batch cuts into it. So the group ends with witnesses that walk the
 * arena to a layout where each blocker changes the picture, and say in their own
 * comments which layout that is and what the chain must walk to reach it.
 * W1-W3 are ordered — W2 continues from where W1 leaves the arena, and W3
 * measures the occupancy the other two caused — and each one restores what it
 * changed.
 *
 * The fourth witness is for the one part of the step that no arena layout can
 * reach: compaction, which is the only code here that MOVES a live subtree, and
 * which pumpCompact refuses to run below 4 MiB of arena. It loads the city, so
 * it is also the slowest test in the group by a wide margin.
 *
 * WHERE THE GROUP IS NOT INDEPENDENT. harness.reset() reloads per group, not per
 * test, and one witness leans on that: W2's overlap at batch 5 needs the free
 * list W1 leaves behind. Cold — the same test alone under a name filter — batch
 * 4 bumps past the bogus remainder instead of taking it and batch 5's ground
 * first-fits a different entry, so the pre-fix allocator overlaps nothing there
 * and W2 passes with the remainder blocker reintroduced. W1 and the compaction
 * witness build their layouts from a page that has none, and bite cold.
 *
 * WHAT IS NOT ASSERTED HERE
 * No timing. The dispatch cost is a property of the machine (AGENTS.md: no
 * wall-clock performance assertions), so the measurements live in the step-13a
 * probe and the stats() counters are only compared against each other.
 */

/**
 * Page-side installer, evaluated by `ev(installProbe)` so it is serialised by
 * source and closes over nothing from this module. Installed once per test that
 * samples, because a group's reload is between groups, not between tests.
 *
 * sampleMask(points, sun) sets the sun, waits for the pass to have dispatched
 * with the current scene, and reports the mean R/G/A of a 5x5 patch at each
 * world point. The wait is on `dispatches`, not on a sleep: syncStatic and
 * setSun are both synchronous, and updateFrame() reads them on the next frame,
 * so two dispatches after the change is the exact condition — a fixed sleep is
 * either too short on a loaded machine or wasted on an idle one.
 */
function installProbe() {
  window.sampleMask = async function (points, sun) {
    const RT = __dev.raytrace;
    const cam = __dev.camera;
    if (sun) DEBUG.setSun(sun[0], sun[1]);
    const before = RT.stats();
    const t0 = performance.now();
    let waited = 0;
    while (waited < 8000) {
      const s = RT.stats();
      if (s.dispatches >= before.dispatches + 2) break;
      await new Promise((r) => setTimeout(r, 40));
      waited = performance.now() - t0;
    }
    // The camera is not in the scene graph, so nothing but the renderer and the
    // pass itself update it; project() reads matrixWorldInverse, and doing this
    // here removes any dependence on which ran last.
    cam.updateMatrixWorld();
    const s = RT.stats();
    const W = s.maskWidth;
    const H = s.maskHeight;
    const out = {
      // Reported first because everything else is meaningless without it: a page
      // that fell back to WebGLBackend has no GPUDevice, init() returns false,
      // and the mask reads as empty rather than as broken.
      webgpu: __dev.backend.isWebGPUBackend === true,
      mask: [W, H],
      staticTris: s.staticTris,
      chunks: s.chunks,
      // The wait's own evidence: dispatches between the poll taken before the
      // sun change and this one. The wait gives up after 8000 ms and samples
      // anyway, so without this a stalled pass would read as a stale mask that
      // happens to agree; the tests assert >= 2 — the exact condition the loop
      // waits for — and a timeout shows up as the number.
      dispatched: s.dispatches - before.dispatches,
      waitedMs: Math.round(waited),
      points: {},
    };
    for (const name of Object.keys(points)) {
      const p = points[name];
      const v = cam.position.clone();
      v.set(p[0], p[1], p[2]).project(cam);
      const px = Math.round((v.x * 0.5 + 0.5) * W);
      const py = Math.round((0.5 - v.y * 0.5) * H);
      const x0 = Math.max(0, Math.min(W - 5, px - 2));
      const y0 = Math.max(0, Math.min(H - 5, py - 2));
      const buf = await RT.readMaskAsync(x0, y0, 5, 5);
      let r = 0;
      let g = 0;
      let aMin = 255;
      let n = 0;
      for (let i = 0; i + 3 < buf.length; i += 4) {
        r += buf[i];
        g += buf[i + 1];
        if (buf[i + 3] < aMin) aMin = buf[i + 3];
        n++;
      }
      out.points[name] = {
        ndc: [+v.x.toFixed(3), +v.y.toFixed(3)],
        px: [px, py],
        lit: +(r / n / 255).toFixed(3),
        ao: +(g / n / 255).toFixed(3),
        alphaMin: aMin,
      };
    }
    return out;
  };
}

/**
 * The compaction witness's sample grid, and the arithmetic that places it.
 *
 * Distance-scaled, because a fixed grid is not enough once the frustum is the
 * whole city: the eye is at 1.7 m looking 25° down through a 75° vertical FOV on
 * an 800x600 viewport, so the horizontal half-angle is
 * atan(tan(37.5°) * 4/3) = 45.6° and a ground point d metres ahead is on screen
 * only for |x| <~ d. A point outside that is clamped to the mask edge by the
 * sampler, and twenty-five samples that all land on one corner texel witness
 * very little — which is what the first version of this test did, at
 * x ∈ [-20, 20] against z ∈ [-8, -32]. The 0.3d steps keep the lateral ones at
 * 0.6d, clear of the edge where a silhouette would read as a wrong texel.
 */
const CITY_PTS = {};
for (let i = 0; i < 5; i++) {
  const d = 6 + i * 4;
  for (let j = 0; j < 5; j++) CITY_PTS[`d${i}l${j}`] = [(j - 2) * 0.3 * d, 0, -d];
}

export default {
  group: 'raytrace',
  define({ test, ev }) {
    test('mask: a box shadows the ground, open ground stays lit, the crease loses AO', async () => {
      await ev(installProbe);
      const r = await ev(async () => {
        // The world, built here and torn down by the next test: one 2 x 2 x 3 m
        // box 6 m in front of the spawn, the eye at 1.7 m looking 25° down.
        __dev.solids.clear();
        __dev.solids.addBox(0, -7, 2, 2, 3);
        __dev.player.teleport(0, 0, 0);
        __dev.player.setLook(0, (-25 * Math.PI) / 180);
        DEBUG.setShadows(true);
        // shadow: inside the 1.73 m strip. open: 1.5 m to the side of it, so the
        // box cannot reach it and the sun's disc is unblocked. crease: 0.1 m from
        // the box's +Z face, the corner AO_RADIUS = 1 m is meant to darken.
        // plain: 4 m from anything, the reference AO of 1.0.
        return await window.sampleMask(
          {
            shadow: [0, 0, -5.0],
            open: [2.5, 0, -5.0],
            crease: [0, 0, -5.9],
            plain: [0, 0, -2.0],
          },
          [180, 60]
        );
      });
      const p = r.points;
      const inFrame = Object.values(p).every(
        (q) => Math.abs(q.ndc[0]) < 0.95 && Math.abs(q.ndc[1]) < 0.95 && q.alphaMin === 255
      );
      // staticTris is 2 (the ground quad) + 12 (one BoxGeometry): the proof the
      // static subtree was rebuilt with the box in it before anything was read.
      return inFrame &&
        r.dispatched >= 2 && // the pass really dispatched after the sun change
        r.staticTris === 14 &&
        r.chunks === 0 &&
        p.shadow.lit < 0.2 &&
        p.open.lit > 0.9 &&
        p.crease.ao < p.plain.ao - 0.15 &&
        p.plain.ao > 0.9
        ? true
        : r;
    });

    test('mask: a lower sun moves the shadow, same pixel flips from lit to dark', async () => {
      await ev(installProbe);
      const r = await ev(async () => {
        __dev.solids.clear();
        __dev.solids.addBox(0, -7, 2, 2, 3);
        __dev.player.teleport(0, 0, 0);
        __dev.player.setLook(0, (-25 * Math.PI) / 180);
        DEBUG.setShadows(true);
        // near: z = -1.5, i.e. 4.5 m in front of the box's +Z face. far: z = -5,
        // inside the high sun's 1.73 m strip and therefore shadowed at both
        // elevations — the control that says the flip at `near` is the shadow
        // moving and not the whole mask changing.
        const pts = { near: [0, 0, -1.5], far: [0, 0, -5.0] };
        const high = await window.sampleMask(pts, [180, 60]);
        const low = await window.sampleMask(pts, [180, 20]);
        return {
          high: high.points,
          low: low.points,
          highDispatched: high.dispatched,
          lowDispatched: low.dispatched,
          highMask: high.mask,
          lowMask: low.mask,
        };
      });
      // 3/tan(60°) = 1.73 m of shadow, 3/tan(20°) = 8.24 m: `near` is 2.77 m
      // past the first and 6.74 m short of the second reach.
      return r.highDispatched >= 2 &&
        r.lowDispatched >= 2 &&
        r.high.near.lit > 0.9 &&
        r.high.far.lit < 0.2 &&
        r.low.near.lit < 0.2 &&
        r.low.far.lit < 0.2 &&
        r.high.near.alphaMin === 255 &&
        r.low.near.alphaMin === 255
        ? true
        : r;
    });

    test('toggle: light shadows off stops the dispatch, on resumes it', async () => {
      const r = await ev(async () => {
        const RT = __dev.raytrace;
        DEBUG.setShadows(true);
        await new Promise((r) => setTimeout(r, 250));
        const on = RT.stats().dispatches;
        DEBUG.setShadows(false);
        // The rAF count is the liveness probe: `dispatches` standing still means
        // nothing on its own, because a page that stopped animating stands still
        // too. main.js polls lighting.shadowsOn every frame, so the ticks and
        // the frames are the same clock.
        const off = await new Promise((res) => {
          let raf = 0;
          const t0 = performance.now();
          const d0 = RT.stats().dispatches;
          const tick = () => {
            raf++;
            if (performance.now() - t0 >= 900) {
              res({ raf, from: d0, to: RT.stats().dispatches, ms: Math.round(performance.now() - t0) });
            } else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        // Back on BEFORE waiting, or the wait measures nothing: main.js polls
        // lighting.shadowsOn every frame, so the flag has to move first.
        DEBUG.setShadows(true);
        const t1 = performance.now();
        let resumed = off.to;
        let resumeMs = -1;
        while (performance.now() - t1 < 5000) {
          resumed = RT.stats().dispatches;
          if (resumed > off.to) {
            resumeMs = Math.round(performance.now() - t1);
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        // One more frame so `enabled` reflects the flag rather than the last
        // frame that ran with it off.
        await new Promise((r) => setTimeout(r, 120));
        return { on, off, resumed, resumeMs, enabledAfter: RT.stats().enabled };
      });
      // 900 ms of frames with the pass off, then the counter moving again. The
      // raf floor is 2 rather than something proportional to 60 fps because the
      // suite also runs on SwiftShader, where a frame is a third of a second.
      return r.off.to === r.off.from && r.off.raf >= 2 && r.resumed > r.off.to && r.enabledAfter === true
        ? true
        : r;
    });

    // --- W1: the geometry witness for the leaf-rebase blocker ----------------
    //
    // build() numbers the triangles inside one subtree from zero and writes that
    // local index into a leaf (`outNodeU[nu + 8] = triCursor`). uploadSlot()
    // rebased a node's two CHILD indices onto the slot's arena base and skipped
    // leaves, so a leaf kept its local triStart while the shader indexes the
    // SHARED triangle arena from zero (`let start = n.triStart`). Every subtree
    // allocated at a nonzero triangle offset therefore traced the arena head
    // instead of its own soup.
    //
    // WHY THE THREE TESTS ABOVE CANNOT SEE IT
    // Their single caster slot sits at float 18 (triangle 2) with 12 triangles,
    // so the un-rebased leaf window [0, 108) still contains the caster's own
    // first ten triangles: the shadow appears, the picture is merely wrong in a
    // way no assertion looks at. The blocker only becomes visible once the
    // victim's soup starts at or past 9·N floats — N its own triangle count —
    // so this test manufactures that layout through the public API and reads it.
    //
    // WHY THE CHAIN IS 20, 24, 24 TRIANGLES
    // Walked against the arena's real allocator (bump pointer, first-fit free
    // lists, free-then-upload order) from the state this group actually reaches
    // — page init with no casters, then the 12-triangle box the first test adds
    // — the chain
    //     syncStatic(ground, [filler])   20 tris
    //     syncStatic(ground, [S, T])     24 tris
    //     syncStatic(ground, [S, T] swapped)  24 tris
    // lands the caster soup at floats [306, 522). The un-rebased window is
    // [0, 216) and [0, 216) ∩ [306, 522) is empty, so under the blocker NEITHER
    // box is traced at all and both lanes read lit. The filler size is load-
    // bearing, not incidental: swept against the same allocator over 4..60 in
    // steps of 4, only 16 ([270, 486)) and 20 ([306, 522)) land clear of the
    // window; every other size — dead span 48..60 among them — puts the soup at
    // [126, 342), inside it, where the box's own first ten triangles would
    // still be traced and the witness would not bite. 20 is the shipped one:
    // 90 floats of clearance where 16 has 54.
    //
    // The filler is 20 triangles 12 m under the street. Its stale soup IS inside
    // the buggy window, but a sun ray starts at y = EPS and travels up, so a
    // triangle entirely below y = 0 can never occlude anything, and the primary
    // rays to these samples are still 5 m above it at its z. It exists to move
    // the bump pointer and nothing else.
    test('witness: a caster subtree away from the arena head traces its own soup, and swapping it swaps the shadow', async () => {
      await ev(installProbe);
      const r = await ev(async () => {
        const THREE = await import('three');
        const RT = __dev.raytrace;
        const ground = __dev.world.ground;
        const triCount = (g) => Math.floor((g.index ? g.index.count : g.getAttribute('position').count) / 3);
        // Not added to the scene: syncStatic reads geometry and matrixWorld and
        // nothing else, and a mesh that renders would change the picture the
        // mask is not being asked about.
        const mesh = (geo, x, y, z) => {
          const m = new THREE.Mesh(geo);
          m.position.set(x, y, z);
          m.updateMatrixWorld();
          return m;
        };
        __dev.player.teleport(0, 0, 0);
        __dev.player.setLook(0, (-25 * Math.PI) / 180);
        DEBUG.setShadows(true);

        const filler = [
          mesh(new THREE.BoxGeometry(2.4, 1.2, 2.4), 0, -12, -12), // 12 tris
          mesh(new THREE.OctahedronGeometry(1.4, 0), 0, -12, -12), //  8 tris
        ];
        // S is 1 m tall and T is 4 m, on opposite lanes 3.2 m apart. At sun
        // el 20° the shadow reach is h/tan(20°), measured from the box's +Z face
        // at z = -6 toward the camera: S reaches 1/0.36397 = 2.75 m, so its
        // strip is z ∈ [-6, -3.25], and T reaches 4/0.36397 = 10.99 m, so its
        // strip is z ∈ [-6, +4.99]. Both samples sit at z = -2.5: OUTSIDE S's
        // strip by 0.75 m and well inside T's. That is what makes the swap
        // visible — a point inside the short box's strip stays dark when the
        // tall box moves onto it, so only a point outside one and inside the
        // other can tell the two boxes apart.
        const S = mesh(new THREE.BoxGeometry(1.2, 1.0, 2.0), -1.6, 0.5, -7);
        const T = mesh(new THREE.BoxGeometry(1.2, 4.0, 2.0), 1.6, 2.0, -7);
        const PTS = { laneL: [-1.6, 0, -2.5], laneR: [1.6, 0, -2.5], mid: [0, 0, -2.5] };

        RT.syncStatic(ground, filler);
        RT.syncStatic(ground, [S, T]);
        const before = await window.sampleMask(PTS, [180, 20]);
        // The swap exchanges the LANES and keeps each box's own height, so both
        // stay on the ground and the triangle count — and therefore the arena
        // layout — is bit-identical. Only the soup's content moves.
        S.position.set(1.6, 0.5, -7);
        T.position.set(-1.6, 2.0, -7);
        S.updateMatrixWorld();
        T.updateMatrixWorld();
        RT.syncStatic(ground, [S, T]);
        const after = await window.sampleMask(PTS, [180, 20]);

        return {
          // The chain above is only a witness if the batches really are the size
          // it assumes; a three.js change to either geometry would silently turn
          // this into a test that cannot fail.
          tris: { filler: filler.reduce((n, m) => n + triCount(m.geometry), 0), S: triCount(S.geometry), T: triCount(T.geometry) },
          staticTris: before.staticTris,
          mask: before.mask,
          beforeDispatched: before.dispatched,
          afterDispatched: after.dispatched,
          waitedMs: before.waitedMs + after.waitedMs,
          before: before.points,
          after: after.points,
        };
      });
      const b = r.before;
      const a = r.after;
      // Every sample has to be on a surface and on screen, or the lit values are
      // readings of sky and the comparison means nothing.
      const framed = Object.values(b)
        .concat(Object.values(a))
        .every((q) => q.alphaMin === 255 && Math.abs(q.ndc[0]) < 0.95 && Math.abs(q.ndc[1]) < 0.95);
      // mid is the control: x = 0 is between the two footprints (S covers
      // x ∈ [-2.2,-1.0], T x ∈ [1.0,2.2]) at both ends of the test, so it is
      // lit either way and a mask that went dark everywhere cannot pass.
      return r.tris.filler === 20 &&
        r.tris.S === 12 &&
        r.tris.T === 12 &&
        r.staticTris === 26 && // 2 ground + 12 + 12: the caster batch really is in the static subtree
        r.beforeDispatched >= 2 && // both samples were read off a pass that ran after their sync
        r.afterDispatched >= 2 &&
        framed &&
        b.mid.lit > 0.9 &&
        a.mid.lit > 0.9 &&
        b.laneL.lit > 0.9 && // the short box is on the left and cannot reach z = -2.5
        b.laneR.lit < 0.2 && // the tall box is on the right and reaches z = +4.99
        a.laneL.lit < 0.2 && // ...and the dark region moved with it
        a.laneR.lit > 0.9
        ? true
        : r;
    });

    // --- W2: the geometry witness for the free-list remainder blocker --------
    //
    // allocTris counts TRIANGLES and the free list stores FLOAT offsets, nine
    // per triangle. Cutting `count` triangles out of a span pushed the remainder
    // at `off + count` instead of `off + count * 9`, i.e. count·8 floats short
    // of where the space actually starts — so the remainder overlapped the slot
    // that had just been cut from the same entry, and the next allocation to
    // take it wrote its soup over a live subtree's tail. allocNodes' identical-
    // looking line is correct only because a node is one unit wide.
    //
    // WHY STATIC BATCHES STAND IN FOR CHUNK EVICTION
    // The scenario the blocker needs is "free a span, allocate a smaller one
    // from it, then allocate again and land on the remainder". Chunk eviction
    // would do it, but syncChunks diffs stream.group.children every frame from
    // src/main.js, so a synthetic chunk would be freed by the next frame and
    // the layout would never settle. syncStatic is the same allocator on the
    // same free lists with a caller that does not re-diff, so the batches below
    // are the eviction proxy — five syncStatic calls, not two.
    //
    // WHY THE CHAIN IS 12, 24, 12, 24, 12
    // Same walk as W1, continued from where W1 leaves the arena, and simulated
    // against it. Two cuts are load-bearing, and the first is not this test's:
    // W1's second batch takes the 2 triangles its ground needs out of the
    // 12-triangle span at float 18, which under the pre-fix allocator leaves the
    // remainder at float 20 instead of 36, and it is THIS test's first batch
    // whose ground first-fits that entry — the second batch's ground finds an
    // exact span instead. The second cut is this test's own: batch 1 takes 12
    // triangles out of the freed 20-triangle filler span at 126, leaving the
    // remainder at float 138 instead of 234, i.e. free space claimed inside the
    // box soup that same batch wrote at [126,234). By batch 5 the ground is
    // handed that entry and written at [138,156), inside it. The box is uploaded
    // second, so the box wins and the ground's leaf (correctly rebased; W1's fix
    // is in place) traces box triangles the primary rays cannot reach. A miss
    // writes alpha 0 — "sky: nothing to shade" — so the tell is alphaMin, not
    // lit: a miss reports R = 255 and the point still reads as fully sunlit.
    // Five batches is not a floor: (12, 8, 8, 12) walks this same free list to
    // the same [138,156)-inside-[126,234) overlap at batch 4, and no three-batch
    // chain reproduces that exact pair from here (0 of 27,000 over sizes 2..60
    // step 2) — three batches can still overlap in other ways. The witness is
    // the layout, not the length.
    test('witness: a freed static span is handed back without overlapping the next subtree', async () => {
      await ev(installProbe);
      const r = await ev(async () => {
        const THREE = await import('three');
        const RT = __dev.raytrace;
        const ground = __dev.world.ground;
        const mesh = (geo, x, y, z) => {
          const m = new THREE.Mesh(geo);
          m.position.set(x, y, z);
          m.updateMatrixWorld();
          return m;
        };
        __dev.player.teleport(0, 0, 0);
        __dev.player.setLook(0, (-25 * Math.PI) / 180);
        DEBUG.setShadows(true);

        // Both 2 x 2 x 3, on the lanes the first test's box uses. At sun el 60°
        // the reach is 3/tan(60°) = 1.73 m, so each shadow strip is
        // z ∈ [-6, -4.27] and the samples at z = -5.0 sit inside it.
        const boxA = mesh(new THREE.BoxGeometry(2, 3, 2), -3.2, 1.5, -7);
        const boxB = mesh(new THREE.BoxGeometry(2, 3, 2), 3.2, 1.5, -7);
        const PTS = { left: [-3.2, 0, -5.0], right: [3.2, 0, -5.0] };

        // batch 1: boxA alone. This one is sampled because it has to be correct
        // for the last one to mean anything — "lit again" is only a claim about
        // a place that was dark.
        RT.syncStatic(ground, [boxA]);
        const first = await window.sampleMask(PTS, [180, 60]);
        // batches 2-4: two boxes, one, two. Each frees a span the next cuts into.
        RT.syncStatic(ground, [boxA, boxB]);
        RT.syncStatic(ground, [boxA]);
        RT.syncStatic(ground, [boxA, boxB]);
        // batch 5: boxB alone. boxA's lane has to be lit again.
        RT.syncStatic(ground, [boxB]);
        const last = await window.sampleMask(PTS, [180, 60]);

        return {
          mask: last.mask,
          firstDispatched: first.dispatched,
          lastDispatched: last.dispatched,
          waitedMs: first.waitedMs + last.waitedMs,
          first: first.points,
          last: last.points,
        };
      });
      const f = r.first;
      const l = r.last;
      return r.firstDispatched >= 2 &&
        r.lastDispatched >= 2 &&
        f.left.lit < 0.2 && // boxA shadows its own lane
        f.right.lit > 0.9 &&
        f.left.alphaMin === 255 &&
        l.right.lit < 0.2 && // boxB shadows its own lane ...
        l.left.lit > 0.9 && // ... and boxA's old lane is lit again
        l.left.alphaMin === 255 &&
        l.right.alphaMin === 255
        ? true
        : r;
    });

    // --- W3: occupancy sanity over the churn the two witnesses above caused ---
    //
    // The arenas are a monotonic bump plus two free lists, so their size follows
    // allocation HISTORY unless the freed spans are reused. stats() now reports
    // the occupancy (triUsed/triCap against the device ceilings read at init, and
    // liveFraction = live bytes over held bytes); this test is what says those
    // numbers are wired to real state rather than to constants, and that nothing
    // in the churn came near a ceiling.
    //
    // Compaction itself is not reachable from here: pumpCompact refuses below
    // COMPACT_MIN_BYTES = 4 MiB precisely so a handful of boxes cannot buy a
    // readback, and the arenas this group builds are a few kilobytes. The
    // compaction witness at the end of the group is the one that loads enough
    // geometry to trigger it — the residency test above does not, because at the
    // shipped radii the arenas come back exactly packed and compaction has
    // nothing to reclaim.
    test('witness: arena occupancy tracks the live set and stays inside the device ceiling', async () => {
      const r = await ev(async () => {
        const THREE = await import('three');
        const RT = __dev.raytrace;
        const ground = __dev.world.ground;
        const mesh = (geo, x, y, z) => {
          const m = new THREE.Mesh(geo);
          m.position.set(x, y, z);
          m.updateMatrixWorld();
          return m;
        };
        const pick = (s) => ({
          triUsed: s.triUsed,
          triCap: s.triCap,
          triCeil: s.triCeil,
          nodeUsed: s.nodeUsed,
          nodeCap: s.nodeCap,
          nodeCeil: s.nodeCeil,
          liveFraction: s.liveFraction,
          budgetExceeded: s.budgetExceeded,
          compactions: s.compactions,
          staticTris: s.staticTris,
          chunks: s.chunks,
        });
        const start = pick(RT.stats());
        const four = [-7.5, -2.5, 2.5, 7.5].map((x) => mesh(new THREE.BoxGeometry(2, 3, 2), x, 1.5, -7));
        // 48 triangles at once: more than any free span holds, so the bump
        // pointer has to move and this becomes the peak the rest is compared to.
        RT.syncStatic(ground, four);
        const big = pick(RT.stats());
        RT.syncStatic(ground, []); // nothing casts: every triangle held is waste
        const empty = pick(RT.stats());
        RT.syncStatic(ground, [four[0], four[1]]); // 24 triangles, out of the free lists
        const half = pick(RT.stats());
        // The restore batch has to be strictly larger than the empty one even
        // when the group started cold: harness.reset() reloads the page per
        // group and nothing before this test adds a solid — the startup addBox
        // is gated on ?box=1 — so `__dev.solids.casters` is [] and `end` would
        // measure the same arena as `empty`, failing the clause this test
        // exists to see for a reason that has nothing to do with occupancy.
        // Put one box through the real API and drop whatever earlier tests
        // left, so the batch is ours regardless of what ran before: the same
        // 2 x 2 x 3 box in the same lane the first test used, 12 triangles —
        // and the group ends with exactly one caster, as a full run has it.
        __dev.solids.clear();
        __dev.solids.addBox(0, -7, 2, 2, 3);
        RT.syncStatic(ground, __dev.solids.casters);
        const end = pick(RT.stats());
        return { start, big, empty, half, end };
      });
      // Occupancy has to fall when the live set is freed and rise when it is
      // rebuilt — a liveFraction that ignores the slots would still be in range.
      const moved = r.empty.liveFraction < r.start.liveFraction && r.end.liveFraction > r.empty.liveFraction;
      const inside = [r.start, r.big, r.empty, r.half, r.end].every(
        (s) =>
          s.budgetExceeded === false &&
          s.triUsed <= s.triCeil &&
          s.nodeUsed <= s.nodeCeil &&
          s.triUsed <= s.triCap &&
          s.liveFraction > 0 &&
          s.liveFraction <= 1
      );
      // The reuse claim: past the peak, shrinking and rebuilding never moves the
      // bump pointer, because every request is served out of a free span.
      const reused = r.empty.triUsed <= r.big.triUsed && r.half.triUsed <= r.big.triUsed && r.end.triUsed <= r.big.triUsed;
      return moved && inside && reused && r.end.staticTris > 0 && r.end.chunks === 0 ? true : r;
    });

    test('residency: the traced set is the resident set, and clearCity frees it', async () => {
      const r = await ev(async () => {
        const RT = __dev.raytrace;
        DEBUG.setShadows(true);
        const t0 = performance.now();
        await DEBUG.loadCity();
        const loadMs = Math.round(performance.now() - t0);
        // The traced set has to equal the resident set exactly: syncChunks runs
        // after stream.update() in the same frame, so a chunk mesh is in
        // stream.group.children before the diff that owns it — there is no frame
        // of lag to wait out, and any mismatch is a real leak or a missed free.
        let match = null;
        const tw = performance.now();
        while (performance.now() - tw < 30000) {
          const s = DEBUG.streamStats();
          const rt = RT.stats();
          if (s.chunksBuilt > 0 && rt.chunks === s.chunksBuilt && rt.tris === s.triangles) {
            match = {
              chunks: rt.chunks,
              tris: rt.tris,
              streamChunks: s.chunksBuilt,
              streamTris: s.triangles,
              drawCalls: s.drawCalls,
              ms: Math.round(performance.now() - tw),
            };
            break;
          }
          await new Promise((r) => setTimeout(r, 60));
        }
        const built = match ? RT.stats() : null;
        const t1 = performance.now();
        DEBUG.clearCity();
        let after = null;
        while (performance.now() - t1 < 10000) {
          after = RT.stats();
          if (after.chunks === 0 && after.tris === 0) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        return {
          loadMs,
          match,
          built: built && {
            staticTris: built.staticTris,
            builds: built.builds,
            totalBuildMs: built.totalBuildMs,
            maxBuildMs: built.maxBuildMs,
          },
          after: after && { chunks: after.chunks, tris: after.tris, staticTris: after.staticTris },
          clearMs: Math.round(performance.now() - t1),
        };
      });
      // The leak check is the second half: an evicted chunk whose slot stayed
      // allocated would keep its triangles traced forever, and `chunks` would
      // never come back to 0. staticTris does not — the ground and any
      // hand-placed box are not the streaming layer's to evict.
      return r.match &&
        r.match.chunks === r.match.streamChunks &&
        r.match.tris === r.match.streamTris &&
        r.match.chunks > 20 &&
        r.after &&
        r.after.chunks === 0 &&
        r.after.tris === 0 &&
        r.after.staticTris > 0
        ? true
        : r;
    });

    // THE ONE PART OF THIS STEP THE OTHER EIGHT TESTS CANNOT REACH.
    //
    // Compaction is the only code here that MOVES a live subtree: it copies the
    // triangle soup GPU-side and rewrites every node payload's child indices and
    // leaf triStarts against the slot's new offsets. Every other test in this
    // group runs on arenas a few kilobytes across, and pumpCompact refuses below
    // COMPACT_MIN_BYTES = 4 MiB precisely so a handful of boxes cannot buy a
    // readback — so a compaction that repacks the node arena wrongly is invisible
    // to all of them, and the residency test above does not reach it either: at
    // the shipped 420 m radii the arenas sit exactly packed (liveFraction 1.0),
    // which is the one layout where "nothing to reclaim" returns before any
    // payload is touched.
    //
    // It is not a hypothetical. The first version of the patch loop asked the OLD
    // arena which kind of node it was holding at the NEW offset — a different
    // slot's node whenever a slot moved, which is the whole point of compacting —
    // so leaves kept their old triangle offsets and internal nodes kept their old
    // child indices. Measured on a 51-chunk Midtown set with a standalone probe
    // driving the same diff by hand: 35,066 of 229,910 texels still hit, against
    // 229,910 before, with every counter unchanged, nothing on the console and no
    // page error. This test is what makes the suite see it — reintroducing the
    // bug fails it on the picture clause.
    //
    // THE TRIGGER IS A LEVEL, NOT AN EDGE, and the page's own loop is stopped for
    // it so the level can be read. Evicting 41 of the 51 resident chunks leaves
    // ~20% of a ~95 MB arena live, and pumpCompact() is called at the head of
    // every syncChunks and updateFrame until it fires — there is no frame in
    // which it can be missed. But main.js also calls syncChunks every frame with
    // the full resident set, so left running it rebuilds the evicted chunks in
    // the same breath and the repacked arena is gone before it can be observed:
    // the first version of this test measured triUsed after the rebuild and read
    // the full 18,278,478 floats back, which says nothing about whether the
    // packing happened. getAnimationLoop()/setAnimationLoop(null) around the
    // churn makes the diff hand-driven, so the repacked arena is a state that can
    // be read rather than a moment that has to be caught.
    //
    // What makes the picture the right witness is that compaction moves EVERY
    // slot, so a payload that is not rebased traces another subtree's geometry,
    // and the ground quad — one node, two triangles, the simplest subtree there
    // is — goes dark with it. The samples are 5x5 patches at twenty-five places
    // inside the frustum, distance-scaled so none of them is clamped to the mask
    // edge, and a miss reads as alphaMin < 255 or as a lit/dark flip in R.
    test('compaction: repacking the arenas leaves the traced picture identical', async () => {
      await ev(installProbe);
      const r = await ev(async (pts) => {
        const RT = __dev.raytrace;
        DEBUG.setShadows(true);
        // Pinned so the two samples project the same world points through the
        // same eye: the comparison is only meaningful if the camera did not move.
        __dev.player.teleport(0, 0, 0);
        __dev.player.setLook(0, (-25 * Math.PI) / 180);
        await DEBUG.loadCity();
        const wait = async (fn, ms) => {
          const t = performance.now();
          while (performance.now() - t < ms) {
            const v = fn();
            if (v) return v;
            await new Promise((res) => setTimeout(res, 60));
          }
          return null;
        };
        const resident = () => {
          const s = DEBUG.streamStats();
          const rt = RT.stats();
          return s.chunksBuilt > 0 && rt.chunks === s.chunksBuilt && rt.tris === s.triangles
            ? { chunks: rt.chunks, tris: rt.tris, triUsed: rt.triUsed, nodeUsed: rt.nodeUsed }
            : null;
        };
        const settled = await wait(resident, 30000);
        if (!settled) return { fail: 'the city never became resident', stats: RT.stats() };
        const before = await window.sampleMask(pts, [180, 20]);
        const c0 = RT.stats().compactions;
        const loop = __dev.renderer.getAnimationLoop();
        __dev.renderer.setAnimationLoop(null);
        try {
          // A tenth of the resident set: the other 41 lose their slots here, and
          // the arena keeps the bump pointer they were cut from.
          const keep = __dev.stream.group.children.slice(0, 10);
          RT.syncChunks(keep);
          const small = RT.stats();
          // The same call again changes nothing, so the only thing it does is run
          // pumpCompact() at its head — which is what starts the repack.
          RT.syncChunks(keep);
          const compacted = await wait(() => {
            const s = RT.stats();
            return s.compactions > c0 ? s : null;
          }, 30000);
          return {
            settled,
            before,
            small: { chunks: small.chunks, tris: small.tris, triUsed: small.triUsed, nodeUsed: small.nodeUsed, liveFraction: small.liveFraction },
            compacted: compacted && {
              compactions: compacted.compactions,
              chunks: compacted.chunks,
              tris: compacted.tris,
              staticTris: compacted.staticTris,
              triUsed: compacted.triUsed,
              triCap: compacted.triCap,
              nodeUsed: compacted.nodeUsed,
              nodeCap: compacted.nodeCap,
              liveFraction: compacted.liveFraction,
              compactMs: compacted.compactMs,
            },
          };
        } finally {
          __dev.renderer.setAnimationLoop(loop);
        }
      }, CITY_PTS);
      if (!r.compacted) return r;
      // Restarted, so the page rebuilds the 41 evicted chunks and dispatches
      // again; the second sample has to wait for that to settle.
      const rest = await ev(async (pts) => {
        const RT = __dev.raytrace;
        const wait = async (fn, ms) => {
          const t = performance.now();
          while (performance.now() - t < ms) {
            const v = fn();
            if (v) return v;
            await new Promise((res) => setTimeout(res, 60));
          }
          return null;
        };
        let again = null;
        const t = performance.now();
        while (performance.now() - t < 30000) {
          const s = DEBUG.streamStats();
          const rt = RT.stats();
          if (s.chunksBuilt > 0 && rt.chunks === s.chunksBuilt && rt.tris === s.triangles) {
            again = { chunks: rt.chunks, tris: rt.tris };
            break;
          }
          await new Promise((res) => setTimeout(res, 60));
        }
        const after = await window.sampleMask(pts, [180, 20]);
        const end = RT.stats();
        // Leave the group where it found it: no city, nothing traced.
        DEBUG.clearCity();
        const cleared = await wait(() => {
          const s = RT.stats();
          return s.chunks === 0 && s.tris === 0 ? s : null;
        }, 10000);
        return {
          again,
          after,
          end: {
            compactions: end.compactions,
            budgetExceeded: end.budgetExceeded,
            triUsed: end.triUsed,
            triCeil: end.triCeil,
            nodeUsed: end.nodeUsed,
            nodeCeil: end.nodeCeil,
          },
          cleared,
        };
      }, CITY_PTS);
      const out = { ...r, ...rest };
      // SEVEN guards, because a compaction witness has three ways to pass
      // silently and each needs its own: ran, sampled, repacked, exact,
      // identical, inside and onscreen — and the return also checks
      // `out.cleared`.
      //
      // ran: a compaction count that never moved would pass the picture
      // comparison by never having repacked anything.
      const ran = out.end.compactions > 0;
      // sampled: the pass dispatched twice after each sun change before either
      // picture was read. Both sampleMask calls time out at 8000 ms and read
      // anyway, so two stalled passes would compare two stale masks and
      // `identical` would pass by agreeing with itself.
      const sampled = out.before.dispatched >= 2 && out.after.dispatched >= 2;
      // repacked: the arena it produced is smaller than the one it started from —
      // ten chunks' worth of triangles out of fifty-one's — which is what
      // guarantees the surviving slots changed offset and therefore had to be
      // rebased at all.
      const repacked = out.compacted.triUsed < out.small.triUsed * 0.6;
      // exact: a compaction ends with the arenas holding the live set and nothing
      // else, so triUsed is (chunk triangles + static triangles) * 9 to the
      // float. A packing that mis-counted a slot — the unit mistake this whole
      // file keeps making — shows up here even if the picture happens to survive.
      const exact = out.compacted.triUsed === (out.compacted.tris + out.compacted.staticTris) * 9;
      // identical: the claim itself. Same scene, same eye, same sun, and the
      // same mask to the precision the sampler reports — lit and ao rounded to
      // three decimals, alphaMin exact — which is all the JSON comparison of
      // the two point sets can see; not a byte-for-byte claim about the texture.
      const identical =
        out.before.chunks === out.after.chunks &&
        out.before.staticTris === out.after.staticTris &&
        JSON.stringify(out.before.points) === JSON.stringify(out.after.points);
      // inside: nothing came near a device ceiling on the way.
      const inside =
        out.end.budgetExceeded === false && out.end.triUsed <= out.end.triCeil && out.end.nodeUsed <= out.end.nodeCeil;
      // onscreen: the sampler clamps an off-screen projection to the mask edge,
      // so a grid that drifted outside the frustum would still compare equal —
      // twenty-five samples of the same corner texel. Every point has to be
      // inside NDC for `identical` to mean twenty-five distinct places.
      const onscreen = Object.values(out.before.points).every((p) => Math.abs(p.ndc[0]) <= 1 && Math.abs(p.ndc[1]) <= 1);
      return ran && repacked && exact && sampled && identical && inside && onscreen && out.cleared ? true : out;
    });

    // --- step 13b: the composite itself ---------------------------------------
    //
    // Every test above reads the MASK. This one reads the FRAME: the page's own
    // scene and camera drawn to a small offscreen target, with the traced mask
    // active and with the composite disarmed, and the two pixel sets compared
    // at the same two points the group's first test proved the geometry for.
    // The box is addBox(0, -7, 2, 2, 3) — x ∈ [-1, 1], z ∈ [-8, -6], y ∈ [0, 3] —
    // and the sun at az 180 / el 60 travels (0, -0.866, +0.5), so its shadow
    // reaches 3/tan(60°) = 1.73 m past the +Z face: z ∈ [-6, -4.27]. The shadow
    // sample [0, 0, -5] sits inside that strip; the control [2.5, 0, -5] is
    // 1.5 m to the side, and the sun has no x-component, so no ray from it can
    // ever reach the box and its mask texel reads 1.0 in both channels.
    //
    // WHY A 320x240 TARGET AND NOT THE CANVAS
    // The mask is screen-space and screenUV normalizes by the CURRENT render
    // target's size (three.tsl.js:16420-16424), so the uv a fragment reads is a
    // pure function of its NDC — the mask traced for the 800x600 page stays
    // aligned with a 320x240 target drawn by the same camera. The readback is
    // the suite's established one (scripts/test/interior-light.js):
    // readRenderTargetPixelsAsync, top-to-bottom, row padding stripped. The
    // page's own loop may re-render the scene into the target at an await point
    // — same scene, same camera, same uniforms — and the queue is FIFO, so the
    // readback still sees the pixels this test's render submitted.
    //
    // WHAT EACH DIRECTION PROVES
    // on: shadows on, the pass dispatched twice after the scene settled, so
    // uTraced = 1 (main.js writes it from raytrace.enabled every frame) and the
    // shadow pixel carries the mask's R/G. off: DEBUG.setShadows(false) — the
    // existing knob — and the wait is on the pass REPORTING disabled, which
    // main.js polls in the same frame callback that writes the composite's
    // toggle, so observing it from a timeout means uTraced = 0 is committed.
    // mix(x, y, 0) is exactly x, so the control must come back unchanged and
    // the shadow pixel must not.
    test('composite: the traced mask darkens the shadowed pixel and leaves the sunlit control untouched', async () => {
      const r = await ev(async () => {
        const THREE = await import('three');
        const RT = __dev.raytrace;
        __dev.solids.clear();
        __dev.solids.addBox(0, -7, 2, 2, 3);
        // Self-sufficiency, with the same pair the occupancy witness uses. The
        // static half is synced HERE and not left to src/main.js's caster-count
        // gate, which only fires when the count MOVES: the witnesses above each
        // put one box through the real API and leave it, so the gate walks in at
        // 1 === 1 and never rebuilds, and the frames below would trace whatever
        // static half an earlier test happened to leave. This one is the same
        // 2 x 2 x 3 box in the same lane, so the count is unchanged — 14 static
        // triangles, 2 ground + 12 box — and the scene is ours either way.
        const ground = __dev.world.ground;
        RT.syncStatic(ground, __dev.solids.casters);
        __dev.player.teleport(0, 0, 0);
        __dev.player.setLook(0, (-25 * Math.PI) / 180);
        DEBUG.setSun(180, 60);
        DEBUG.setShadows(true);
        const before = RT.stats();
        const t0 = performance.now();
        let waited = 0;
        while (waited < 8000) {
          if (RT.stats().dispatches >= before.dispatches + 2) break;
          await new Promise((res) => setTimeout(res, 40));
          waited = performance.now() - t0;
        }
        const W = 320;
        const H = 240;
        const rt = new THREE.WebGLRenderTarget(W, H);
        const shoot = async () => {
          __dev.renderer.setRenderTarget(rt);
          __dev.renderer.render(__dev.scene, __dev.camera);
          const buf = await __dev.renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);
          __dev.renderer.setRenderTarget(null);
          return buf;
        };
        const on = await shoot();
        DEBUG.setShadows(false);
        const t1 = performance.now();
        let waitedOff = 0;
        while (waitedOff < 5000 && RT.stats().enabled !== false) {
          await new Promise((res) => setTimeout(res, 40));
          waitedOff = performance.now() - t1;
        }
        const off = await shoot();
        // Captured BEFORE restoring the toggle: st.enabled is the off-state
        // witness the assertion below asks for.
        const st = RT.stats();
        DEBUG.setShadows(true); // leave the group where it found it
        rt.dispose();
        // AGENTS.md: a test that builds a world tears it down. No city to
        // clear, so the dirt is this test's box: clear() empties the live
        // caster array in place. The syncStatic after it is a no-op while the
        // pass is disarmed — setEnabled runs in main.js's frame loop, not
        // DEBUG.setShadows — so the count gate frees the static half a frame
        // later (0 !== 1, shadowsOn true); the call stays for the armed case.
        __dev.solids.clear();
        RT.syncStatic(ground, __dev.solids.casters);
        // Project with the page camera and average a 3x3 patch: the mask's
        // bilinear sample already softens the silhouette by 1.4-2 screen px,
        // and one exact texel can land on that soft edge — the patch is what
        // keeps a half-pixel drift from reading as a wrong answer.
        const cam = __dev.camera;
        cam.updateMatrixWorld();
        const sample = (buf, p) => {
          const v = cam.position.clone();
          v.set(p[0], p[1], p[2]).project(cam);
          const qx = Math.round((v.x * 0.5 + 0.5) * W);
          const qy = Math.round((0.5 - v.y * 0.5) * H);
          let s = 0;
          let n = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const x = Math.max(0, Math.min(W - 1, qx + dx));
              const y = Math.max(0, Math.min(H - 1, qy + dy));
              const i = (y * W + x) * 4;
              s += buf[i] + buf[i + 1] + buf[i + 2];
              n += 3;
            }
          }
          return { lum: +(s / n).toFixed(2), ndc: [+v.x.toFixed(3), +v.y.toFixed(3)], px: [qx, qy] };
        };
        return {
          webgpu: __dev.backend.isWebGPUBackend === true,
          dispatched: st.dispatches - before.dispatches,
          staticTris: st.staticTris,
          enabledOff: st.enabled,
          waitedOn: Math.round(waited),
          waitedOff: Math.round(waitedOff),
          on: { shadow: sample(on, [0, 0, -5]), control: sample(on, [2.5, 0, -5]) },
          off: { shadow: sample(off, [0, 0, -5]), control: sample(off, [2.5, 0, -5]) },
        };
      });
      const inFrame = [r.on.shadow, r.on.control, r.off.shadow, r.off.control].every(
        (q) => Math.abs(q.ndc[0]) < 0.95 && Math.abs(q.ndc[1]) < 0.95
      );
      // 12/255 is the floor for "the composite did something": the sun at
      // intensity 2.2 against a hemisphere at 1.0 means the shadow pixel loses
      // most of its direct light when the mask's R goes to ~0 there, so the
      // floor only asks the drop to clear quantization, not to match a
      // predicted photometry. The control sits where the mask reads 1.0 in both
      // channels and mix(x, y, 0) is exactly x, so it must come back unchanged
      // — any move means the toggle leaked into pixels it should not touch.
      return r.webgpu &&
        r.dispatched >= 2 &&
        r.staticTris === 14 &&
        r.enabledOff === false &&
        inFrame &&
        r.off.shadow.lum > 0 &&
        r.on.shadow.lum < r.off.shadow.lum - 12 &&
        Math.abs(r.on.control.lum - r.off.control.lum) <= 1
        ? true
        : r;
    });

    // --- the fourth traced source: the merged block mesh ----------------------
    //
    // THE GAP THIS CLOSES. src/main.js used to call syncChunks(stream.group
    // .children) and nothing else per frame, and `block` — the spike loader —
    // merges all 145 footprints of assets/blocks/midtown.json into ONE mesh
    // under its own group. It is in no chunk group, so it was in no slot, in no
    // root, and traced nothing: the spiked city was drawn and collided but
    // occluded no sun and no sky. The user's report (shots/debug-20261212-
    // 102806.log: `block` loaded with 421959 triangles and `stream: null`) read
    // as "buildings cast no shadows anywhere, and a hand-placed box keeps its
    // sun shadow indoors" — the box was traced, the building beside it was not.
    // The stream path already had a witness for this (residency above); this is
    // the block path's, and it is the only test in the suite that loads a block
    // and reads a mask.
    //
    // WHY THE EYE MOVED, AND WHY THE FIXED CONTROL IS GONE. The first version of
    // this test stood at (-160, -140) looking 60° / -6° and asserted that the
    // ground point [-174.48, 0, -148.47] was lit in all three states. It read
    // R = 0, and the reason is geometry rather than the tracer: that point is
    // INSIDE the footprint of building 812938420 ("34th Street–Herald Square",
    // one 96-point ring, 16 305 m², 10 m tall), so from the moment the block is
    // traced the texel under it belongs to a mass and no sun sample can reach
    // it. The eye was no better placed. It is 3.56 m from that same station's
    // wall, whose outward normal (0.86, 0, 0.51) has dot(sunDir) = -0.043 at az
    // -35 / el 55 — the wall faces 2.5° away from the sun and self-shadows at a
    // grazing t ≈ 0.2 — and it fills ~72% of the frame vertically, which leaves
    // a ground strip whose sun rays are cut at 22-31 m by a neighbour. Sweeping
    // every yaw at that eye, the best lit share available anywhere in the frame
    // is 0.0634. There was no open-sun texel to control on, so the clause was
    // only ever true in the two states where nothing was traced.
    //
    // THE NEW VIEW, AND WHERE ITS NUMBERS COME FROM. Measured, not approximated:
    // the page's own buildBuildingGeometry + mergeGeometries soup (1 265 877
    // vertices -> 421 959 triangles, exactly info.triangles) pushed through a
    // port of buildSubtree's BVH and of the WGSL trace / hitTri / slab /
    // faceNormal / hash / disc sampling, at stride 1 over the whole 554x415
    // mask, at the eye this test now uses:
    //
    //   eye (20, 140), yaw 60°, pitch -12°, sun az -35 / el 55, eye y 1.7.
    //     loaded   alpha 0.9812   shaded 0.3514   lit 0.6486   fully lit 0.6478
    //     base     alpha 0.6386   shaded 0.0000
    //   The picture is bimodal — of 225 582 surface texels, 146 130 take all
    //   four sun samples and 79 267 take none, and 185 sit in between — so
    //   "lit" and "shaded" are not marginal here and the two bounds below are a
    //   band around one measured number rather than a margin on a guess:
    //   shaded >= 0.20 says the buildings really do cut the sun, lit >= 0.35
    //   says they do not swallow the frame. A tracer that shadowed everything
    //   would pass the first and fail the second, and vice versa.
    //
    // WHY THE EYE IS (20, 140). 12.5 m from the nearest footprint ring (minimum
    // segment-to-point over all 145 rings of the committed asset), so
    // solids.resolve — which main.js runs every frame at PLAYER_RADIUS 0.35 —
    // cannot move the camera out from under the traced view, and no supports
    // record covers the point, where supports.query answers the street (y = 0)
    // as its floor of last resort: the eye neither falls nor rides a lobby. It
    // is the roomiest of the candidate views whose measured shaded share is
    // >= 0.34 and whose alpha share is >= 0.90.
    //
    // WHAT THIS TEST CATCHES. One clause per failure mode:
    //   - the merged mesh never reaches the traced set  -> traced.chunks === 0
    //     with traced.tris >= info.triangles, and `rise`, which cannot move if
    //     the mesh casts nothing;
    //   - the traced picture is ALL shaded, the regression this test was written
    //     after (421 959 triangles in the arena, every hit texel R = 0)
    //     -> loaded.litFrac >= 0.35;
    //   - the block occludes nothing                    -> loaded.shadedFrac
    //     >= 0.20;
    //   - clearBlock leaks the slot                     -> dropped.tris === 0
    //     while staticTris is still > 0, and after.shadedFrac back at baseline;
    //   - "lit" read off the sky store                  -> the walk skips
    //     alpha === 0 before counting, and the CPU replica below re-derives the
    //     same texels from vertex data alone.
    //
    // THE CPU REPLICA, AND WHY IT LIVES IN THE TEST. Alongside the mask read, a
    // handful of texels are re-derived from scratch in JS: the shader's own
    // primary ray through the same invVP, the nearest hit brute-forced over the
    // mesh's position attribute read straight off the page (matrixWorld baked,
    // as buildSubtree bakes it), then the shader's own four sun-disc samples
    // with the same hash, cast from hit + n*EPS. No BVH and no shared code with
    // src/raytrace.js — that is the point. It is an independent path to the same
    // picture, so when the two disagree at the SAME texel the fault is in the
    // product and not in the view, which is the question this test exists to
    // settle. The per-texel comparison goes into the evidence object in every
    // run, pass or fail: a diagnostic that only prints when an assertion fails
    // is one you never see pass, and the next reader cannot tell a healthy
    // agreement from an untested one.
    //
    // WHY EVERY TRIANGLE RATHER THAN EVERY SEVENTH. A subset removes occluders,
    // and a removed occluder reads as lit, so a strided replica would call a
    // correctly shaded texel a miss and manufacture exactly the product fault
    // it is here to rule out. Six texels x five rays x 421 959 triangles is
    // ~13 M Möller–Trumbore tests, and the same loop measured over the asset's
    // own soup costs 11 ms per texel — the whole diagnostic is under a tenth of
    // a second, so there is no budget argument for approximating it.
    //
    // WHY THE PROBE TEXELS ARE CHOSEN FROM THE MASK. A 7x7 neighbourhood that is
    // all surface and all one verdict sits at least three texels from a
    // silhouette and from a shadow edge, and those are the only texels two
    // independent float paths — the GPU's f32 BVH walk against this f64 brute
    // force — are obliged to agree on. 22 587 of this view's texels qualify, so
    // the choice is not scarce, and three are taken from each verdict class,
    // spread across the frame.
    //
    // WHY THE RESIDENCY TEST STAYS GREEN. It loads no block, so blockSlot is
    // null and stats().tris is the sum over the stream slots exactly as it was —
    // `rt.tris === s.triangles` is untouched by the block riding in the same
    // field. The compaction witness's identity is untouched for the same reason,
    // and would hold with a block resident anyway: triUsed is the sum over every
    // live slot, and tris + staticTris is that sum.
    test('block: the merged massing mesh occludes the sun, and clearBlock frees it', async () => {
      const r = await ev(async () => {
        const RT = __dev.raytrace;
        // Reported rather than assumed: without a GPUDevice init() returns false,
        // `initialised` stays false and readMaskAsync throws — which would fail
        // the test for a reason that has nothing to do with the block.
        if (__dev.backend.isWebGPUBackend !== true) return { webgpu: false };
        DEBUG.setShadows(true);
        // Its own world, set up here and not inherited. harness.reset() runs
        // between GROUPS, and the test above leaves the sun at 180 / 60 with the
        // caster count where it put it; every one of the three reads below is a
        // function of the eye, the sun and the traced set, so all three are
        // pinned. clearCity first so `tris` can only be the block's.
        DEBUG.clearCity();
        __dev.solids.clear();
        const ground = __dev.world.ground;
        // Synced HERE and not left to main.js's caster-count gate, which only
        // fires when the count MOVES: it walks in at 0 === 0 and never rebuilds.
        RT.syncStatic(ground, __dev.solids.casters);
        __dev.player.teleport(20, 140, 0);
        __dev.player.setLook((60 * Math.PI) / 180, (-12 * Math.PI) / 180);
        DEBUG.setSun(-35, 55);

        // ---- the CPU replica: constants copied out of src/raytrace.js --------
        // Duplicated on purpose. A replica that imported the tracer's own
        // constants would agree with the tracer about everything except the
        // thing under test.
        const EPS = 0.01; // EPS: the shadow origin's lift off the surface
        const T_MIN = 0.0001; // the shader's T_MIN: below the float resolution of a 2000 m coordinate
        const SUN_FAR = 5000; // SUN_FAR
        const SUN_SAMPLES = 4; // SUN_SAMPLES
        const DISC = 0.00465; // SUN_DISC_RAD: the sun's angular radius, 0.00465 rad
        const TAU = Math.PI * 2;
        const V3 = __dev.camera.position.constructor;
        const M4 = __dev.camera.projectionMatrix.constructor;

        // hash(a, b, c) verbatim, u32 wrap and all: the jitter has to be the
        // same jitter or the four samples are not the same four rays.
        const hash = (a, b, c) => {
          let h = (Math.imul(a, 374761393) + Math.imul(b, 668265263) + Math.imul(c, 1440662683)) >>> 0;
          h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
          return Math.fround((h ^ (h >>> 16)) >>> 0) * (1 / 4294967296);
        };
        // perp(n): a unit vector perpendicular to n, the axis chosen as the one
        // least aligned with n so the cross product cannot vanish.
        const perp = (n) => {
          const useX = Math.abs(n[0]) < 0.57735; // 1/sqrt(3)
          const ax = useX ? 1 : 0;
          const ay = useX ? 0 : 1;
          const x = -n[2] * ay; // cross(n, a), a.z = 0
          const y = n[2] * ax;
          const z = n[0] * ay - n[1] * ax;
          const L = Math.hypot(x, y, z) || 1;
          return [x / L, y / L, z / L];
        };

        // The eye and the sun, taken the way updateFrame takes them: eye is
        // camera.position (the camera has no parent, so local IS world, and it
        // is what uniformData[16..18] carries), sunDir is normalize(sunPos -
        // sunTarget), and invVP is (projection * matrixWorldInverse)^-1. The
        // eye is captured when the probes run rather than when the test starts,
        // so it is the camera of the frame the mask being compared against came
        // from — teleport() and setLook() apply the camera synchronously and
        // nothing else moves it here (no keys, and teleport zeroes the head
        // bob), so the two are the same numbers either way.
        const cam = __dev.camera;
        let EYE = null;
        let IVP = null;
        const captureFrame = () => {
          cam.updateMatrixWorld();
          EYE = [cam.position.x, cam.position.y, cam.position.z];
          IVP = new M4()
            .multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
            .invert();
        };
        const lig = __dev.lighting;
        lig.sun.updateWorldMatrix(true, false);
        lig.sun.target.updateWorldMatrix(true, false);
        const sv = new V3()
          .setFromMatrixPosition(lig.sun.matrixWorld)
          .sub(new V3().setFromMatrixPosition(lig.sun.target.matrixWorld))
          .normalize();
        const SUN = [sv.x, sv.y, sv.z];
        const TU = perp(SUN);
        const TVv = (() => {
          const x = SUN[1] * TU[2] - SUN[2] * TU[1];
          const y = SUN[2] * TU[0] - SUN[0] * TU[2];
          const z = SUN[0] * TU[1] - SUN[1] * TU[0];
          const L = Math.hypot(x, y, z) || 1;
          return [x / L, y / L, z / L];
        })();
        // The i-th of the sun's stratified 2x2 disc samples at this texel.
        const sunSample = (px, py, i) => {
          const jx = hash(px, py, i * 2);
          const jy = hash(px, py, i * 2 + 1);
          const r = DISC * Math.sqrt(((i % 2) + jx) * 0.5);
          const a = TAU * ((Math.floor(i / 2) + jy) * 0.5);
          const ca = Math.cos(a) * r;
          const sa = Math.sin(a) * r;
          const x = SUN[0] + TU[0] * ca + TVv[0] * sa;
          const y = SUN[1] + TU[1] * ca + TVv[1] * sa;
          const z = SUN[2] + TU[2] * ca + TVv[2] * sa;
          const L = Math.hypot(x, y, z) || 1;
          return [x / L, y / L, z / L];
        };

        // World-space soup of one mesh: 9 floats per triangle, the same numbers
        // buildSubtree bakes into the arena (it is handed mesh.matrixWorld and
        // reads position.array raw, index * 3 — mirrored here exactly).
        const soup = (mesh) => {
          mesh.updateMatrixWorld();
          const g = mesh.geometry;
          const a = g.getAttribute('position');
          const gi = g.getIndex();
          const e = mesh.matrixWorld.elements;
          const ident =
            e[0] === 1 && e[5] === 1 && e[10] === 1 && e[15] === 1 &&
            e[1] === 0 && e[2] === 0 && e[3] === 0 && e[4] === 0 &&
            e[6] === 0 && e[7] === 0 && e[8] === 0 && e[9] === 0 &&
            e[11] === 0 && e[12] === 0 && e[13] === 0 && e[14] === 0;
          // The merged block is 1.27 M unindexed floats under an identity
          // matrix, where the whole job is a copy; the ground is a handful of
          // indexed vertices under a rotation and pays the general path.
          const copyable =
            ident && !gi && a.itemSize === 3 && a.array.BYTES_PER_ELEMENT === 4 &&
            a.count * 3 <= a.array.length;
          if (copyable) {
            return { pos: a.array.slice(0, a.count * 3), n: Math.floor(a.count / 3) };
          }
          const n = Math.floor((gi ? gi.count : a.count) / 3);
          const pos = new Float32Array(n * 9);
          const src = a.array;
          for (let t = 0, o = 0; t < n; t++, o += 9) {
            const k = t * 3;
            for (let j = 0; j < 3; j++) {
              // gi is the BufferAttribute, not its array — buildSubtree reads
              // part.idx.array (src/raytrace.js:659). gi[k+j] is undefined, and
              // the NaN it bakes is never rejected: every comparison against NaN
              // in the double-sided hitTri (:288) is false, so it wins every ray.
              const q = (gi ? gi.array[k + j] : k + j) * 3;
              const x = src[q];
              const y = src[q + 1];
              const z = src[q + 2];
              pos[o + j * 3] = ident ? x : e[0] * x + e[4] * y + e[8] * z + e[12];
              pos[o + j * 3 + 1] = ident ? y : e[1] * x + e[5] * y + e[9] * z + e[13];
              pos[o + j * 3 + 2] = ident ? z : e[2] * x + e[6] * y + e[10] * z + e[14];
            }
          }
          return { pos, n };
        };

        let SOUPS = null;
        let SOUP_TRIS = null;
        const soups = () => {
          if (SOUPS) return SOUPS;
          const bm = __dev.block.mesh;
          SOUPS = [];
          SOUP_TRIS = { block: 0, ground: 0, mesh: !!bm };
          if (bm) {
            const s = soup(bm);
            SOUPS.push(s);
            SOUP_TRIS.block = s.n;
          }
          const g = soup(ground);
          SOUPS.push(g);
          SOUP_TRIS.ground = g.n;
          return SOUPS;
        };

        // Nearest hit over every triangle of every soup — no BVH, no pruning
        // beyond the running best, which is the BVH's answer by definition.
        // Möller–Trumbore, double-sided, straight out of the WGSL hitTri.
        const nearest = (ox, oy, oz, dx, dy, dz, tmax) => {
          let best = tmax;
          let hitS = -1;
          let hitB = -1;
          const S = soups();
          for (let s = 0; s < S.length; s++) {
            const P = S[s].pos;
            const n = S[s].n;
            for (let i = 0; i < n; i++) {
              const b = i * 9;
              const x0 = P[b];
              const y0 = P[b + 1];
              const z0 = P[b + 2];
              const e1x = P[b + 3] - x0;
              const e1y = P[b + 4] - y0;
              const e1z = P[b + 5] - z0;
              const e2x = P[b + 6] - x0;
              const e2y = P[b + 7] - y0;
              const e2z = P[b + 8] - z0;
              const px = dy * e2z - dz * e2y;
              const py = dz * e2x - dx * e2z;
              const pz = dx * e2y - dy * e2x;
              const det = e1x * px + e1y * py + e1z * pz;
              if (det > -1e-12 && det < 1e-12) continue;
              const inv = 1 / det;
              const sx = ox - x0;
              const sy = oy - y0;
              const sz = oz - z0;
              const u = (sx * px + sy * py + sz * pz) * inv;
              if (u < 0 || u > 1) continue;
              const qx = sy * e1z - sz * e1y;
              const qy = sz * e1x - sx * e1z;
              const qz = sx * e1y - sy * e1x;
              const v = (dx * qx + dy * qy + dz * qz) * inv;
              if (v < 0 || u + v > 1) continue;
              const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
              if (t < T_MIN || t > best) continue;
              best = t;
              hitS = s;
              hitB = b;
            }
          }
          return hitS < 0 ? null : { t: best, s: hitS, b: hitB };
        };

        // One texel end to end. -1 for sky; otherwise how many of the sun's four
        // samples reach the sky, so 0 is a fully shaded texel — the same number
        // the mask's R channel carries, quartered and quantised to rgba8.
        const cpuTexel = (px, py, W, H) => {
          const S = soups();
          const q = new V3(((px + 0.5) / W) * 2 - 1, 1 - ((py + 0.5) / H) * 2, 1).applyMatrix4(IVP);
          let dx = q.x - EYE[0];
          let dy = q.y - EYE[1];
          let dz = q.z - EYE[2];
          const L = Math.hypot(dx, dy, dz);
          dx /= L;
          dy /= L;
          dz /= L;
          const h = nearest(EYE[0], EYE[1], EYE[2], dx, dy, dz, 1e30);
          if (!h) return -1;
          const P = S[h.s].pos;
          const b = h.b;
          // faceNormal (src/raytrace.js:435-441): the :440 flip orients the normal against the ray; unflipped, the origin self-hits.
          const ux = P[b + 3] - P[b];
          const uy = P[b + 4] - P[b + 1];
          const uz = P[b + 5] - P[b + 2];
          const vx = P[b + 6] - P[b];
          const vy = P[b + 7] - P[b + 1];
          const vz = P[b + 8] - P[b + 2];
          let fx = uy * vz - uz * vy;
          let fy = uz * vx - ux * vz;
          let fz = ux * vy - uy * vx;
          const fl = Math.hypot(fx, fy, fz) || 1;
          fx /= fl;
          fy /= fl;
          fz /= fl;
          if (fx * dx + fy * dy + fz * dz > 0) {
            fx = -fx;
            fy = -fy;
            fz = -fz;
          }
          const ox = EYE[0] + dx * h.t + fx * EPS;
          const oy = EYE[1] + dy * h.t + fy * EPS;
          const oz = EYE[2] + dz * h.t + fz * EPS;
          let lit = 0;
          for (let i = 0; i < SUN_SAMPLES; i++) {
            const sd = sunSample(px, py, i);
            if (!nearest(ox, oy, oz, sd[0], sd[1], sd[2], SUN_FAR)) lit++;
          }
          return lit;
        };

        // Settle, then read the WHOLE mask. One readMaskAsync over 554x415 rgba8
        // is ~921 KB and a few milliseconds of JS to walk, so the fraction is
        // measured over every texel rather than over a sample grid — and the
        // wait is on `dispatches`, not on a sleep, for the reason sampleMask
        // gives: the pass has to have run with the scene as it is now.
        const sample = async (ms, replica = false) => {
          const d0 = RT.stats().dispatches;
          const t0 = performance.now();
          let waited = 0;
          while (waited < ms) {
            if (RT.stats().dispatches >= d0 + 2) break;
            await new Promise((res) => setTimeout(res, 40));
            waited = performance.now() - t0;
          }
          const s = RT.stats();
          const W = s.maskWidth;
          const H = s.maskHeight;
          const buf = await RT.readMaskAsync(0, 0, W, H);
          let surf = 0;
          let shaded = 0;
          let full = 0;
          for (let i = 0; i + 3 < buf.length; i += 4) {
            if (buf[i + 3] === 0) continue; // sky: the shader stores (1, 1, 0, 0)
            surf++;
            // R is lit / SUN_SAMPLES with SUN_SAMPLES = 4, so it is quantised to
            // {0, 64, 128, 191, 255} and `< 51` selects exactly one value: no
            // sample of the sun's disc sees this texel.
            if (buf[i] < 51) shaded++;
            else if (buf[i] === 255) full++;
          }
          // The replica half, and only in the state it is about: the block has
          // to still be resident for its soup to exist, and the mask has to be
          // the one being compared against.
          let cpu = null;
          if (replica) {
            captureFrame();
            soups();
            // A texel is a probe when its 7x7 neighbourhood is all surface and
            // all one verdict, i.e. three texels clear of any silhouette or
            // shadow edge — the only texels two independent float paths owe the
            // same answer.
            const at = (x, y) => {
              const i = (y * W + x) * 4;
              return buf[i + 3] === 0 ? -1 : buf[i] < 51 ? 0 : 1;
            };
            const flat = (x, y, v) => {
              for (let dy = -3; dy <= 3; dy++) {
                for (let dx = -3; dx <= 3; dx++) if (at(x + dx, y + dy) !== v) return false;
              }
              return true;
            };
            const pickLit = [];
            const pickDark = [];
            for (let y = 4; y < H - 4; y += 3) {
              for (let x = 4; x < W - 4; x += 3) {
                const v = at(x, y);
                if (v < 0 || !flat(x, y, v)) continue;
                (v ? pickLit : pickDark).push(y * W + x);
              }
            }
            // Three from each class, spread along the scan instead of taken off
            // the top-left corner, which is one flat region of one verdict.
            const take = (list, k) => {
              const out = [];
              for (let i = 0; i < k && list.length; i++) {
                out.push(list[Math.min(list.length - 1, Math.floor(((i + 0.5) * list.length) / k))]);
              }
              return out;
            };
            const spots = [...take(pickLit, 3), ...take(pickDark, 3)];
            const probes = spots.map((ix) => {
              const x = ix % W;
              const y = (ix - x) / W;
              const g = buf[(y * W + x) * 4];
              const c = cpuTexel(x, y, W, H);
              // The verdicts, not the sample counts: one of four sun samples
              // flipping at an edge is float noise, a texel changing side is
              // not. A CPU miss on a texel the mask says is a surface counts
              // against too — that is a different picture, not a quieter one.
              return { px: x, py: y, gpuR: g, cpuLit: c, ok: c >= 0 && (c === 0) === (g < 51) };
            });
            cpu = {
              mesh: SOUP_TRIS.mesh,
              blockTris: SOUP_TRIS.block,
              groundTris: SOUP_TRIS.ground,
              total: probes.length,
              agree: probes.filter((p) => p.ok).length,
              litProbes: probes.filter((p) => p.cpuLit > 0).length,
              probes,
            };
          }
          return {
            mask: [W, H],
            bytes: buf.length,
            surf,
            shaded,
            full,
            shadedFrac: surf ? +(shaded / surf).toFixed(4) : 0,
            // litFrac is the complement of shadedFrac by construction; the pair
            // is the assertion, a band around one measured number.
            litFrac: surf ? +((surf - shaded) / surf).toFixed(4) : 0,
            fullFrac: surf ? +(full / surf).toFixed(4) : 0,
            alphaFrac: +(surf / (W * H)).toFixed(4),
            cpu,
            dispatched: RT.stats().dispatches - d0,
            waitedMs: Math.round(waited),
            stats: {
              chunks: s.chunks,
              tris: s.tris,
              staticTris: s.staticTris,
              builds: s.builds,
              maxBuildMs: s.maxBuildMs,
              budgetExceeded: s.budgetExceeded,
              triUsed: s.triUsed,
              triCeil: s.triCeil,
            },
          };
        };
        // Condition-bounded, the residency test's shape: poll stats() for the
        // state, do not sleep for a duration.
        const waitFor = async (fn, ms) => {
          const t = performance.now();
          while (performance.now() - t < ms) {
            const v = fn();
            if (v) return v;
            await new Promise((res) => setTimeout(res, 60));
          }
          return null;
        };

        const base = await sample(8000);
        const info = await DEBUG.loadBlock();
        if (!info) return { webgpu: true, info: false, base };
        // The block's own triangles in `tris`, with no chunk in the way: this is
        // the stats half of the claim, and it is what says the mesh reached the
        // BVH rather than the picture changing for some other reason.
        const traced = await waitFor(
          () => {
            const s = RT.stats();
            return s.chunks === 0 && s.tris >= info.triangles ? s : null;
          },
          30000
        );
        if (!traced) {
          return { webgpu: true, fail: 'the block never entered the traced set', info, stats: RT.stats() };
        }
        const loaded = await sample(8000, true);
        DEBUG.clearBlock();
        const dropped = await waitFor(() => {
          const s = RT.stats();
          return s.chunks === 0 && s.tris === 0 ? s : null;
        }, 10000);
        const after = await sample(8000);
        // AGENTS.md: a test that builds a world tears it down. The block is gone;
        // what is left is the static half this test synced, so re-sync it empty
        // rather than handing the next group a caster list that no longer exists.
        __dev.solids.clear();
        RT.syncStatic(ground, __dev.solids.casters);
        return {
          webgpu: true,
          info: {
            buildings: info.buildings,
            triangles: info.triangles,
            drawCalls: info.drawCalls,
            tallest: info.tallest,
          },
          traced: { chunks: traced.chunks, tris: traced.tris, builds: traced.builds },
          dropped: dropped && { chunks: dropped.chunks, tris: dropped.tris, staticTris: dropped.staticTris },
          base,
          loaded,
          after,
        };
      });
      if (!r.webgpu) return r;
      if (r.info === false || r.fail) return r;
      // rise: the differential the test exists for. Measured 0.3514 at this view
      // (loaded 0.3514, after 0.0000 — with only the ground traced nothing
      // casts, so `after` is the baseline by construction).
      const rise = r.loaded.shadedFrac - r.after.shadedFrac;
      const cpu = r.loaded.cpu;
      return r.base.dispatched >= 2 &&
        r.loaded.dispatched >= 2 &&
        r.after.dispatched >= 2 &&
        // OCCLUSION. 0.20 against a measured 0.3514: were the merged mesh to
        // stop reaching the traced set this falls to the cleared baseline of 0.
        r.loaded.shadedFrac >= 0.2 &&
        // ... AND THE ALL-SHADED GUARD. 0.35 against a measured 0.6486. The two
        // together are a band, 0.20 <= shaded <= 0.65, around one measured
        // number: a tracer that shadowed every hit texel — the failure this test
        // was written after, with all 421 959 triangles sitting in the arena —
        // satisfies the clause above and fails this one, and a tracer that lit
        // everything fails the one above.
        r.loaded.litFrac >= 0.35 &&
        rise >= 0.15 &&
        // fell back: the slot was freed, not merely left standing behind the
        // baseline. 0.02 is the tolerance for a texel or two of quantisation.
        r.after.shadedFrac <= r.base.shadedFrac + 0.02 &&
        // second channel of the same claim: tracing the buildings turns sky
        // texels into surface texels. 0.85 against a measured 0.9812.
        r.loaded.alphaFrac >= 0.85 &&
        r.loaded.alphaFrac > r.base.alphaFrac &&
        // THE REPLICA. It has to have read the geometry that was uploaded —
        // blockTris is info.triangles exactly, which is what stops the
        // comparison from being two different pictures — and the two paths have
        // to agree on interior texels. At most two disagreements out of six is
        // the slack for a sun sample grazing an edge, f32 over there and f64
        // here; a product fault that shaded lit texels would miss on most of
        // them, not on two.
        cpu &&
        cpu.mesh === true &&
        cpu.blockTris === r.info.triangles &&
        cpu.total >= 4 &&
        cpu.litProbes >= 1 &&
        cpu.agree >= cpu.total - 2 &&
        // the stats half: the merged mesh's own triangle count is in `tris`,
        // attributed to the block and not to a chunk
        r.info.triangles > 100000 &&
        r.info.drawCalls === 1 &&
        r.traced.chunks === 0 &&
        r.traced.tris >= r.info.triangles &&
        r.dropped &&
        r.dropped.tris === 0 &&
        r.dropped.staticTris > 0 &&
        // the block is 421959 triangles and must not have come near a ceiling
        r.after.stats.budgetExceeded === false &&
        r.after.stats.triUsed <= r.after.stats.triCeil
        ? true
        : r;
    });
  },
};
