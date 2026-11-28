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
- Each visible solid body prewarms one of its 20 root-face pages per frame at background priority. Completed root prefetches are remembered so the background scheduler does not repeatedly regenerate pages evicted from the CPU cache. Diagnostics expose prefetch progress and the browser-reported `hardwareConcurrency` value.
- High and Ultra presets raise the upload budget to six and eight pages per frame respectively; Ultra also increases the CPU surface cache to 256 MiB.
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
