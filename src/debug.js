import * as audio from './audio.js';
import { saveSettings } from './settings.js';
// The interior-light level lives with the material that consumes it
// (src/massing.js owns the shared emissive uniform), so the debug API reaches
// it directly rather than routing through the scene-light rig.
import { setEmisLevel, getEmisLevel } from './massing.js';

const d2r = (d) => (d * Math.PI) / 180;
const r2d = (r) => (r * 180) / Math.PI;
const round = (v, p = 2) => Number(v.toFixed(p));

/**
 * Debug overlay (F3) plus the window.DEBUG API used for headless
 * screenshots and scripted actions (see scripts/shot.js).
 */
export function createDebug({ renderer, player, world, solids, supports, lighting, block, stream, props }) {
  const hud = document.getElementById('hud');
  const hudText = document.getElementById('hud-text');
  const spark = document.getElementById('hud-spark');
  const sctx = spark.getContext('2d');

  // Rolling frame-time history for the HUD sparkline (ms, oldest first).
  const FRAME_HISTORY = 240;
  const frameHist = [];

  let hudVisible = false;
  let avgDt = 1 / 60;
  let hudTimer = 0;

  const api = {
    ready: false,
    version: '0.1.0',

    stats() {
      // `info.render.calls` is submissions since the page loaded, not draws this
      // frame: WebGPURenderer bumps it once per render() (:24314) and
      // Info.reset() (:7413) deliberately spares it — only dispose() (:7435)
      // zeroes it — so it climbs every frame and no `calls <= N` claim survives.
      // `drawCalls`/`triangles` are the per-frame pair: cleared by autoReset each
      // animation frame (:5093) and bumped per draw (:7384 / :7388).
      const info = renderer.info.render;
      return {
        fps: round(1 / avgDt, 0),
        frameMs: round(avgDt * 1000, 2),
        drawCalls: info.drawCalls,
        triangles: info.triangles,
        position: {
          x: round(player.position.x),
          y: round(player.position.y),
          z: round(player.position.z),
        },
        ground: round(player.groundY),
        // Feet-vs-ground state: `grounded` false means gravity owns the feet.
        grounded: player.grounded,
        vy: round(player.vy, 2),
        supports: supports ? supports.count : 0,
        speed: round(player.speed, 2),
        running: player.running,
        yawDeg: round(r2d(player.yaw), 1),
        pitchDeg: round(r2d(player.pitch), 1),
        walkSpeed: player.cfg.walkSpeed,
        runSpeed: player.cfg.runSpeed,
        headBob: player.headBob,
        sensMult: round(player.sensMult, 2),
        fov: round(player.fov, 1),
        steps: player.stepCount,
        muted: audio.isMuted(),
        grain: round(world.grainMult, 2),
        solids: solids.count,
        block: block && block.info
          ? {
              buildings: block.info.buildings,
              triangles: block.info.triangles,
              drawCalls: block.info.drawCalls,
              tallest: block.info.tallest,
            }
          : null,
        stream: stream.loaded ? stream.stats() : null,
        props: props.count,
        grid: world.gridOn,
        hud: hudVisible,
        // Stored state, not rendered state: WebGPURenderer has no shadow-map
        // pass (src/lighting.js, TODO(step: ray-traced shadows)), so these two
        // answer with the master flag and the size/filter last asked for.
        shadows: lighting.shadowsOn,
        shadowMap: lighting.mapSize,
        interiorLight: round(getEmisLevel()),
        sun: {
          azimuth: round(lighting.sunDir.azimuth, 1),
          elevation: round(lighting.sunDir.elevation, 1),
        },
      };
    },

    teleport(x, z, yawDeg = null, groundY = null) {
      player.teleport(x, z, groundY != null ? groundY : 0);
      if (yawDeg !== null) player.setLook(d2r(yawDeg), 0);
    },

    look(yawDeg, pitchDeg) {
      player.setLook(d2r(yawDeg), d2r(pitchDeg));
    },

    setSpeeds({ walk, run } = {}) {
      if (walk != null) player.cfg.walkSpeed = walk;
      if (run != null) player.cfg.runSpeed = run;
    },

    setHeadBob(on) {
      player.headBob = !!on;
      saveSettings({ bob: player.headBob });
    },

    /** Multiplier on the default mouse sensitivity ([ and ] in game). */
    setSens(mult) {
      const m = player.setSensMult(mult);
      saveSettings({ sens: m });
      return m;
    },

    setMuted(m) {
      audio.setMuted(m);
      saveSettings({ muted: audio.isMuted() });
    },

    /** Scale ground mottling (motion cue); 0 disables. */
    setGrain(mult) {
      world.setGrain(mult);
    },

    /** Static collision box (city groundwork): centre + footprint + height. */
    addBox(cx, cz, w, d, h) {
      return solids.addBox(cx, cz, w, d, h);
    },

    clearSolids() {
      solids.clear();
    },

    /**
     * Load a city block asset produced by scripts/fetch-block.js. Resolves with
     * the cost record (buildings, triangles, draw calls) so the numbers are
     * readable straight from the in-page console.
     */
    loadBlock(url = 'assets/blocks/midtown.json') {
      return block.load(url);
    },

    /** Unload the block, leaving hand-placed test boxes untouched. */
    clearBlock() {
      block.clear();
    },

    /**
     * Load a streamed city: a tileset index (lazy per-tile fetch) or a
     * monolithic asset (chunked in memory). Resolves with the streaming cost
     * record once the resident set around the player is built.
     */
    loadCity(url = 'assets/blocks/midtown-tiles/index.json') {
      return stream.load(url, player.position);
    },

    clearCity() {
      stream.clear();
    },

    /**
     * Place one sourced model (step 11). Returns the measured record — size in
     * metres, scale used, triangle count — which is the whole point: the scale
     * is a per-family guess until something measures it, so the loader reports
     * what it produced rather than being trusted.
     */
    loadProp(url, opts = {}) {
      return props.load(url, opts);
    },

    clearProps(tag) {
      props.clearByTag(tag != null ? tag : null);
    },

    /**
     * Props cost record: how many are placed, what the last one measured, and
     * what the parse cache holds. `cache.urls` is the number that matters for
     * leaks — a decoded model whose last placement is gone must not still be
     * listed here, or its geometry and textures stay resident with nothing able
     * to reach them.
     */
    propStats() {
      const base = { placed: props.count, cache: props.cacheStats };
      return props.info ? { ...base, ...props.info } : base;
    },

    /** Streaming cost record: resident chunks, buildings, colliders, draw calls. */
    streamStats() {
      return stream.stats();
    },

    /** Resident chunks, nearest first. */
    streamResident() {
      return stream.resident();
    },

    setStreamRadii({ load, unload } = {}) {
      if (load != null) stream.setLoadRadius(load);
      if (unload != null) stream.setUnloadRadius(unload);
      return { load: stream.loadRadius, unload: stream.unloadRadius };
    },

    setStreamBudget(ms) {
      return stream.setBuildBudget(ms);
    },

    /** Re-partition a monolithic asset at a new chunk size (tilesets refuse). */
    setStreamGridSize(n) {
      return stream.setGridSize(n);
    },

    setGrid(on) {
      world.setGrid(on);
    },

    setHud(on) {
      hudVisible = !!on;
      hud.hidden = !hudVisible;
    },

    setShadows(on) {
      lighting.setShadows(on);
      saveSettings({ shadows: lighting.shadowsOn });
    },

    setShadowMap(size) {
      lighting.setMapSize(size);
    },

    setShadowFilter(type) {
      lighting.setFilter(type);
    },

    setShadowRadius(n) {
      lighting.setRadius(n);
    },

    /**
     * Interior light intensity (step 7): scales the emissive channel every
     * ceiling fixture and floor pool rides. 0 turns the fixtures off without
     * rebuilding a geometry — the level is a uniform, not a buffer.
     */
    setInteriorLight(level) {
      return setEmisLevel(level);
    },

    setSun(azDeg, elDeg) {
      lighting.setSun(azDeg, elDeg);
      const d = lighting.sunDir;
      saveSettings({ sunAz: d.azimuth, sunEl: d.elevation });
    },

    press(code, down = true) {
      player.press(code, down);
    },

    releaseAll() {
      player.releaseAll();
    },

    /**
     * Hold W (and Shift when run:true) for `seconds`, then release and stop.
     * Resolves with the measured horizontal movement — handy for verifying
     * walk speed headlessly.
     */
    async walkFor(seconds, { run = false } = {}) {
      const start = { x: player.position.x, z: player.position.z };
      this.press('KeyW');
      if (run) this.press('ShiftLeft');
      await new Promise((r) => setTimeout(r, seconds * 1000));
      this.releaseAll();
      const distance = Math.hypot(
        player.position.x - start.x,
        player.position.z - start.z
      );
      player.velocity.set(0, 0, 0); // deterministic state for follow-up actions
      return { distance: round(distance, 3), seconds, avgSpeed: round(distance / seconds, 3) };
    },
  };

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.code === 'F3') {
      e.preventDefault();
      api.setHud(!hudVisible);
    } else if (e.code === 'KeyG') {
      api.setGrid(!world.gridOn);
    } else if (e.code === 'BracketLeft') {
      api.setSens(player.sensMult / 1.1);
    } else if (e.code === 'BracketRight') {
      api.setSens(player.sensMult * 1.1);
    } else if (e.code === 'KeyM') {
      api.setMuted(!audio.isMuted());
    }
  });

  window.DEBUG = api;

  function drawSpark() {
    const w = spark.width;
    const h = spark.height;
    const maxMs = 50; // full scale
    sctx.clearRect(0, 0, w, h);
    sctx.fillStyle = 'rgba(0, 0, 0, 0.35)';
    sctx.fillRect(0, 0, w, h);
    sctx.lineWidth = 1;
    sctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    for (const ms of [16.7, 33.4]) {
      // 60fps / 30fps guide lines
      const y = h - (ms / maxMs) * h;
      sctx.beginPath();
      sctx.moveTo(0, y);
      sctx.lineTo(w, y);
      sctx.stroke();
    }
    sctx.strokeStyle = '#8fd48f';
    sctx.beginPath();
    for (let i = 0; i < frameHist.length; i++) {
      const x = (i / (FRAME_HISTORY - 1)) * w;
      const y = h - Math.min(frameHist[i] / maxMs, 1) * h;
      if (i) sctx.lineTo(x, y);
      else sctx.moveTo(x, y);
    }
    sctx.stroke();
  }

  function tick(dt) {
    avgDt += (dt - avgDt) * 0.08; // EMA, stable FPS readout
    frameHist.push(dt * 1000);
    if (frameHist.length > FRAME_HISTORY) frameHist.shift();
    if (!hudVisible) return;
    drawSpark(); // redraw every frame while the HUD is up
    hudTimer += dt;
    if (hudTimer < 0.2) return;
    hudTimer = 0;

    const s = api.stats();
    const lines = [
      `FPS ${s.fps}  (${s.frameMs} ms)   calls ${s.drawCalls}  tris ${s.triangles}`,
      `pos ${s.position.x}, ${s.position.y}, ${s.position.z}   yaw ${s.yawDeg}°  pitch ${s.pitchDeg}°`,
      `speed ${s.speed} m/s ${s.running ? 'RUN' : 'walk'}   fov ${s.fov}   steps ${s.steps}`,
      // Airborne is worth seeing: it is the state with no surface under it, and
      // the rate is the only way to tell a jump from a stuck frame. The sign is
      // carried by the word, so the figure is a magnitude either way.
      `feet ${s.ground} m ${
        s.grounded ? 'grounded' : `${s.vy > 0 ? 'rising' : 'falling'} ${Math.abs(s.vy)} m/s`
      }`,
      `bob ${s.headBob ? 'on' : 'off'}  grid ${s.grid ? 'on' : 'off'}  snd ${s.muted ? 'off' : 'on'}  grain x${s.grain}`,
      `walk ${s.walkSpeed} m/s  run ${s.runSpeed} m/s  sens x${s.sensMult}   G grid, M mute, F3 hud`,
    ];
    if (s.stream) {
      const st = s.stream;
      lines.push(
        `chunks ${st.chunksBuilt}/${st.chunksTotal} resident  bldgs ${st.buildingsResident}/` +
          `${st.buildingsTotal}  colliders ${st.colliders}  queue ${st.chunksReady}+${st.chunksFetching}` +
          `  grid ${st.gridSize} m  r ${st.loadRadius}/${st.unloadRadius}`
      );
    }
    hudText.textContent = lines.join('\n');
  }

  return { api, tick };
}