# Regional thermal emission binding

This stage introduces an explicit presentation adapter between authoritative
Regional thermal snapshots and the geodesic renderer's tile keys.

## Mapping contract

- A caller supplies `regionId -> tileKeys` bindings. Region IDs are not
  inferred from geodesic face numbers or quadtree paths.
- Each tile has exactly one regional owner. Overlapping ancestor/descendant
  bindings are accepted only when they name the same physical region.
- A region's visible-surface temperature is the heat-capacity-weighted mean
  of its `surfaceSolid`, `surfaceLiquid`, `surfaceIce`,
  `gasGiantAtmosphere`, and `iceGiantAtmosphere` reservoirs.
- Generic atmosphere and subsurface reservoirs are excluded from direct
  surface emission; they require their own atmospheric rendering path.
- A region without a valid surface reservoir produces no emission. No
  fallback or fabricated temperature is used.

## LOD split/merge resolution

`resolveRegionalThermalLeafBindings(activeLeaves, bindings)` projects the
physical-region bindings onto the current active geodesic leaf cover:

- When a bound tile splits, all descendant leaves inherit that tile's region.
  This is valid because a binding explicitly assigns the entire parent tile.
- When a parent is restored by merging, it receives a region only if all four
  child subtrees are completely covered by that same region.
- Mixed-region and partially covered merged parents remain unmapped. The
  resolver never averages or guesses region ownership at a boundary.
- Conflicting ownership between an ancestor and descendant is rejected.
- The resolver is deterministic and side-effect free; it does not mutate
  simulation snapshots or the geodesic runtime.

The caller must run this resolver when the active leaf cover changes, then
publish the resulting leaf bindings with the regional snapshots. The helper
does not subscribe to topology events or perform per-frame work.

## Scope and limitations

This is still an explicit data bridge, not an automatic physical-region
partitioner. A thermal region must have authoritative tile coverage supplied
by the simulation host. The resolver preserves that coverage through LOD
refinement/coarsening; it does not create new physical regions or split their
thermal reservoirs.

## WebGPU draw integration

`WebGPUGeodesicSurfaceSystem.setRegionalThermalState(bodyId, snapshots, bindings)`
resolves snapshots once when the host publishes a thermal state and stores a
per-body tile-key map. During drawing, each active tile receives its region's
emission; unmapped tiles retain the body-wide profile emission fallback.
`clearRegionalThermalState(bodyId)` removes the override when a body's
regional simulation is unloaded.

The host must refresh the leaf bindings after the active LOD cover changes.
The new resolver provides the deterministic mapping operation needed for
that refresh; automatic lifecycle publication is a separate integration step.
