# WebGPU renderer — implementation and verification status

Last repository audit: 2026-11-28
Audited branch: `test`
Audited code commit: `cd44b05c41404fa8f99922abb44f931f49a75579`

## Active renderer

The application uses the native WebGPU renderer as its only graphics backend. The active scene is assembled by `src/presentation/solar-3d.ts` and submitted to `WebGPUBackend.render(WebGPUFrame)`. Physics remains the source of truth for body positions, velocities, orbital state, simulation time and rotation.

There is no WebGL2 runtime fallback. If WebGPU initialization or device recovery fails, the application reports that WebGPU is unavailable rather than silently switching to a different renderer.

The older WebGL2 geodesic and ring renderers, GLSL materials, and cube-map surface generator are not part of the active frame path. See `src/rendering/README.md` for the active architecture and coordinate contracts.

## Implemented in the active WebGPU path

- Native adapter/device initialization, WGSL compilation checks, canvas configuration, device-loss reporting and recovery handling.
- Live simulation body transforms, camera-relative render coordinates, orbit paths and simulation-driven rotation.
- Geodesic solid-body surfaces based on 20 icosahedron root faces, screen-space Quadtree LOD, 2:1 balancing, edge stitching and bounded mesh/page caches.
- The Quadtree selector preserves a complete 20-face icosphere leaf cover: frustum- or horizon-culled regions stop refining but retain coarse fallback leaves. Hidden faces therefore keep textured surface coverage while detailed front-facing regions refine; GPU depth occlusion hides the far hemisphere naturally.
- Five procedural geological channels: albedo, normal, physical height in metres, roughness and material ID.
- Worker-based surface and mesh generation, progressive GPU page initialization/uploads, shared cache budgeting and visible-page prioritization.
- Parent/child LOD transitions with fragment-level color blending, parent coverage while child resources load, and a separate final depth pass.
- Gas/ice giant direction-space band and storm shading.
- Atmospheric Rayleigh/Mie single-scattering approximation and independently configured cloud shells with bounded volumetric density integration.
- Planet/moon finite-disc eclipse approximation, analytical terrain/atmosphere shadows, ring illumination and ring shadows on host planets.
- Linear floating-point scene target, bloom extraction/blur, exposure, Reinhard/ACES tone mapping, glare and lens-flare composition.
- Graphics presets, render scale, MSAA negotiation and adaptive quality controls.
- Deferred retirement of GPU meshes and render targets until submitted queue work has completed.
- Shared surface-page budgeting reserves the 20 root-face pages required by every later visible solid body before allowing higher-priority planets to consume additional LOD pages.
- If the current and target LOD coverages cannot coexist within the shared GPU budget, the renderer retains the current complete coverage and retries the LOD change later instead of dropping the old surface before the new pages are ready.

- Geodesic square-page UV mapping now gives all three triangle edges the same linear parameterization. Adjacent root-face borders therefore evaluate the same world-space sample directions instead of using face-dependent square-root edge spacing.
- Height displacement in the vertex shader uses bilinear interpolation of the R32Float page instead of flooring UVs to a single texel. This removes page/mesh-resolution-dependent edge quantization.
- The Rust/WASM reference generator uses the same square-to-triangle mapping as the TypeScript worker generator, preserving cross-runtime channel parity.
- Solid bodies now retain a same-scene native WebGPU sphere while their geodesic page arrays, worker tiles or GPU meshes are not ready. The procedural sphere is replaced by the geodesic surface as soon as a complete drawable coverage exists; it is not a WebGL fallback.
- GPU page initialization and geodesic draw failures no longer abort the complete frame. Upload, mesh, topology and frame errors are retained in diagnostics, together with the number of bodies currently using the bootstrap sphere.

- The shared GPU page-array capacity is now sized from the number of solid bodies in the scene: it reserves 20 root pages per body plus a bounded LOD reserve, up to the adapter's supported array-layer limit (1024 requested when available). The GPU byte budget is raised only to the allocation required for that root coverage; actual capacity remains bounded by the device's granted `maxTextureArrayLayers`.
- Surface streaming rotates its starting body every frame and divides the per-frame upload quota across the remaining visible bodies. Mesh generation has a separate bounded per-frame quota so it cannot occupy the entire Worker queue ahead of missing root pages.
- High and Ultra presets can use up to two and three workers respectively, subject to the browser-reported logical-core count while leaving one logical core available to the UI. The bounded worker queue now holds up to 12 tasks.
- Each eligible solid body prewarms one of its 20 root-face pages per frame at background priority. A historical prefetch-completion marker never substitutes for actual GPU/RAM residency: if a page is absent from GPU and RAM, it is requested again and restored from IndexedDB when available. Diagnostics expose prefetch progress and the browser-reported `hardwareConcurrency` value.
- High and Ultra presets raise the upload budget to six and eight pages per frame respectively. CPU page-cache budgets are preset-based: Low 128 MiB, Medium 256 MiB, High 512 MiB and Ultra 8 GiB. The Ultra budget is a soft RAM ceiling and is not pre-allocated.
- The post-processing sun coordinate now uses the same top-left UV origin as the fullscreen WebGPU shader. Bloom blur offsets are calculated from the actual internal scene target dimensions, including render-scale changes.

These are implemented rendering systems and approximations; they are not claims of physically complete climate, radiative-transfer or shadow-map simulation.

## Automated verification

The current `test` branch contains the edge-mapping, bilinear-height, visible-bootstrap, expanded shared-page allocation, fair streaming, optical-UV, multi-worker throughput and root-prefetch changes described above.

GitHub Actions run [46160039790](https://github.com/H1kire/Cosmo-riders/actions/runs/46160039790) completed successfully on 2026-11-28. Rust computational tests, WASM package build, dependency installation, the complete repository audit, Pages publication and the live Pages/MIME smoke check all passed.

CI verifies source/build/runtime packaging, but it does not establish visual correctness on a physical browser/GPU.

## Remaining acceptance work — not marked complete

1. Perform a real browser/WebGPU visual review of the complete Solar System, including near-surface and distant views.
2. Verify tile seams, 2:1 edge stitching, parent coverage, crossfade continuity, depth ordering and temporal stability while the camera moves and zooms.
3. Inspect surface sharpness and physical relief at multiple altitudes for every solid-body profile; verify all five channels are sampled consistently.
4. Tune and compare solar exposure and color response for inner planets, gas giants, ice giants, moons and the night side.
5. Inspect atmosphere silhouettes, cloud layering/wind, gas-giant bands/storms, rings, eclipses and ring shadows at multiple viewing angles.
6. Measure frame pacing, CPU/backend encode time, GPU time, upload spikes and memory/cache pressure at distant, orbital and close-up camera distances.
7. Verify each graphics preset and adaptive-quality transition on representative WebGPU hardware.

The repository's current environment does not provide evidence for these browser/GPU visual acceptance checks. They must remain explicitly pending until a real runtime review is performed. Do not describe the graphics overhaul as fully visually verified based only on CI.

## Known technical limits

- Surface geology is deterministic procedural generation, not a geological evolution simulation.
- Atmospheric rendering is a bounded single-scattering approximation, not full multiple scattering or spectral radiative transfer.
- Clouds are bounded view-ray integrations over spherical layers, not a weather or fluid simulation.
- Planetary, eclipse and ring shadows are analytical approximations; cascaded shadow maps are not implemented.
- The planetary catalogue uses J2000 mean elements and a hierarchical two-body approximation, not a DE440/Horizons ephemeris integration.
- WebGPU does not expose a portable physical VRAM usage counter; cache allocation diagnostics are estimates derived from texture descriptors.

## Branch safety

All work for this graphics revision must remain on `test`. Do not modify or merge into `main` as part of this task.

## Geodesic Surface Residency Manager — initial implementation

The active WebGPU surface pipeline now has a three-tier CPU-side page lifecycle around its GPU texture-array cache:

`Generate → GPU Resident → RAM Cached → IndexedDB Stored → Restore`

- `surfaceTileKey()` remains the canonical deterministic identity and includes body/planet ID, generation seed, complete geological profile including algorithm version, geodesic face/path/LOD, resolution and gutter.
- `VirtualSurfaceManager` checks RAM first, then IndexedDB, and only calls the worker pool when neither tier contains the requested page.
- Concurrent requests for the same page share one in-flight manager operation, avoiding duplicate database reads and duplicate generation.
- Newly generated page payloads are persisted asynchronously as typed-array data; the RAM copy is protected until the IndexedDB transaction completes. A restored page is uploaded into a fresh WebGPU array layer; GPUTexture objects themselves are never persisted.
- IndexedDB failures, unavailable storage, invalid records and quota errors degrade to the existing RAM/worker path without breaking rendering.
- Diagnostics now separate RAM hits, persistent hits, newly generated pages, persistent writes/errors, IndexedDB availability and explicit GPU demotions.
- Surface detail has a hard camera-to-body distance boundary at 1.26 million kilometres (the Saturn–Titan apocentre reference). At and inside the boundary, solid bodies use the geodesic Quadtree surface pipeline; outside it, the detailed geodesic path is skipped and the lightweight native WebGPU sphere remains visible. This prevents distant bodies from generating visible LOD pages. On crossing outward, existing surface data is retained for a 15-second grace period, then root CPU pins are released and non-pinned GPU pages for that body are demoted. On return, geodesic detail resumes from GPU/RAM/IndexedDB where available. Bodies continuously inside the range for 30 seconds have their twenty canonical root pages pinned in CPU RAM. The 30-second warmup controls root-page pinning, not whether nearby visible detail can start.
- A root page previously generated but later evicted from RAM is no longer permanently skipped by the historical prefetch-completed marker; it can be restored from IndexedDB.

The initial implementation is covered by unit tests for persistent restore, generation deduplication, 30-second warmup, 15-second exit grace and diagnostics. Browser-level IndexedDB quota behavior, actual GPU restore latency, and physical-browser camera-turn acceptance remain pending.

Ultra CPU page cache is now 8 GiB (High 512 MiB, Medium 256 MiB, Low 128 MiB). This is a soft ceiling: RAM is consumed only by actual restored/generated pages and is never pre-allocated. Legacy localStorage values are migrated to the selected preset so an old 128 MiB override cannot silently cap Ultra.

Generated pages are temporarily protected in RAM until their IndexedDB write transaction completes. Only after the durable write succeeds or fails can the CPU LRU evict that page; failed writes are counted and surfaced instead of being reported as successful persistence.

IndexedDB requests persistent origin storage when supported and reports storage usage/quota, grant status, pending writes and the last persistence error. IndexedDB unavailability and malformed records are explicit persistence errors.

The worker pool remains unchanged in this phase. The planned increase to three workers is intentionally deferred until the residency pipeline has been verified.


## Planet surface seam prevention — synchronized displacement

- Relief displacement now uses one 280 ms morph clock per planetary body instead of starting an independent morph timer for every GPU mesh upload.
- Asynchronous tile uploads can no longer leave neighbouring patches at different displacement phases. This removes a source of temporary geometric cracks that appeared as background/space showing through the textured surface while the camera moved or LOD pages arrived.
- Parent/source and target/depth passes use the same body morph value; LOD crossfade still uses its separate pixel-level alpha transition.
- This change does not make the solid surface transparent and does not alter atmosphere/cloud transparency.
- Runtime visual acceptance remains pending: rotate the camera around a close-up planet and watch the surface during tile uploads and LOD transitions.


## Surface continuity and persistent storage budget — 2026-11-28

- Geological height sampling is now LOD-independent. Previously the high-frequency micro-relief changed its FBM octave count according to `tile.level`; the same world-space point therefore received different heights in parent and child pages. That directly breaks the shared displacement surface at LOD boundaries and can expose the black scene background. All LODs now sample the same deterministic micro-relief field (three fixed octaves). The surface algorithm version is bumped from 2 to 3, so IndexedDB keys for old LOD-dependent pages no longer match. The version-2 storage migration also clears the old page store, preventing stale payloads from being restored into the corrected renderer.
- Solid generated albedo texels are explicitly tested to remain alpha 255; crossfade alpha remains a separate renderer transition value.
- Ultra's RAM page-cache soft ceiling is 8 GiB. It is a maximum, not an up-front allocation; the cache still evicts unpinned pages when it reaches the configured budget.
- IndexedDB has an independent 8 GiB application payload ceiling. Each stored record contains the five typed-array channels plus schema/key/timestamp/byte-length metadata. The database schema is version 2: its compact metadata object store tracks payload bytes and last access without scanning/loading every large typed-array page at startup. The schema migration clears old cached pages because their LOD-dependent relief is obsolete. Writes are serialized; least-recently-used records are evicted atomically from both the page and metadata stores before a new page is committed if required.
- Diagnostics distinguish browser-origin `usageBytes/quotaBytes` from the application's exact typed-array payload estimate `databasePayloadBytes`, the configured `databaseBudgetBytes`, and `databaseRecords`. Browser quota remains authoritative and can be lower than the app's 8 GiB ceiling.
- IndexedDB stores generated CPU payloads, not GPU texture objects. GPU layers are recreated from the persisted typed arrays after restore.
- Automated tests cover LOD-independent relief source invariants, opaque generated albedo, 8 GiB RAM/IndexedDB ceilings and LRU eviction planning. Physical browser visual acceptance is still required; this change is not claimed as visually verified on the user's GPU.


## Geodesic black-gap coverage guard — 2026-11-28

- The WebGPU backend now draws a shallow inner coverage sphere after a successful geodesic surface draw.
- Its model scale is computed from the same conservative negative-height envelope used by the surface generator, leaving translation unchanged. The shell is placed below the lowest possible generated terrain even for small moons with large relief-to-radius ratios.
- The ordinary opaque scene pipeline writes depth for the shell. Geodesic terrain has already written nearer depth where it exists, so the shell only fills pixels where the geodesic coverage left a hole; it does not blend over correctly rendered terrain.
- This is a visual coverage safety net, not a claim that the underlying tile topology defect is fully diagnosed. If the shell appears, it proves that the geodesic coverage was missing at those pixels and provides a basis for a targeted edge/depth investigation.


## Runtime topology coverage audit — 2026-11-29

- The active geodesic topology audits all twenty root-face parameter domains after Quadtree balancing. It checks duplicate/invalid IDs, parent/descendant conflicts and per-face leaf coverage.
- Every edge of every active leaf is checked against shared great-circle edge intervals. Missing edge coverage, over-coverage and 2:1 neighbor violations are counted separately.
- A desired topology is rejected before replacing the last accepted tree if the audit fails. The previous complete topology remains active.
- The graphics diagnostics panel reports aggregate and per-body topology status, edge gaps, over-coverage, neighbor-level difference, face coverage error and active transitions.
- This automated topology acceptance guard does not replace physical browser/GPU visual verification.


## Coverage-shell relief ordering correction — 2026-11-29

- The inner coverage sphere no longer assumes a universal 0.99 radius scale or a universal 0.3% relief cap.
- Its radius is derived from the exact per-body negative displacement envelope exported by the surface generator. This keeps the safety shell behind all generated valleys, including small irregular moons such as Phobos and Deimos.
- The fallback remains a diagnostic safety net, not a substitute for fixing any topology or depth defect.


- Added numerical page-sampling seam tests: all thirty icosahedron root edges are sampled from both faces, and a fine-child/coarse-parent boundary is compared at matching sample positions. This verifies the square-page ↔ triangular-face UV contract numerically, not only by testing a local UV round-trip.


## Parent/child edge parameterization — 2026-11-29

- Root cause candidate confirmed by geometry: normalized spherical midpoints change the edge parameterization inside child tiles. Removing odd fine-edge vertices therefore did not make the remaining vertices coincide with parent-edge vertices.
- Quadtree subdivision now stores arithmetic midpoints in the root face's affine barycentric plane. Unit-sphere normalization occurs only when a direction is sampled for mesh/page generation.
- Culling bounds, tile centers and neighbor-edge calculations explicitly normalize the affine vertices before angular operations.
- Rust/WASM and TypeScript geometry must use the same midpoint convention. Automated tests compare parent edge samples against every second child edge sample for all three edge orientations.


## Geometry mapping cache invalidation — 2026-11-29

- Bumped the procedural surface algorithm identity from version 3 to version 4. The affine quadtree midpoint convention changes the world-direction sampled by existing child tile keys, so prior IndexedDB payloads must not be reused with the new geometry.


## Persistent base sphere beneath geodesic surface pages — 2026-11-29

Solid-body surface rendering now draws a continuous base-colour sphere before submitting geodesic surface tiles. The base sphere is scaled below the conservative minimum generated terrain height and writes depth; resident geodesic tiles are then rendered in front of it and replace its colour with generated albedo/normal/height/roughness/material data. Missing, delayed, or transitioning pages therefore reveal the planet-colour base instead of the cleared black scene background. If geodesic rendering is not ready, the normal full-size sphere fallback is still drawn.

Heliocentric labels and planetary orbit opacity now use a quintic fade from 0.15 AU to full visibility at 0.2 AU. Satellite visibility thresholds are unchanged. Focused camera far clipping retains a 40 AU minimum scene range so Neptune's orbit and the primary star are not cut off; the unfocused map retains 100 AU. The focused near plane is allowed to move farther from the camera while remaining inside the camera-to-surface clearance, improving depth precision.

Visual confirmation still requires a browser/GPU run on the target machine; CI verifies code, tests, build, and deployment but cannot confirm the rendered surface appearance.


## User-verified rendering baseline — 2026-11-29

The project owner tested the current `test` branch in the browser and confirmed that the planet surface textures now remain continuous while moving the camera: the previous black/transparent-looking surface gaps are no longer visible. Treat the current base-sphere-underlay + geodesic-page rendering order, the smooth un-displaced coverage underlay, and the related surface coverage/depth behavior as a **known-good baseline**. Do not modify, reorder, remove, or refactor these texture/surface-coverage paths while repairing unrelated rendering features. Any future surface change must be isolated, justified by a reproducible surface defect, and checked against this baseline.

The same user test reports that heliocentric orbit lines and body labels are currently not working as intended after the recent visibility/frustum changes. This is a separate regression to investigate. Repair orbit paths and label visibility independently; preserve the verified surface-rendering baseline. The star must remain visible at all camera distances, planetary orbit visibility should fade from 0.15 AU to fully visible at 0.2 AU, and satellite-specific behavior must remain distinct from parent-planet behavior.

This status is based on user visual verification; CI does not validate the rendered appearance.


## Orbit/label regression repair — 2026-11-29

The heliocentric orbit fade is driven by the camera's distance from the current focus (the common system-map zoom), rather than independently by each planet's camera distance. This makes parent-planet orbit paths enter together between 0.15 and 0.2 AU. Per-body close-range fade remains as a separate protection near an individual planet. Satellite orbit selection remains restricted to the focused parent system or the focused satellite; satellite detail keeps its 0.004 AU threshold. Satellite labels are now permitted both while their parent is focused and while the satellite itself is focused.

The focused camera far plane now expands to 70 AU only when the heliocentric system-map fade is active (camera distance >= 0.15 AU). At close local zoom it still includes the primary star using the measured camera-to-star distance, without forcing the full 70 AU depth range onto satellite/planet close-ups. The unfocused system map remains at 100 AU.

The continuous surface base-sphere/geodesic overlay confirmed by the project owner is unchanged.


Orbit ribbon construction now handles the degenerate camera-facing case explicitly. If the view direction is parallel (or nearly parallel) to the orbit tangent, the side vector is derived from the previous stable side or a least-aligned reference axis, then projected perpendicular to the tangent. This prevents zero-area ribbon segments and line gaps caused by a parallel fallback vector. Ribbon width is 2.0 px and orbit contrast/opacity are slightly increased; the WebGPU MSAA path remains active.


Heliocentric orbit paths no longer use a second fade based on camera distance divided by each planet's physical radius. That legacy per-body radius fade contradicted the requested shared system-map threshold (e.g. a 0.2 AU view near Jupiter could still nearly hide Jupiter's own orbit). All parent-planet orbit paths now use only the common focused-camera fade from 0.15 to 0.2 AU; local satellite-orbit behavior remains separately gated.
