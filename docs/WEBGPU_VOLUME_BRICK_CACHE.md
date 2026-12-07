# WebGPU sparse volume brick residency

Sparse scalar XYZ bricks can be uploaded as individual R32Float 3D textures.

- Each texture uses the brick's actual XYZ dimensions and Float32 sample buffer.
- CPU and GPU byte budgets are tracked independently; the GPU cache reports descriptor-derived allocation estimates, not physical VRAM usage.
- LRU eviction skips pinned textures and destroys evicted GPU resources.
- Oversized bricks and dimensions beyond the device maxTextureDimension3D limit are rejected without evicting existing entries.
- Revisions replace stale textures; body revision invalidation removes stale unpinned resources.
- This is an explicit GPU resource manager. Binding its views into atmospheric WGSL is a separate integration step.

The implementation avoids a dense planet-wide 3D texture and allocates only sparse bricks requested by the caller.
