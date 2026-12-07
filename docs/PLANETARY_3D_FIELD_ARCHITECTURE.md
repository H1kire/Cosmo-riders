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
