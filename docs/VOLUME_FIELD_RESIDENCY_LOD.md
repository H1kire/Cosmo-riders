# Sparse volume residency and view-dependent sampling

The volume-field runtime now has a budgeted CPU residency cache and a projection-based LOD selector.

- Cache accounting uses the actual Float32 sample-buffer byte length and a caller-defined hard budget.
- Entries retain the original brick and sample-buffer references; the cache does not duplicate voxel arrays per material channel.
- LRU eviction skips pinned bricks; admission fails cleanly if pinned residency leaves insufficient budget.
- Body revision invalidation removes stale unpinned bricks, while pinned visible bricks remain until released.
- Volume LOD derives projected voxel size from physical metres, camera distance, vertical field of view and viewport height, then selects a power-of-two sample stride.
- Sub-pixel bodies can be marked invisible to the volume sampler; the selector does not allocate GPU buffers or alter the existing geodesic surface-page cache.

This stage establishes bounded residency and deterministic sampling policy. GPU upload integration remains an explicit later connection point; estimated CPU cache bytes are not reported as physical VRAM usage.
