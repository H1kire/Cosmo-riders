# Planetary 3D Field Architecture

## Implementation sequence

1. Physical radius and relief model
2. Unified Surface Height Field
3. Geometric displacement of geodesic tiles
4. Integration of existing geomorphology
5. XYZ volume fields
6. Volumetric materials and internal structures
7. 3D atmosphere and cloud layers
8. Dedicated gas-giant model
9. Memory, LOD and GPU optimization

## Stage 1 — physical radius and relief model

The existing celestial-body model already provides mass and mean radius. The geological profile derives surface gravity from those values. Stage 1 formalizes how those physical values constrain a solid body's radial surface geometry.

The SurfaceGeometryModel defines:

- baseRadiusM: the body's mean reference radius, in metres
- positiveReliefLimitM: maximum positive displacement
- negativeReliefLimitM: maximum negative displacement
- minimumRadiusM / maximumRadiusM: conservative radial bounds
- hasSolidSurface: false for gas and ice giants
- heightEncoding: signed normalized samples in [-1, 1]

Positive and negative relief have separate limits because mountain height and basin/ocean depth are not physically symmetric. Bounds scale conservatively with body radius and surface gravity, include broad body-class modifiers, and are capped to a fraction of the body's radius. They are engineering envelopes for procedural geometry, not measured extrema or a substitute for detailed lithosphere mechanics.

Gas and ice giants do not receive a fictitious solid terrain shell. Their atmospheric/cloud structures will be represented by separate 3D fields in later stages.

## Units and coordinate convention

- SI units internally; distances are metres.
- The radial reference is the mean radius supplied by the celestial-body model.
- A signed normalized height sample maps to a physical radial offset through surfaceHeightToMeters.
- The physical surface radius is baseRadiusM + heightMeters.
- The normalized height encoding is a data contract; existing procedural tile heights are not reinterpreted until Stage 2.

## Compatibility boundary

Stage 1 adds a pure physical geometry model only. It does not change the current surface generator, persisted tile payloads, renderer displacement, GPU cache, or visual output. The next stage will adapt the existing generator's output into the normalized physical height contract and bump the relevant generation/cache version when the tile payload semantics actually change.

## Stage 2 — unified Surface Height Field

The procedural geology sampler now has one canonical physical-height conversion path. Direct body-space sampling and geodesic tile generation both resolve the same surface sample into radial offset metres, using the Stage 1 geometry model.

- Solid-body height samples use the same asymmetric positive/negative limits in TypeScript and Rust.
- Existing catalogue relief envelopes are preserved where they were already explicitly defined.
- Uncatalogued solid bodies derive conservative limits from gravity, mean radius and broad surface class, with an eight-percent radius guard.
- The tile height channel stores physical radial offsets in metres; normals are derived from that displaced field.
- Direct global sampling exposes albedo, physical height, roughness and material id, and is tested against the corresponding generated tile texel.
- Gas/ice-giant cloud-top offsets remain a temporary atmospheric presentation channel; they are explicitly not classified as solid terrain. A later atmosphere stage will move them into their own volumetric representation.

The surface generator version is incremented to 59 so cached pages produced under the previous height-envelope rules cannot be reused for newly generated bodies.

## Stage 3 — geometric displacement of geodesic tiles

The active WebGPU geodesic renderer already samples the physical height channel in the vertex stage and moves each vertex radially by the sampled metre offset. This stage makes that deformation visible in both silhouette/depth and lighting:

- The vertex shader names and applies the height as a physical radial offset, scaled only by the body-wide LOD morph and optional height-scale control.
- Fragment geometric normals now derive from screen-space derivatives of the displaced world position, with outward orientation checked against the stable radial normal.
- Material normal-map detail is blended with, rather than allowed to overwhelm, the deformed geometric normal.
- The existing geodesic mesh topology, page sampling, gutter layout, and GPU cache remain unchanged.

This is still a radial height-field surface, not a volumetric voxel mesh. It is the appropriate first geometry representation for planetary crust and ocean-floor relief; true XYZ volumes remain Stage 5.

## Stage 4 — integration of existing geomorphology

All existing major landform families now feed the same signed body-space height accumulator before physical conversion. The TypeScript tile path and Rust core write that result into the same metre-based height channel; albedo, roughness and material remain parallel attributes rather than substitutes for relief.

A regression audit covers tectonic relief, impacts, sedimentary strata, rivers/deltas, alluvial fans, coastal abrasion, karst, rifts, glaciation, periglacial deposits, dunes, yardangs, landslides, volcanism and cryovolcanism. A second assertion verifies that the direct global sampler and generated tile path preserve this common field.

No individual landform receives its own unrelated radial displacement scale. Each feature contributes in the shared normalized geology domain, then the body's physical relief envelope converts the combined result to metres. This keeps overlapping forms composable and makes the same field usable by geometry, normals, LOD and future regional simulation.

## Stage 5 — sparse XYZ volume fields

Volumetric data is represented as sparse body-local Cartesian bricks, not one dense planet-wide voxel array. Each brick stores one scalar physical channel with explicit SI origin, per-axis spacing, XYZ dimensions, revision and domain metadata.

- The first brick contract is capped at 16 interior cells per axis plus a one-cell halo on each side (18 samples per axis maximum).
- Samples are x-fastest in a contiguous Float32Array.
- Trilinear sampling uses all three axes and returns no value outside the brick; it never silently clamps across missing neighbours.
- Central-difference gradients are expressed per metre and require valid halo neighbours.
- Separate field channels can represent density, temperature, pressure, composition or individual velocity components without coupling their units.
- Brick keys include body, field and integer XYZ brick coordinates for deterministic sparse residency and persistence.

This is a storage/sampling foundation only. It does not yet allocate planet-wide volumes, alter the current thermal solver, or upload voxel textures to the GPU. Chunk streaming, material channels, atmosphere integration and GPU budgets remain later steps.
