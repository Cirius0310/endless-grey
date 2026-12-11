import { PLAYER_RADIUS } from './player.js';

/**
 * In-page developer console — backquote (`) or the panel's "con" button.
 *
 * Opening releases pointer lock so the mouse is free for the text input;
 * closing re-locks if the console was opened from a locked state (Esc closes
 * without re-locking, leaving the cursor free). Commands
 * are a small word-based language over the DEBUG API and the world modules
 * (type `help` inside the console for the list). `js <code>` is the escape
 * hatch with __dev and DEBUG in scope.
 *
 * Output lines also feed the ui console ring buffer, so a screenshot's debug
 * log shows everything typed here.
 */

export function createDevConsole({ player, world, solids, lighting, debugApi, uiApi }) {
  const el = document.getElementById('console');
  const out = document.getElementById('console-out');
  const input = document.getElementById('console-in');

  const MAX_LINES = 400;
  const history = [];
  let histIndex = 0; // history.length means "fresh line"
  let visible = false;
  let wasLocked = false;
  let greeted = false;

  // ---- output ----------------------------------------------------------------
  function print(text, cls = 'info') {
    const div = document.createElement('div');
    div.className = cls;
    div.textContent = text;
    out.appendChild(div);
    while (out.childElementCount > MAX_LINES) out.removeChild(out.firstChild);
    out.scrollTop = out.scrollHeight;
    uiApi.log?.(cls === 'err' ? 'error' : 'log', text);
  }

  // ---- argument helpers ------------------------------------------------------
  function needNum(args, i, name) {
    const v = Number(args[i]);
    if (args[i] === undefined || !Number.isFinite(v)) {
      throw new Error(`${name}: expected a number (got ${JSON.stringify(args[i] ?? null)})`);
    }
    return v;
  }

  function flag(args, i) {
    const s = (args[i] ?? '').toLowerCase();
    if (s === 'on' || s === 'true' || s === '1') return true;
    if (s === 'off' || s === 'false' || s === '0') return false;
    return undefined;
  }

  // ---- commands ---------------------------------------------------------------
  const commands = {
    help: {
      usage: '',
      desc: 'list commands',
      run() {
        for (const [name, c] of Object.entries(commands)) {
          print(`  ${name}${c.usage ? ' ' + c.usage : ''} — ${c.desc}`);
        }
      },
    },
    box: {
      usage: '[x] [z] [w] [d] [h]',
      desc: 'spawn a solid box (no args: 2x2x3, 3 m ahead of you)',
      run(args) {
        let x, z, w = 2, d = 2, h = 3;
        if (args.length) {
          x = needNum(args, 0, 'x');
          z = needNum(args, 1, 'z');
          if (args[2] !== undefined) w = needNum(args, 2, 'w');
          if (args[3] !== undefined) d = needNum(args, 3, 'd');
          if (args[4] !== undefined) h = needNum(args, 4, 'h');
        } else {
          x = player.position.x - Math.sin(player.yaw) * 3;
          z = player.position.z - Math.cos(player.yaw) * 3;
        }
        const c = solids.addBox(x, z, w, d, h);
        print(
          `box x:${x} z:${z} ${w}x${d}x${h} -> x [${c.minX}, ${c.maxX}] z [${c.minZ}, ${c.maxZ}]  (solids: ${solids.count})`
        );
      },
    },
    clear: {
      usage: '',
      desc: 'remove all boxes',
      run() {
        solids.clear();
        print('solids: 0');
      },
    },
    block: {
      usage: '[path]',
      desc: 'load a city block asset (no args: the spike block)',
      async run(args) {
        const url = args[0] || 'assets/blocks/midtown.json';
        print(`loading ${url} …`);
        const info = await debugApi.loadBlock(url);
        print(
          `block: ${info.buildings} buildings, ${info.triangles} tris, ` +
            `${info.drawCalls} draw call(s), tallest ${info.tallest} m`
        );
        // Buildings are collision boundaries, not volumes, so a spawn that
        // lands inside a footprint would otherwise stay there. Same recovery
        // main.js applies after a load.
        if (solids.escape && solids.escape(player.position, PLAYER_RADIUS)) {
          print('spawn was inside a footprint; moved to the nearest street');
        }
      },
    },
    clearblock: {
      usage: '',
      desc: 'unload the city block, keeping hand-placed boxes',
      run() {
        debugApi.clearBlock();
        print('block cleared');
      },
    },
    city: {
      usage: '[path|clear]',
      desc: 'load a streamed city (no args: the tileset; tileset index or monolithic asset)',
      async run(args) {
        const arg = args[0];
        if (!arg || arg === 'clear') {
          debugApi.clearCity();
          print('city unloaded');
          return;
        }
        const url = arg === '1' ? 'assets/blocks/midtown-tiles/index.json' : arg;
        print(`loading ${url} …`);
        const s = await debugApi.loadCity(url);
        if (!s) return;
        print(
          `city: ${s.kind}, ${s.chunksTotal} chunks (${s.gridSize} m), ` +
            `${s.chunksBuilt} resident, ${s.buildingsResident}/${s.buildingsTotal} buildings, ` +
            `${s.drawCalls} draw call(s), ${s.triangles} tris, ` +
            `${s.colliders} colliders`
        );
        if (s.buildMs || s.totalBuildMs) {
          print(`built ${s.builds} chunk(s) in ${s.totalBuildMs} ms (last ${s.lastBuildMs} ms)`);
        }
        if (s.errors.length) print(`${s.errors.length} tile error(s): ${s.errors[0]}`, 'err');
        // Buildings are collision boundaries, not volumes, so a spawn that lands
        // inside a footprint would otherwise stay there. Settled first, so the
        // chunk under the player already has its colliders.
        if (solids.escape && solids.escape(player.position, PLAYER_RADIUS)) {
          print('spawn was inside a footprint; moved to the nearest street');
        }
      },
    },
    chunk: {
      usage: 'stats|list|load <m>|unload <m>|budget <ms>|grid <m>|flush',
      desc: 'inspect and tune chunk streaming',
      async run(args) {
        const sub = (args[0] || 'stats').toLowerCase();

        if (sub === 'stats') {
          const s = debugApi.streamStats();
          if (!s.loaded) {
            print('no city loaded — try `city`');
            return;
          }
          print(
            `${s.kind} ${s.url}\n` +
              `  chunks   ${s.chunksBuilt} built / ${s.chunksTotal} total ` +
              `(${s.chunksReady} queued, ${s.chunksFetching} fetching, ${s.chunksErrored} errored)\n` +
              `  draws    ${s.drawCalls} chunk mesh(es), ${s.triangles} tris resident\n` +
              `  buildings ${s.buildingsResident}/${s.buildingsTotal} resident, ${s.buildingsSkipped} skipped\n` +
              `  collision ${s.colliders} prisms, solids.count ${solids.count}\n` +
              `  policy   grid ${s.gridSize} m, load ${s.loadRadius} m, unload ${s.unloadRadius} m, ` +
              `budget ${s.buildBudgetMs} ms/frame\n` +
              `  builds   ${s.builds} total, ${s.totalBuildMs} ms cumulative, last ${s.lastBuildMs} ms\n` +
              `  cache    ${s.dataCached}/${s.dataCacheLimit} tiles held`
          );
          return;
        }

        if (sub === 'list') {
          const rows = debugApi.streamResident();
          if (!rows.length) {
            print('no resident chunks');
            return;
          }
          print(`${rows.length} resident chunk(s), nearest first:`);
          for (const r of rows) {
            print(
              `  ${r.key.padStart(9)}  ${String(r.buildings).padStart(4)} bldgs  ` +
                `${String(r.triangles).padStart(6)} tris  ${String(r.colliders).padStart(4)} col  ` +
                `${String(r.distance).padStart(6)} m  ${r.buildMs} ms`
            );
          }
          return;
        }

        if (sub === 'load') {
          const r = debugApi.setStreamRadii({ load: needNum(args, 1, 'load') });
          print(`load radius ${r.load} m, unload ${r.unload} m`);
          return;
        }

        if (sub === 'unload') {
          const r = debugApi.setStreamRadii({ unload: needNum(args, 1, 'unload') });
          print(`load radius ${r.load} m, unload ${r.unload} m`);
          return;
        }

        if (sub === 'budget') {
          const ms = debugApi.setStreamBudget(needNum(args, 1, 'budget'));
          print(`build budget ${ms} ms/frame`);
          return;
        }

        if (sub === 'grid') {
          try {
            const n = debugApi.setStreamGridSize(needNum(args, 1, 'grid'));
            print(`chunk grid ${n} m`);
          } catch (e) {
            print(e.message, 'err');
          }
          return;
        }

        if (sub === 'flush') {
          const before = debugApi.streamStats();
          await debugApi.loadCity(before.url);
          const after = debugApi.streamStats();
          print(
            `flushed: ${after.chunksBuilt}/${after.chunksTotal} chunks resident, ` +
              `${after.drawCalls} draw call(s)`
          );
          return;
        }

        print('unknown subcommand — try: stats, list, load, unload, budget, grid, flush', 'err');
      },
    },
    tp: {
      usage: 'x z [yaw]',
      desc: 'teleport',
      run(args) {
        const x = needNum(args, 0, 'x');
        const z = needNum(args, 1, 'z');
        const yaw = args[2] !== undefined ? needNum(args, 2, 'yaw') : null;
        debugApi.teleport(x, z, yaw);
        print(`tp -> ${x}, ${z}${yaw !== null ? ` yaw ${yaw}` : ''}`);
      },
    },
    look: {
      usage: 'yaw [pitch]',
      desc: 'set camera angles (degrees)',
      run(args) {
        const yaw = needNum(args, 0, 'yaw');
        const pitch = args[1] !== undefined ? needNum(args, 1, 'pitch') : 0;
        debugApi.look(yaw, pitch);
        print(`look -> yaw ${yaw}, pitch ${pitch}`);
      },
    },
    pos: {
      usage: '',
      desc: 'print position and speed',
      run() {
        const s = debugApi.stats();
        print(`x ${s.position.x}  y ${s.position.y}  z ${s.position.z}  speed ${s.speed}  yaw ${s.yawDeg}`);
      },
    },
    stats: {
      usage: '',
      desc: 'print the debug stats object',
      run() {
        print(JSON.stringify(debugApi.stats()));
      },
    },
    walk: {
      usage: '[seconds] [run]',
      desc: 'scripted walk, prints measured speed',
      async run(args) {
        const sec = args[0] !== undefined ? needNum(args, 0, 'seconds') : 1;
        const r = await debugApi.walkFor(sec, { run: !!args[1] });
        print(`walked ${r.distance} m in ${r.seconds} s -> ${r.avgSpeed} m/s avg`);
      },
    },
    speed: {
      usage: '[walk] [run]',
      desc: 'set movement speeds (m/s)',
      run(args) {
        debugApi.setSpeeds({
          walk: args[0] !== undefined ? needNum(args, 0, 'walk') : undefined,
          run: args[1] !== undefined ? needNum(args, 1, 'run') : undefined,
        });
        const s = debugApi.stats();
        print(`walk ${s.walkSpeed} m/s  run ${s.runSpeed} m/s`);
      },
    },
    sens: {
      usage: 'x',
      desc: 'set mouse sensitivity multiplier',
      run(args) {
        print(`sens x${debugApi.setSens(needNum(args, 0, 'mult'))}`);
      },
    },
    grid: {
      usage: 'on|off',
      desc: 'ground grid',
      run(args) {
        const f = flag(args, 0);
        debugApi.setGrid(f ?? !debugApi.stats().grid);
        print(`grid ${debugApi.stats().grid ? 'on' : 'off'}`);
      },
    },
    hud: {
      usage: 'on|off',
      desc: 'debug HUD',
      run(args) {
        const f = flag(args, 0);
        debugApi.setHud(f ?? !debugApi.stats().hud);
        print(`hud ${debugApi.stats().hud ? 'on' : 'off'}`);
      },
    },
    sound: {
      usage: 'on|off',
      desc: 'footstep sound',
      run(args) {
        const f = flag(args, 0);
        const muted = f === undefined ? !debugApi.stats().muted : !f;
        debugApi.setMuted(muted);
        print(`sound ${muted ? 'off' : 'on'}`);
      },
    },
    grain: {
      usage: 'x',
      desc: 'ground grain multiplier',
      run(args) {
        world.setGrain(needNum(args, 0, 'mult'));
        print(`grain x${world.grainMult}`);
      },
    },
    bob: {
      usage: 'on|off',
      desc: 'head bob',
      run(args) {
        const f = flag(args, 0);
        debugApi.setHeadBob(f ?? !debugApi.stats().headBob);
        print(`bob ${debugApi.stats().headBob ? 'on' : 'off'}`);
      },
    },
    light: {
      usage:
        'shadows on|off | map N | filter basic|pcf|soft | radius n | sun az el | int sun hemi | panels x' +
        '   (map/filter/radius are stored only — no shadow-map pass under WebGPU yet, step: ray-traced shadows)',
      desc: 'sun, shadow and interior-light controls',
      run(args) {
        const sub = (args[0] ?? '').toLowerCase();
        const s = debugApi.stats();
        if (sub === 'shadows') {
          const f = flag(args, 1);
          debugApi.setShadows(f ?? !s.shadows);
          print(`shadows ${debugApi.stats().shadows ? 'on' : 'off'}`);
        } else if (sub === 'map') {
          debugApi.setShadowMap(needNum(args, 1, 'size'));
          print(`shadow map ${debugApi.stats().shadowMap} — superseded: stored, no pass reads it`);
        } else if (sub === 'filter') {
          const t = (args[1] ?? '').toLowerCase();
          // Names only: each used to hand lighting.setFilter() a
          // renderer.shadowMap.type constant, and the WebGPU backend never reads
          // that field (three.webgpu.js:23039). The three names still parse, so
          // a command typed against the old rig gets an answer, not an error.
          if (!['basic', 'pcf', 'soft'].includes(t)) throw new Error('filter: expected basic|pcf|soft');
          lighting.setFilter(t);
          print(`shadow filter ${t} — superseded: nothing filters until the ray-traced pass`);
        } else if (sub === 'radius') {
          lighting.setRadius(needNum(args, 1, 'n'));
          print(`shadow radius ${lighting.radius} — superseded: nothing blurs yet`);
        } else if (sub === 'sun') {
          const az = args[1] !== undefined ? needNum(args, 1, 'az') : null;
          const el = args[2] !== undefined ? needNum(args, 2, 'el') : null;
          lighting.setSun(az, el);
          const d = lighting.sunDir;
          print(`sun az ${d.azimuth} el ${d.elevation}`);
        } else if (sub === 'int') {
          lighting.setIntensities(
            args[1] !== undefined ? needNum(args, 1, 'sun') : null,
            args[2] !== undefined ? needNum(args, 2, 'hemi') : null
          );
          print(`intensity sun ${lighting.sun.intensity} hemi ${lighting.hemi.intensity}`);
        } else if (sub === 'panels') {
          // 0 is the off switch: the fixtures stay in the geometry and the
          // shared emissive uniform simply stops adding light.
          const v = debugApi.setInteriorLight(needNum(args, 1, 'level'));
          print(`interior light x${v}`);
        } else {
          print(
            'light shadows on|off | map N | filter basic|pcf|soft | radius n | sun az el | int sun hemi | panels x' +
              '  (map/filter/radius are stored only — no shadow-map pass under WebGPU yet)'
          );
        }
      },
    },
    shot: {
      usage: '',
      desc: 'save screenshot + debug log into shots/',
      async run() {
        const saved = await debugApi.screenshot();
        print(`saved ${saved.join(' + ')}`);
      },
    },
    rec: {
      usage: '',
      desc: 'start/stop perf recording',
      run() {
        if (uiApi.recRunning) {
          const sum = debugApi.stopRec();
          print(`rec stopped — avg ${sum.frameMs.avg} ms, p99 ${sum.frameMs.p99} ms, ${sum.longFrames.over33_4ms} long frames`);
        } else {
          debugApi.startRec();
          print('recording…');
        }
      },
    },
    js: {
      usage: '<code>',
      desc: 'run JS with __dev and DEBUG in scope',
      run(args) {
        const code = args.join(' ');
        if (!code) throw new Error('js: expected code');
        // Expression form first so `js 6*7` prints 42; statements fall back.
        let fn;
        try {
          fn = new Function('__dev', 'DEBUG', `return (${code.replace(/;\s*$/, '')});`);
        } catch {
          fn = new Function('__dev', 'DEBUG', code);
        }
        const r = fn(window.__dev, window.DEBUG);
        print(r === undefined ? 'undefined' : typeof r === 'object' ? JSON.stringify(r) : String(r));
      },
    },
  };

  // ---- execution ---------------------------------------------------------------
  function run(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    print(`> ${trimmed}`, 'cmd');
    history.push(trimmed);
    histIndex = history.length;
    const [name, ...args] = trimmed.split(/\s+/);
    const cmd = commands[name];
    if (!cmd) {
      print(`unknown command "${name}" — try "help"`, 'err');
      return;
    }
    try {
      const r = cmd.run(args);
      if (r && typeof r.catch === 'function') r.catch((e) => print(String(e?.message ?? e), 'err'));
    } catch (e) {
      print(String(e?.message ?? e), 'err');
    }
  }

  // ---- open / close -------------------------------------------------------------
  function open() {
    if (visible) return;
    visible = true;
    wasLocked = player.locked;
    if (wasLocked) document.exitPointerLock();
    el.hidden = false;
    if (!greeted) {
      greeted = true;
      print('dev console — type "help"');
    }
    input.focus();
    input.select();
  }

  function close(relock = true) {
    if (!visible) return;
    visible = false;
    el.hidden = true;
    input.blur();
    if (relock && wasLocked) player.requestLock();
  }

  function toggle() {
    if (visible) close();
    else open();
  }

  // ---- input ---------------------------------------------------------------------
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = input.value;
      input.value = '';
      run(v);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // the global Esc handler must not open the menu
      close(false); // no re-lock: the cursor stays visible for the panel
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (histIndex > 0) {
        histIndex--;
        input.value = history[histIndex] ?? '';
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (histIndex < history.length) {
        histIndex++;
        input.value = history[histIndex] ?? '';
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const parts = input.value.split(/\s+/);
      const matches = Object.keys(commands).filter((c) => c.startsWith(parts[0] ?? ''));
      if (matches.length === 1 && parts[0]) {
        parts[0] = matches[0];
        input.value = parts.join(' ');
      } else if (matches.length > 1) {
        print(matches.join('  '));
      }
    }
  });

  // Backquote toggles from anywhere, except while typing one into a command.
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Backquote') return;
    if (visible && document.activeElement === input) return;
    e.preventDefault();
    toggle();
  });

  document.getElementById('btn-console')?.addEventListener('click', toggle);

  return { open, close, toggle, get visible() { return visible; } };
}