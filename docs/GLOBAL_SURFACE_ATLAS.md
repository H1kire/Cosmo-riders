# Global Spherical Surface Atlas

## Status

Architecture specification and implementation contract for the next procedural-surface generation stage. The active Rust/WASM generator remains the production path until the atlas sampler, cache versioning, worker protocol and renderer integration pass the complete quality gate. This document does not claim that a rendered global atlas is already active.

## Goals

- One deterministic, continuous planetary appearance independent of tile boundaries and LOD.
- The same global material provinces, coastlines, bands, crater fields and large terrain structures at every LOD.
- Geodesic tile pages are samples of one global field; a tile must never invent an unrelated local pattern.
- Progressive loading must keep a valid coarse cover visible while higher-detail pages are generated and uploaded.
- No giant monolithic bitmap allocation and no synchronous main-thread generation.

## Projection decision: twenty-face icosahedral virtual atlas

The canonical surface domain is the existing 20-face icosahedron. Each root face is a triangular chart. A normalized body-space direction is located in exactly one chart (with deterministic tie-breaking on shared edges), then represented by barycentric coordinates within that chart.

This is deliberately not an equirectangular UV map and not a cube map. It avoids polar stretching and keeps the atlas aligned with the existing geodesic hierarchy.

The atlas is virtual/streamed rather than one enormous in-memory image:
- The deterministic global field is evaluated in normalized body-space direction.
- A face-chart tile is materialized only when requested.
- Parent and child pages sample the same field at the same directions.
- The CPU/IndexedDB cache stores generated page payloads; the GPU cache stores only the currently resident working set.
- A later optional baked atlas may cache macro layers, but it must use the same chart coordinates and sampling contract.

## Generation stages

1. **Body profile** — stable body ID, seed, algorithm version, physical composition and body family.
2. **Global macro fields** — continents/oceans, geological provinces, ice fields, volcanic provinces, gas-giant zonal bands and large impact structures.
3. **Biome/material masks** — coherent masks derived from shared low-frequency fields; material-specific detail modulates the mask rather than replacing it with independent noise.
4. **Terrain fields** — elevation, crater/ridge/fault structures and body-radius-aware physical scaling.
5. **Microdetail** — high-frequency albedo, roughness and normal detail, added without changing macro placement.
6. **Geodesic page sampling** — each tile texel maps through its barycentric direction into the same global field.
7. **Worker result and persistence** — typed channels are transferred, validated, cached in RAM/IndexedDB, and uploaded incrementally to WebGPU.

## Five-channel output contract

Keep the existing channel meanings and stable material IDs:
- RGBA8 albedo
- RGB8 normal
- Float32 height in metres
- R8 roughness
- R8 material ID

Every field must be deterministic for (body profile, algorithm version, normalized direction). Rust/WASM remains authoritative for production tile generation; TypeScript reference code and tests must match it.

## LOD contract

LOD changes only sampling density and mesh tessellation, never the global surface identity:
- 20 root faces: distant representation.
- 120 leaves: medium representation.
- 360 leaves: near representation.
- 560 leaves: close representation.

These are target leaf counts, subject to the existing balanced-quadtree constraints. A target count is not a readiness claim.

The renderer must distinguish:
- selected topology leaves;
- queued page requests;
- pages being generated;
- CPU-ready pages;
- GPU-resident pages;
- meshes being generated;
- GPU-ready meshes;
- tiles actually submitted as draw calls.

A body may report the target LOD while it is still warming, but the diagnostics must expose the number actually ready and drawn. Do not replace a valid coarse cover until its replacement coverage is ready. The next progressive refinement stage should replace a parent patch only after the complete child set needed to cover that parent is ready, rather than waiting for the entire planet-wide target set.

## Progressive scheduling and memory

- Workers receive bounded, priority-ordered requests; no unbounded queue.
- Prioritize visible screen area and parent-cover completion, not body iteration order.
- Keep the UI/render thread available; generation, mesh building and persistence stay asynchronous.
- Upload only a bounded number of pages per frame.
- GPU residency is a shared finite working set. Do not promise 560 resident pages for every body simultaneously.
- A visible page is pinned while it participates in the active cover. Old pages remain available during a safe transition, then become evictable.
- Failed pages must be retriable with a bounded backoff and surfaced in diagnostics; never silently substitute a false "ready" count.

## Seam and LOD invariants

- Shared directions on adjacent faces and parent/child boundaries must produce identical macro values and heights.
- Tile gutters must sample the same global field outside the local chart.
- Normals are derived from the same displaced global height field.
- Parent/child crossfade must preserve the same macro image and must not reveal a different random seed or a material discontinuity.
- Keep 2:1 balancing, stitching, morphing and topology audits enabled.

## Versioning and migration

Any change to field definitions, channel semantics, material IDs, profile inputs, chart mapping or sampling precision increments the surface algorithm/cache version. Old persisted payloads must not be decoded under a new contract. Cache invalidation is intentional and must be documented.

## Acceptance tests

1. Deterministic output for repeated samples at identical directions.
2. Shared-edge equality across all 30 icosahedron edges.
3. Parent/child equality at matching sample directions.
4. All 20 charts cover the unit sphere with no gaps or ambiguous interior ownership.
5. Material masks remain coherent when LOD changes.
6. Rust and TypeScript reference samples agree within defined quantization tolerance.
7. Worker queue remains bounded and task failures are visible/retriable.
8. Diagnostics separately report selected, generated, CPU-ready, GPU-resident, mesh-ready and actually drawn tile counts.
9. A coarse cover remains visible while fine pages warm; refinement is progressive and never presents an empty planet.
10. Representative validation for every planet and natural-satellite profile, including Phobos and Deimos.

## Diagnostic naming implemented in the first code slice

The WebGPU system now exposes selected target tiles, GPU-resident target pages, GPU-ready meshes, fully ready target tiles, pending target tiles and per-body tiles actually submitted for drawing. These counters are intentionally distinct: the topology audit describes coverage, not texture or mesh readiness.

## Implemented foundation

- TypeScript and Rust now expose matching twenty-face chart lookup based on ray/triangle-plane intersection and barycentric coordinates.
- Rust exposes `sample_global_direction`; production `generate_tile` and the direct WASM sampler share the same global directional field.
- WASM exports `locate_geodesic_surface_chart` and `sample_global_surface`; a typed TypeScript wrapper is available for tools and validation.
- The global field remains sampled directly in normalized body-space direction. This is a virtual atlas: it avoids allocating a monolithic planet bitmap and naturally supports region/page streaming.
- Worker tile and mesh failures classified as transient are retried up to two times with bounded exponential backoff. Permanent profile/data validation errors are not retried. Retry and recovery counters are exposed in diagnostics.
- LOD refinement transitions are grouped by source parent. A parent region starts its own crossfade as soon as its complete descendant cover has resident pages and ready meshes; unrelated unfinished regions no longer block that region's refinement.
- Diagnostics now distinguish selected leaves, GPU-resident pages, GPU-ready meshes, fully ready targets, pending targets and actual draw submissions. The graphics log prints these separately.
- Automated coverage includes 4,000 deterministic sphere directions, all twenty chart centers, parent/child coverage grouping, and every explicit planetary/satellite profile in both TypeScript and Rust test suites.

## Remaining verification boundary

CI can validate deterministic generation, channel bounds, chart coverage, topology, worker recovery, type safety and build output. It cannot prove visual quality or GPU timing on a user's physical adapter. Final visual checks of Phobos/Deimos, seam behavior, parent/child crossfades and sustained 60 FPS still require an in-browser WebGPU session. The atlas is currently evaluated as a deterministic virtual field; a separately baked high-resolution macro cache remains an optional later optimization, not a prerequisite for correctness.
