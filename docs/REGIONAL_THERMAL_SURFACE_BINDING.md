# Regional thermal emission binding

This stage introduces an explicit presentation adapter between authoritative
Regional thermal snapshots and the geodesic renderer's stable tile keys.

## Mapping contract

- A caller supplies `regionId -> tileKeys` bindings. Region IDs are not
  inferred from geodesic face numbers or quadtree paths.
- Each tile key has exactly one regional owner.
- A region's visible-surface temperature is the heat-capacity-weighted mean
  of its `surfaceSolid`, `surfaceLiquid`, `surfaceIce`,
  `gasGiantAtmosphere`, and `iceGiantAtmosphere` reservoirs.
- Generic atmosphere and subsurface reservoirs are excluded from direct
  surface emission; they require their own atmospheric rendering path.
- A region without a valid surface reservoir produces no emission. No
  fallback or fabricated temperature is used.
- The resulting blackbody emission is copied to each tile explicitly bound
  to that region.

## Scope and limitations

The adapter is deterministic and side-effect free. It does not mutate thermal
snapshots, generate geometry, assign physical meaning to region IDs, or connect
itself to the live simulation lifecycle. The host still needs to publish
authoritative regional snapshots and maintain stable bindings as geodesic LOD
splits and merges. Since child tile keys differ from their parent, the host
must resolve bindings against the active leaf cover before drawing.

This is a data bridge, not yet a complete in-game regional heat map. The next
integration step is to supply current snapshots and active tile bindings to
the WebGPU draw path, with a bounded cache so unchanged regions do not trigger
per-frame recomputation.
