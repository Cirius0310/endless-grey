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
  },
};
