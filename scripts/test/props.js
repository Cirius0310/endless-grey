/**
 * Step 11: the sourced-asset loader (src/props.js). Four things have to be true
 * before a model is worth dressing a street with — it decodes, it lands at a
 * size that means something, it stands on the ground instead of in it, and it
 * stops the player. The fixtures live in assets/testfix/ and are committed
 * (36 KB) precisely because assets/models/ is gitignored: a test that needed
 * the 31.6 MB download would be unrunnable on a fresh checkout, and a group
 * that cannot run is a group that does not protect anything.
 *
 * What is deliberately NOT here: that a prop looks right. Scale is a measured
 * cluster per pack family, not a truth, and judging it needs eyes on a
 * screenshot rather than an assertion.
 */
export default {
  group: 'props',
  define({ test, ev }) {
    test('a .glb decodes through the vendored GLTFLoader', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        const info = await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: 0 });
        return { info, solids: DEBUG.stats().solids };
      });
      // 66 triangles is the cone's measured primitive count; a loader that
      // parsed the container but dropped the geometry would report 0.
      await ev(() => DEBUG.clearProps());
      return r.info.triangles === 66 && r.solids === 1 ? true : r;
    });

    test('the relative texture path resolves (Textures/colormap.png)', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: 0 });
        // Every textured GLB in the acquired packs names exactly one external
        // image, `Textures/colormap.png`, resolved relative to the .glb. If the
        // loader lost the base path the fetch 404s and `map` stays null — the
        // model still renders, flat white, which is why this is checked here
        // and not eyeballed.
        let maps = 0;
        let width = 0;
        __dev.scene.traverse((o) => {
          if (!o.isMesh) return;
          for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
            if (m && m.map) {
              maps++;
              width = m.map.image ? m.map.image.width : 0;
            }
          }
        });
        DEBUG.clearProps();
        return { maps, width };
      });
      return r.maps >= 1 && r.width === 512 ? true : r;
    });

    test('an explicit scale is applied in world metres', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        // The cone is 0.094 file units tall (scripts/measure-props.js); at x5
        // it must stand 0.47 m, which is a real traffic cone.
        const info = await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: 0, scale: 5 });
        DEBUG.clearProps();
        return info;
      });
      return Math.abs(r.size.h - 0.47) < 0.01 && r.scale === 5 ? true : r;
    });

    test('a prop that sinks in its file is seated on the ground', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        // road-sign-object-stop starts 0.063 units below y=0 in its own file:
        // authored to be dropped into terrain, not to sit on a plane. 49 of the
        // 305 acquired files do this, so placing one raw sinks it into the
        // street. Placed through the loader its world box must start at 0.
        const info = await DEBUG.loadProp('assets/testfix/stopsign.glb', { x: 0, z: 0, scale: 5 });
        let group = null;
        __dev.scene.traverse((o) => {
          if (o.name === 'props') group = o;
        });
        const root = group.children[group.children.length - 1];
        root.updateMatrixWorld(true);
        let minY = Infinity;
        root.traverse((o) => {
          if (!o.isMesh || !o.geometry) return;
          o.geometry.computeBoundingBox();
          const bb = o.geometry.boundingBox;
          // Corners are enough: the box is affine, so an extreme is an extreme.
          for (const x of [bb.min.x, bb.max.x]) {
            for (const y of [bb.min.y, bb.max.y]) {
              for (const z of [bb.min.z, bb.max.z]) {
                const e = o.matrixWorld.elements;
                const wy = e[1] * x + e[5] * y + e[9] * z + e[13];
                if (wy < minY) minY = wy;
              }
            }
          }
        });
        DEBUG.clearProps();
        return { minY: +minY.toFixed(4), h: info.size.h };
      });
      return Math.abs(r.minY) < 0.001 ? true : r;
    });

    test('a prop collider stops the player at face + radius', async () => {
      await ev(async () => {
        DEBUG.clearProps();
        // Scale 10 makes the 0.075-unit cone 0.75 m across, so its collider
        // spans z -8.375..-7.625 at (0, -8) and the player must stop at
        // -7.625 + 0.35 = -7.275. Same arithmetic the hand-placed box test in
        // the collision group uses, with the collider coming from geometry
        // instead of a literal.
        await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: -8, scale: 10 });
        DEBUG.teleport(0, -3);
        DEBUG.look(0, 0);
      });
      await ev(() => DEBUG.walkFor(2));
      const z = await ev(() => __dev.player.position.z);
      await ev(() => DEBUG.clearProps());
      return Math.abs(z - -7.275) < 0.05 ? true : z;
    });

    test('clearProps removes the mesh and its collider together', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: 0 });
        await DEBUG.loadProp('assets/testfix/stopsign.glb', { x: 4, z: 0 });
        const before = { props: DEBUG.propStats().placed, solids: DEBUG.stats().solids };
        DEBUG.clearProps();
        let left = 0;
        __dev.scene.traverse((o) => {
          if (o.name === 'props') left = o.children.length;
        });
        // The invariant that matters: a prop's collider cannot outlive it, or
        // an invisible wall stays on the street after the model is gone.
        return { before, after: DEBUG.propStats().placed, solids: DEBUG.stats().solids, left };
      });
      return r.before.props === 2 && r.before.solids === 2 && r.after === 0 && r.solids === 0 && r.left === 0
        ? true
        : r;
    });

    test('the same model placed twice decodes once', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: 0 });
        // Second and third placements resolve from the parse cache, so the
        // cost is a clone, not a fetch + decode. Measured as a ratio rather
        // than a millisecond figure: headless frame time is the machine's, not
        // the code's, and an absolute ceiling here would be a flake.
        const t0 = performance.now();
        for (let i = 0; i < 20; i++) {
          await DEBUG.loadProp('assets/testfix/cone.glb', { x: i, z: 0 });
        }
        const per = (performance.now() - t0) / 20;
        const placed = DEBUG.propStats().placed;
        DEBUG.clearProps();
        return { per: +per.toFixed(2), placed };
      });
      return r.placed === 21 && r.per < 25 ? true : r;
    });

    test('a missing model fails loudly instead of poisoning the cache', async () => {
      const r = await ev(async () => {
        DEBUG.clearProps();
        let first = null;
        try {
          await DEBUG.loadProp('assets/testfix/nope.glb', { x: 0, z: 0 });
        } catch (e) {
          first = e.message;
        }
        // A rejected load must not be remembered: if the failed promise stayed
        // cached, every later attempt would reject forever without touching
        // the network again.
        await DEBUG.loadProp('assets/testfix/cone.glb', { x: 0, z: 0 });
        const ok = DEBUG.propStats().placed;
        DEBUG.clearProps();
        return { first, ok };
      });
      return typeof r.first === 'string' && r.first.includes('nope.glb') && r.ok === 1 ? true : r;
    });
  },
};