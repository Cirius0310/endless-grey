/**
 * Chunk streaming (src/stream.js, src/chunks.js): the city is loaded as an
 * index of chunks and only the ones near the player stay resident. These
 * assertions cover the parts that fail silently — a residency rule that
 * thrashes, per-chunk colliders that leak on eviction, a build queue that
 * outruns the frame budget, and a tileset whose contents stop matching the
 * lattice the runtime looks them up by.
 *
 * The tileset under assets/blocks/midtown-tiles/ is ~4500 real buildings over
 * 2.5 km, split into 128 m tiles by scripts/fetch-block.js --tile=128 using the
 * same src/chunks.js the runtime reads.
 */
const TILESET = 'assets/blocks/midtown-tiles/index.json';
const BLOCK = 'assets/blocks/midtown.json';

export default {
  group: 'stream',
  define({ test, ev, sleep, page }) {
    test('chunk grid: keys, rects and membership are self-consistent', async () => {
      const r = await ev(async () => {
        const m = await import('./src/chunks.js');
        const g = m.createChunkGrid(128);
        const roundTrip = m.parseChunkKey(g.keyAt(-300, 900));
        const rect = g.rectOf(roundTrip.cx, roundTrip.cz);
        // A footprint whose centroid is at (130, 130) belongs to chunk (1,1), not (0,0).
        const one = m.chunkOfBuilding(
          { rings: [[[120, 120], [140, 120], [140, 140], [120, 140], [120, 120]]] },
          g
        );
        return {
          size: g.size,
          origin: g.keyAt(0, 0),
          roundTrip,
          rectSpans: rect.maxX - rect.minX === 128 && rect.maxZ - rect.minZ === 128,
          rectAligned: rect.minX % 128 === 0 && rect.minZ % 128 === 0,
          one,
          // distance to a rect is 0 inside and the gap outside
          inside: m.distanceToRect(5, 5, { minX: -10, maxX: 10, minZ: -10, maxZ: 10 }),
          outside: m.distanceToRect(30, 0, { minX: -10, maxX: 10, minZ: -10, maxZ: 10 }),
        };
      });
      return r.size === 128 &&
        r.origin === '0,0' &&
        r.roundTrip.cx === -3 &&
        r.roundTrip.cz === 7 &&
        r.rectSpans &&
        r.rectAligned &&
        r.one === '1,1' &&
        r.inside === 0 &&
        Math.abs(r.outside - 20) < 1e-9
        ? true
        : r;
    });

    test('a building lands in exactly one chunk (no double extrusion)', async () => {
      const r = await ev(async () => {
        const m = await import('./src/chunks.js');
        const g = m.createChunkGrid(128);
        // A footprint straddling the x=0 and z=0 lattice lines: the case that would
        // be drawn into four chunks if membership were "every chunk it overlaps".
        const big = {
          rings: [[[-40, -40], [40, -40], [40, 40], [-40, 40], [-40, -40]]],
          height: 30,
        };
        const assigned = m.assignBuildings([big, big, big], g);
        let owners = 0;
        for (const c of assigned.values()) owners += c.buildings.length;
        return { chunks: assigned.size, owners, keys: [...assigned.keys()] };
      });
      // Three copies of one footprint, all assigned to the same single chunk.
      return r.chunks === 1 && r.owners === 3 ? true : r;
    });

    test('tileset index loads and keeps only a fraction resident', async () => {
      const s = await ev((url) => DEBUG.loadCity(url), TILESET);
      await ev(() => DEBUG.clearCity());
      if (!s) return 'no stats';
      // 51 of 320 tiles is the measured resident set at the default 420 m radius;
      // the point of the assertion is that it is a minority, not the exact count.
      const frac = s.chunksBuilt / s.chunksTotal;
      return s.kind === 'tileset' &&
        s.chunksTotal > 200 &&
        s.chunksBuilt > 20 &&
        frac < 0.35 &&
        s.chunksErrored === 0 &&
        s.buildingsResident < s.buildingsTotal * 0.5
        ? true
        : s;
    });

    test('streamed geometry is identical to the spike loader', async () => {
      // The two loaders share src/massing.js, so the same asset must produce the
      // same triangle count through either. This is what stops the shared extrusion
      // from drifting into "the streamed city looks slightly different".
      // NB: BLOCK is a module-level const, so it has to be passed in as an argument.
      const spike = await ev((b) => DEBUG.loadBlock(b), BLOCK);
      await ev(() => DEBUG.clearBlock());
      const streamed = await ev(async (url) => {
        await DEBUG.loadCity(url);
        DEBUG.setStreamRadii({ load: 99999, unload: 100000 });
        __dev.stream.flush();
        return __dev.stream.stats();
      }, BLOCK);
      await ev(() => DEBUG.clearCity());
      // Reset the radii: load() reads them at load time, so leaving 99999 behind
      // would make every later test stream the whole city instead of a slice.
      await ev(() => DEBUG.setStreamRadii({ load: 420, unload: 520 }));
      if (!spike || !streamed) return { spike, streamed };
      return spike.triangles === streamed.triangles &&
        spike.buildings === streamed.buildingsResident &&
        streamed.buildingsSkipped === 0
        ? true
        : { spike: spike.triangles, streamed: streamed.triangles };
    });

    test('colliders follow residency and do not leak on eviction', async () => {
      const r = await ev(async (url) => {
        // Radii first: load() evaluates residency against whatever is configured,
        // so setting them afterwards would measure a different policy than intended.
        DEBUG.setStreamRadii({ load: 420, unload: 520 });
        await DEBUG.loadCity(url);
        // stats().colliders counts the per-building prisms; the global solids count
        // also carries the step-6 railing boxes, so the prism count is the figure
        // that must track the resident set exactly.
        const a = { solids: __dev.stream.stats().colliders, resident: __dev.stream.stats().buildingsResident };
        // Jump 1.2 km away: a different part of the city, so the old set is evicted
        // and a new one built. Colliders must track the resident set exactly.
        DEBUG.teleport(900, -800);
        for (let i = 0; i < 30; i++) {
          await new Promise((res) => requestAnimationFrame(res));
          __dev.stream.update(__dev.player.position);
        }
        __dev.stream.flush();
        const b = { solids: __dev.stream.stats().colliders, resident: __dev.stream.stats().buildingsResident };
        DEBUG.clearCity();
        return { a, b, cleared: __dev.solids.count, supports: __dev.supports.count };
      }, TILESET);

      // The invariant is not "the same count before and after" — it is that the
      // collider count equals the resident building count, at both ends. A leak
      // from an evicted chunk would show up as solids > resident. The cleared
      // counts must be zero for BOTH registries: prisms, railing boxes and
      // support records all ride the chunk tag.
      return r.a.solids === r.a.resident &&
        r.b.solids === r.b.resident &&
        r.a.resident > 100 &&
        r.b.resident > 100 &&
        r.cleared === 0 &&
        r.supports === 0
        ? true
        : r;
    });

    test('clearCity removes every chunk mesh and collider', async () => {
      const r = await ev(async (url) => {
        await DEBUG.loadCity(url);
        const loaded = __dev.stream.stats();
        DEBUG.clearCity();
        const after = __dev.stream.stats();
        return {
          loadedChunks: loaded.chunksBuilt,
          afterChunks: after.chunksBuilt,
          meshes: __dev.stream.group.children.length,
          solids: __dev.solids.count,
          loaded: after.loaded,
        };
      }, TILESET);
      return r.afterChunks === 0 && r.meshes === 0 && r.solids === 0 && r.loaded === false
        ? true
        : r;
    });

    test('walk-in: the player crosses a planned doorway into the lobby', async () => {
      // The end-to-end contract of the door feature: geometry and collider are
      // built from one plan (src/facade.js planDoor), so walking at a planned
      // doorway must actually get you inside. Stepped manually at 60 Hz — the
      // same update-then-resolve order the render loop uses — because headless
      // rAF runs at a few fps and the dt clamp would starve the walk.
      const r = await ev(async (url) => {
        const F = await import('./src/facade.js');
        const R = 0.35;
        const pip = (x, z, ring) => {
          let inside = false;
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const xi = ring[i][0], zi = ring[i][1], xj = ring[j][0], zj = ring[j][1];
            if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
          }
          return inside;
        };
        const yawTo = (dx, dz) => Math.atan2(-dx, -dz);
        await DEBUG.loadCity(url);
        __dev.stream.flush();
        // The Empire State Building lives in the tileset; fetch the tiles near
        // the origin directly (stream.resident() only exposes summaries).
        const idx = await (await fetch('assets/blocks/midtown-tiles/index.json')).json();
        let esb = null;
        const all = [];
        for (const t of idx.tiles) {
          const b = t.bounds;
          const cx = Math.max(b.minX, Math.min(0, b.maxX));
          const cz = Math.max(b.minZ, Math.min(0, b.maxZ));
          if (Math.hypot(cx, cz) > 400) continue;
          const tile = await (await fetch('assets/blocks/midtown-tiles/' + t.url)).json();
          for (const bb of tile.buildings) {
            all.push(bb);
            if (bb.id === 34633854) esb = bb;
          }
        }
        if (!esb) { DEBUG.clearCity(); return { esb: false }; }
        const d = F.planDoor(esb);
        // Stand 7 m out along the door normal, nudged to the first angle clear of
        // every other footprint (the tileset is denser than midtown.json).
        const clearOf = (x, z) => {
          for (const o of all) {
            if (o === esb) continue;
            for (const ring of o.rings) if (pip(x, z, ring)) return false;
          }
          return true;
        };
        let stand = null;
        for (const r0 of [7, 9, 11]) {
          for (let a = -40; a <= 40; a += 10) {
            const rad = (a * Math.PI) / 180;
            const x = d.center[0] + d.normal[0] * r0 - d.normal[1] * Math.sin(rad) * r0 * 0.5;
            const z = d.center[1] + d.normal[1] * r0 + d.normal[0] * Math.sin(rad) * r0 * 0.5;
            if (clearOf(x, z)) { stand = { x, z }; break; }
          }
          if (stand) break;
        }
        if (!stand) { DEBUG.clearCity(); return { stand: false }; }
        __dev.player.teleport(stand.x, stand.z);
        __dev.player.setLook(yawTo(d.center[0] - stand.x, d.center[1] - stand.z), 0);
        __dev.player.press('KeyW', true);
        for (let i = 0; i < 240; i++) {
          __dev.player.update(1 / 60);
          __dev.solids.resolve(__dev.player.position, R);
        }
        __dev.player.press('KeyW', false);
        const p = __dev.player.position;
        const out = {
          esb: true,
          insideEsb: pip(p.x, p.z, esb.rings[0]),
          distToDoor: Math.hypot(p.x - d.center[0], p.z - d.center[1]),
        };
        DEBUG.clearCity();
        __dev.player.teleport(0, 0);
        return out;
      }, TILESET);
      return r.esb && r.insideEsb && r.distToDoor < 2.5 ? true : r;
    });

    test('hysteresis: a chunk survives past the load radius', async () => {
      // load 420 / unload 520. Walk steadily outward from the chunk containing the
      // origin and record how far it stays resident. With a band, it survives past
      // 420 up to ~520; with unload == load it would be dropped the instant it
      // crossed 420, and pacing across the line would thrash the resident set.
      const r = await ev(async (url) => {
        await DEBUG.loadCity(url);
        const KEY = '0,0';
        const trace = [];
        for (let x = 0; x <= 700; x += 20) {
          DEBUG.teleport(x, 64);
          await new Promise((res) => requestAnimationFrame(res));
          __dev.stream.update(__dev.player.position);
          const c = __dev.stream.resident().find((k) => k.key === KEY);
          trace.push({ x, present: !!c, distance: c ? c.distance : null });
        }
        const s = __dev.stream.stats();
        DEBUG.clearCity();
        const present = trace.filter((t) => t.present);
        return {
          load: s.loadRadius,
          unload: s.unloadRadius,
          everPresent: trace.some((t) => t.present),
          maxSurvived: present.length ? Math.max(...present.map((t) => t.distance)) : 0,
          // The last step at which it was still resident.
          lastPresentX: present.length ? present[present.length - 1].x : 0,
        };
      }, TILESET);

      // The band is only real if the chunk outlives the load radius by a wide margin.
      return r.everPresent && r.maxSurvived > r.load + 40 ? true : r;
    });

    test('build budget is honoured: no single frame does all the work', async () => {
      const r = await ev(async (url) => {
        DEBUG.setStreamBudget(1); // 1 ms/frame: forces the queue across frames
        await DEBUG.loadCity(url);
        const s = __dev.stream.stats();
        DEBUG.setStreamBudget(6);
        DEBUG.clearCity();
        return s;
      }, TILESET);
      // A 1 ms budget cannot build 50 chunks in one frame, so the first load must
      // have spent more than that in aggregate while still finishing.
      return r.chunksBuilt > 20 && r.totalBuildMs > 1 ? true : r;
    });

    test('grid size re-chunks a monolithic asset but refuses a tileset', async () => {
      const r = await ev(async (block, tiles) => {
        await DEBUG.loadCity(block);
        const a = __dev.stream.stats();
        DEBUG.setStreamGridSize(64);
        const b = __dev.stream.stats();
        let threw = false;
        DEBUG.clearCity();
        await DEBUG.loadCity(tiles);
        try {
          DEBUG.setStreamGridSize(64);
        } catch {
          threw = true;
        }
        const s = __dev.stream.stats();
        DEBUG.clearCity();
        return { a: a.chunksTotal, b: b.chunksTotal, threw, gridSize: s.gridSize };
      }, BLOCK, TILESET);
      // Halving the chunk edge multiplies the chunk count, but not by exactly four:
      // a 128 m chunk becomes four 64 m cells and only the ones holding a building
      // exist. So the bound is "more than double, at most quadruple".
      return r.a > 0 && r.b > r.a * 2 && r.b <= r.a * 4 && r.threw ? true : r;
    });

    test('console: chunk and city command group', async () => {
      // Driven by real keystrokes, like the other console tests: this exercises the
      // command table and argument parsing, not just the handlers.
      await ev(() => DEBUG.openConsole());
      await page.keyboard.type(`city ${TILESET}`);
      await page.keyboard.press('Enter');
      // The city command is async AND budgeted: tiles fetch, then chunks build a
      // few milliseconds per frame, so wall-clock time depends on machine speed —
      // a fixed sleep races the build (step 6's interiors made builds heavier and
      // exposed it). Wait for the command's own completion line instead.
      //
      // The ceiling is loose because the queue drains at the *frame* rate: a chunk
      // costs more than the 6 ms budget, so it is one chunk per frame. On a GPU
      // 51 chunks is about a second; on the SwiftShader fallback it is 20 s and
      // every keystroke after it costs seconds, because the page is rendering at
      // 3 fps. 20 s was therefore tight enough to fail on a green tree.
      await page.waitForFunction(
        () => / resident, \d+\/\d+ buildings/.test(document.getElementById('console-out')?.textContent || ''),
        { timeout: 60000 }
      );
      await sleep(100);
      const loaded = await ev(() => DEBUG.streamStats());

      await page.keyboard.type('chunk list');
      await page.keyboard.press('Enter');
      await sleep(150);

      await page.keyboard.type('chunk unload 700');
      await page.keyboard.press('Enter');
      await sleep(150);
      const radii = await ev(() => {
        const s = DEBUG.streamStats();
        return { load: s.loadRadius, unload: s.unloadRadius };
      });

      await page.keyboard.type('chunk budget 4');
      await page.keyboard.press('Enter');
      await sleep(150);
      const budget = await ev(() => DEBUG.streamStats().buildBudgetMs);

      await page.keyboard.type('chunk grid 64');
      await page.keyboard.press('Enter');
      await sleep(150);
      const gridMsg = await ev(() => {
        // A tileset refuses a new grid size, so the console must have said so.
        return document.getElementById('console-out')?.textContent || '';
      });

      await ev(() => {
        DEBUG.closeConsole();
        DEBUG.clearCity();
      });

      return loaded.chunksBuilt > 20 &&
        radii.unload === 700 &&
        budget === 4 &&
        /grid size is fixed|fixed by the asset/.test(gridMsg)
        ? true
        : { loaded: loaded.chunksBuilt, radii, budget, gridMsg: gridMsg.slice(-200) };
    });

    test('missing tile file is reported, not fatal', async () => {
      const r = await ev(async () => {
        DEBUG.setStreamRadii({ load: 420, unload: 520 });
        // Residency is evaluated at the *player*, not the world origin, and earlier
        // tests leave the player somewhere else entirely. Move home first or the
        // tile filter below picks tiles the player cannot see.
        DEBUG.teleport(0, 0);
        // A tileset whose tiles 404: the rest must still load and the error must
        // surface in stats rather than throwing out of the frame loop. Only tiles
        // near the player are ever fetched, so point the *resident* ones at a file
        // that does not exist — renaming the whole index would prove nothing.
        const idx = await (await fetch('assets/blocks/midtown-tiles/index.json')).json();
        const near = idx.tiles.filter((t) => {
          const b = t.bounds;
          const dx = Math.max(b.minX, 0, -b.maxX);
          const dz = Math.max(b.minZ, 0, -b.maxZ);
          return Math.hypot(dx, dz) <= 420;
        });
        for (const t of near) t.url = 'tile_missing.json';
        idx.tiles = near;
        const blob = new Blob([JSON.stringify(idx)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const s = await DEBUG.loadCity(url);
        URL.revokeObjectURL(url);
        DEBUG.clearCity();
        return {
          expected: near.length,
          built: s.chunksBuilt,
          errored: s.chunksErrored,
          idle: s.chunksIdle,
          fetching: s.chunksFetching,
          ready: s.chunksReady,
          total: s.chunksTotal,
        };
      });
      // Every wanted tile failed, none built, and the failure is visible in stats.
      return r.expected > 20 && r.errored === r.expected && r.built === 0 ? true : r;
    });
  },
};