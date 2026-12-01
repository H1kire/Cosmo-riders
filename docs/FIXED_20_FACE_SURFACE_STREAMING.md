# Fixed 20-Face Surface Coverage and Planet-System Texture Residency

## Purpose

This document records the surface-texture streaming strategy that produced the large performance improvement observed during the December 2026 development session. It is an operational recovery guide: a future developer should be able to restore the same approach without reconstructing the decisions from chat history.

The key idea is to use the twenty faces of the canonical icosahedron as the permanent coarse surface representation, activate texture work only for bodies that matter to the current camera/system, and keep reusable CPU-side page data warm when switching between nearby celestial systems.

**Do not confuse the twenty canonical root faces with the number of GPU pages uploaded at every instant.** Only camera-visible faces need GPU residency. Off-camera bodies in the focused planetary system are warmed in the CPU cache. The current renderer also retains a close-range Quadtree refinement path; its exact status is documented below rather than being silently described as disabled.

## 1. Core model: one sphere, twenty canonical faces

The geodesic sphere starts from:

- 12 normalized icosahedron vertices;
- 20 triangular root faces;
- one stable root-tile identity for each face;
- barycentric coordinates within each triangular face;
- normalized body-space directions as the shared sampling domain.

The twenty root faces cover the entire sphere, including the far side. A face is a chart in the virtual spherical atlas, not a rectangular crop from an equirectangular image. Tile gutters protect filtering at page edges.

### Why this is the fast baseline

A body can receive a complete low-cost spherical texture representation without first building hundreds of child tiles. The same deterministic global surface field is sampled by every root face, so borders remain continuous and the appearance does not depend on which face generated a texel.

The base sphere remains a fallback/coverage layer beneath generated relief. It prevents holes while pages are being generated, restored or uploaded. It must remain smooth and must not cover negative-height terrain.

### Important current-code distinction: root coverage versus close LOD

The root representation is always the twenty-face foundation. However, at the current repository revision the solid-body renderer can still refine a clearly resolved close-up body with Quadtree leaves:

- projected body radius above 20 px: request a 560-leaf target;
- once in that state, projected radius below 12 px: return to the 20-root target;
- between 12 and 20 px: retain the previous state (hysteresis);
- the available GPU page budget can cap the actual selected leaf count;
- if the page-cache capacity is below 40, the current implementation deliberately stays at the twenty roots because it cannot safely hold source and target covers together.

This means the current implementation is **20-root-first**, not a strict global prohibition on all child tiles. If the intended future policy is exactly twenty pages at every zoom level, remove/disable the close-range refinement target in `webgpu-geodesic-surface-system.ts` and update its tests/audits. Do not change the canonical 20-face topology.

## 2. Camera-driven activation

The WebGPU backend first orders bodies by projected importance, then determines which bodies should participate in surface rendering.

### Planet visibility rule

A non-star body is eligible for visible rendering when:

1. its projected radius is at least **5 screen pixels**; and
2. its bounding sphere may intersect the camera frustum.

The 5 px test avoids generating and uploading texture pages for tiny, effectively invisible planets. The star is a special case: it bypasses the 5 px threshold and is considered for rendering even when it is extremely small, because it remains the system's light source and visible stellar object.

This is a screen-space activation threshold, not a physical-distance threshold. It naturally adapts to viewport size, field of view and body size.

### Prioritization

Visible bodies are ordered by projected size/importance. The camera-focused body receives priority for the shared surface-page budget, followed by other visible bodies. This prevents a distant or low-impact body from consuming the pages needed by the object the player is inspecting.

## 3. Focused planetary system and hierarchy

The focused planetary system is resolved by walking upward through `parentId` until the body's top-level planet whose parent is the Sun is found.

Conceptually:

```text
Sun
 ├─ Planet A  ← active system root when focused here
 │   ├─ Moon A1
 │   ├─ Moon A2
 │   └─ Small body A3
 ├─ Planet B
 │   ├─ Moon B1
 │   └─ Small body B2
 └─ Planet C
```

When the player focuses a planet or one of its moons, the containing top-level planet identifies the active planetary system. The backend then considers all bodies in that same hierarchy, not only those currently visible in the camera.

### What happens to off-camera bodies in the active system

For a body in the focused planetary system that is not currently visible:

1. its runtime is created/reused;
2. its visible GPU tile set is cleared;
3. its twenty canonical root pages are marked for CPU residency pinning;
4. its non-pinned GPU pages are demoted;
5. root-page prefetch is started incrementally (currently one new root request per body per frame);
6. generated detail remains eligible for reuse from the CPU cache or IndexedDB.

This is the key exception to the 5 px visibility rule: a small moon does not need to occupy GPU texture-array layers while off-camera, but it can still have its coarse root coverage prepared in the background because it belongs to the active planetary system.

The current pinning policy specifically guarantees CPU warmth for the twenty root pages. Do not describe every high-detail child page as permanently pinned: detailed pages are retained subject to the CPU LRU budget and persistent storage.

## 4. Leaving a planetary system

When a body is no longer in the active camera/system working set:

- visible tile pins are released;
- non-pinned GPU pages are demoted/evicted from the GPU page arrays;
- the page payload is not intentionally thrown away just because its GPU layer is released;
- CPU cache entries remain reusable until CPU LRU pressure removes them;
- persisted entries can be restored from IndexedDB.

GPU demotion and CPU-data eviction are different operations:

| Layer | Purpose | What leaving a system does |
|---|---|---|
| GPU texture arrays | Fast sampling by the current draw calls | Release/demote pages that are no longer visible or pinned |
| RAM CPU cache | Keep generated typed-array pages ready for rapid re-upload | Keep warm roots pinned; other pages remain subject to LRU |
| IndexedDB | Persistent browser-side page store | Retain saved pages for later restoration, including after RAM eviction/reload |

A page that is demoted from GPU is not necessarily regenerated. If its CPU payload is still in RAM, it can be uploaded again. If RAM no longer has it, the manager attempts persistent storage before scheduling worker generation.

## 5. Page lifecycle: from body to rendered surface

The intended lifecycle is:

1. **Body/profile** — stable body ID, deterministic surface seed, physical profile and generator version are assembled.
2. **Activation** — camera visibility (5 px plus frustum) or active-system prefetch decides whether work is needed.
3. **Tile identity** — a root face (or a permitted close-range child tile) receives a deterministic key.
4. **RAM lookup** — return the existing typed-array page if the CPU LRU cache contains it.
5. **IndexedDB lookup** — otherwise restore the matching persisted page when available.
6. **Worker generation** — only on a true cache miss, run the Rust/WASM surface generator in the bounded surface Worker pool.
7. **CPU cache/persistence** — validate and retain the typed-array result in RAM; persist it asynchronously where configured.
8. **GPU upload** — upload the page into the matching layer of all five WebGPU texture arrays, subject to the per-frame upload budget.
9. **Pin/residency** — visible pages are pinned against GPU LRU eviction; active-system root pages can be pinned in CPU memory.
10. **Draw** — the geodesic renderer samples the page channels using the tile's page-layer mapping.
11. **Demotion** — when the page is no longer required on GPU, release its layer while retaining CPU/IndexedDB data where possible.

A cache hit must not be counted as a newly generated page. Likewise, GPU residency, CPU readiness, persistent storage and draw usage are separate lifecycle states and must remain separate in diagnostics.

## 6. The five surface channels

The page contract contains five distinct data channels. They are not interchangeable and the renderer must bind/sample each channel for the material system to work.

| Channel | CPU payload | WebGPU array format | Intended use |
|---|---|---|---|
| Albedo | RGBA8 | `rgba8unorm` | Base colour and colour variation |
| Normal | RGB8 | `rgba8unorm` (padded on upload) | Per-texel surface normal for lighting |
| Height | Float32, metres | `r32float` | Physical relief/displacement and coverage bounds |
| Roughness | R8 | `r8unorm` | Micro-surface reflection response |
| Material ID | R8 | `r8unorm` | Stable material-family selection |

The CPU page payload is 13 bytes per texel (4 + 3 + 4 + 1 + 1). The GPU representation is budgeted at 14 bytes per texel because the three-channel normal is padded to four channels for portable WebGPU texture formats.

The page cache currently allocates five texture arrays incrementally, one array per initialization step/frame. It uses a two-dimensional page plus gutters; the configured gutter is currently two texels on each edge. The page size is therefore `resolution + 2 * gutter`.

### Generator rules that must be preserved

- Evaluate the surface in normalized global body-space directions, never independent tile-local UV noise.
- Identical body profile, seed, algorithm version, tile identity and resolution must produce deterministic data.
- Adjacent faces must agree at shared directions, including their gutters.
- Derive the normal channel from the same height field written to the height channel.
- Keep height finite and in physical metres; keep roughness normalized to [0, 1].
- Material IDs must remain stable within the versioned material table.
- Changing a generator algorithm requires cache-version invalidation so old pages cannot masquerade as new output.
- Keep generation off the UI thread and preserve transferable typed-array worker results.

### Stars and giant planets: renderer-path caveat

The Rust surface generator contains body-family-specific branches, including stellar appearance and gas/ice-giant atmospheric fields. However, the current `WebGPUGeodesicSurfaceSystem.drawBody()` explicitly declines the geodesic page path for `gas-giant` and `ice-giant` profiles. Those bodies currently use the full-sphere giant-material rendering path rather than the same geodesic five-page draw path used by solid bodies. A star profile is not rejected by that guard and can use the geodesic surface path.

Therefore, do not claim that all five generated page channels are currently sampled by the active geodesic renderer for every gas giant. If unifying giants with the five-channel page renderer later, that is a separate renderer integration task: remove the exclusion only after the giant shader/material path can correctly consume cloud-top height, normals, roughness and material IDs without treating a gas giant as solid terrain.

## 7. Worker, RAM, IndexedDB and GPU responsibilities

### Worker

The active geodesic page generator is Rust/WASM in `crates/cosmo-core/src/surface.rs`, invoked through the surface worker protocol. TypeScript profile adapters and reference helpers must remain contract-compatible. Mesh generation and page generation use the bounded surface worker infrastructure; avoid moving either workload back to the UI thread.

### RAM

`VirtualSurfaceManager` owns the CPU LRU cache, request de-duplication, CPU pin set, lifecycle status and worker requests. A second request for an in-flight page should reuse the existing promise instead of generating the same page twice.

### IndexedDB

The page store is the persistent fallback behind RAM. A RAM miss should try persistent storage before scheduling generation. Persistence errors must not corrupt a valid in-memory page; they should be tracked diagnostically and the request should still be able to generate/return a page.

### GPU

`WebGPUSurfacePageCache` owns five texture arrays and a bounded set of resident page layers. It tracks pins and uses LRU eviction for unpinned layers. A GPU eviction must not delete the corresponding CPU or IndexedDB payload.

Visible-page pins are updated by set differences. Do not reintroduce a per-frame release-all/re-pin-all cycle: unchanged visible pages should keep their pins across frames.

## 8. Why this approach is fast

The improvement comes from reducing unnecessary work and reusing completed work, not from making each generated texel cheaper:

- invisible planets do not automatically demand GPU pages;
- a 5 px threshold filters bodies that have no useful on-screen footprint;
- the focused planetary hierarchy is warmed in CPU memory without forcing every off-camera body to occupy GPU layers;
- twenty root faces provide a complete coarse spherical representation;
- root prefetch is incremental rather than a burst of twenty requests at once;
- GPU page residency is limited to the active working set;
- RAM and IndexedDB hits avoid repeating Rust/WASM generation;
- persistent visible pins avoid per-frame cache churn;
- deterministic page identity makes reuse safe.

### Observed timings from the player's browser session

The following are user-observed results for the build being documented, not CI benchmarks or universal timing guarantees:

| Scenario | Observed time |
|---|---:|
| Initial texture loading with relatively few celestial bodies | about 1 second |
| Saturn/large giant system with many moons and bodies | about 4 seconds for the full warm-up |
| Demotion/release of already prepared GPU textures when leaving a system | about 0.5 seconds |

The actual time depends on body count, worker scheduling, browser storage state, page resolution, GPU page budget and whether data is already in RAM or only in IndexedDB.

## 9. Recovery checklist: restore this strategy after a regression

If a future change makes surface loading slow or causes pages to disappear, check these invariants in order:

1. **Topology:** `baseGeoTiles()` still returns exactly twenty canonical root faces.
2. **Visibility:** non-stars use the projected-radius threshold of 5 px and frustum culling before visible page requests; stars retain their explicit exception.
3. **Priority:** visible bodies remain ordered by projected importance and the focused body receives first access to the shared page budget.
4. **System identity:** `rootPlanetSystemId()` walks the body-parent chain to the top-level planet under the Sun.
5. **Warm roots:** off-camera bodies in the focused system call `retainBodySurface()`, pin CPU root residency and prefetch incrementally.
6. **Demotion:** leaving the working set releases GPU layers without deleting valid CPU/IndexedDB payloads.
7. **Cache lookup order:** RAM → IndexedDB → worker generation.
8. **Request de-duplication:** simultaneous requests for the same key share one in-flight operation.
9. **GPU pins:** visible page pins are changed by set difference, not cleared and rebuilt every frame.
10. **Upload budget:** keep the bounded per-frame upload budget and incremental five-array initialization.
11. **Channel contract:** all five arrays remain allocated, uploaded and bound in the correct order.
12. **Versioning:** bump the surface algorithm/cache version whenever generated page contents or identity semantics change.
13. **Fallback:** keep the smooth coverage sphere underneath generated relief so an incomplete upload never exposes a hole.
14. **Tests/audit:** update tests for the intended policy and run the complete quality gate before deployment.

### Files to inspect first

- `src/rendering/webgpu/webgpu-backend.ts` — 5 px activation, focused-system selection, body ordering and off-camera retention.
- `src/rendering/webgpu/webgpu-geodesic-surface-system.ts` — root topology, visible-face selection, LOD budget, page requests, transitions and drawing.
- `src/rendering/webgpu/webgpu-surface-runtime.ts` — per-body page/mesh requests, root prefetch, CPU pins and GPU demotion.
- `src/rendering/geodesic/virtual-surface-manager.ts` — RAM LRU, request de-duplication, IndexedDB fallback and worker dispatch.
- `src/rendering/webgpu/webgpu-surface-page-cache.ts` — five GPU arrays, upload, page-layer pins and GPU LRU.
- `crates/cosmo-core/src/surface.rs` — authoritative Rust/WASM page generation.
- `src/rendering/geodesic/surface-profile.ts` — body profile and deterministic surface identity.

## 10. Validation and boundaries

Run the repository quality gate after changes:

```bash
npm run check
cargo test --workspace
npm run build
```

Use the actual CI workflow if the repository's current scripts differ. CI verifies source/build contracts; it does not measure real browser GPU performance. Final confirmation of FPS, loading time, texture appearance and system-switch latency must be done in the target browser/GPU.

This document records the architecture and observed behavior of the development revision in which it was added. If the implementation changes, update this document in the same change rather than allowing it to become a historical description mistaken for current behavior.
