import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { VolumeFieldResidencyCache, selectVolumeFieldLod } from '../src/planetary-simulation/volume-field-residency.ts';

function brick(
  bodyId: string,
  fieldId: string,
  revision = 1,
  dimensions: readonly [number, number, number] = [2, 2, 2]
) {
  const sampleCount = dimensions[0] * dimensions[1] * dimensions[2];
  return createVolumeFieldBrick({
    bodyId, fieldId, domain: 'atmosphere', quantity: 'density', unit: 'kg/m3',
    revision, brickCoord: [0, 0, 0], originM: [0, 0, 0], spacingM: [1, 1, 1],
    dimensions, values: new Float32Array(sampleCount)
  });
}

test('volume residency cache is byte-budgeted and retains shared brick buffers without copying', () => {
  const cache = new VolumeFieldResidencyCache(64);
  const a = brick('jupiter', 'density-a');
  const b = brick('jupiter', 'density-b');
  assert.equal(cache.put(a), true);
  assert.equal(cache.get(a.key)?.values, a.values);
  assert.equal(cache.put(b), true);
  assert.equal(cache.residentBytes, 64);
  assert.equal(cache.residentBricks, 2);
  assert.equal(cache.diagnostics.hits, 1);
});

test('volume residency cache evicts least-recently-used unpinned bricks first', () => {
  const cache = new VolumeFieldResidencyCache(64);
  const a = brick('jupiter', 'a');
  const b = brick('jupiter', 'b');
  const c = brick('jupiter', 'c');
  cache.put(a); cache.put(b);
  cache.get(a.key);
  assert.equal(cache.put(c), true);
  assert.equal(cache.get(b.key), null);
  assert.ok(cache.get(a.key));
  assert.ok(cache.get(c.key));
  assert.equal(cache.diagnostics.evictions, 1);
});

test('pinned bricks survive pressure and oversized bricks are rejected without disturbing residency', () => {
  const cache = new VolumeFieldResidencyCache(64);
  const a = brick('saturn', 'a');
  const b = brick('saturn', 'b');
  cache.put(a); cache.pin(a.key); cache.put(b);
  assert.equal(cache.put(brick('saturn', 'oversized', 1, [4, 4, 4])), false);
  assert.equal(cache.get(a.key)?.key, a.key);
  assert.equal(cache.get(b.key)?.key, b.key);
  assert.equal(cache.evict(a.key), false);
  assert.equal(cache.unpin(a.key), true);
  assert.equal(cache.evict(a.key), true);
  assert.equal(cache.residentBytes, 32);
});

test('body revision invalidation removes stale unpinned bricks and preserves pinned residency', () => {
  const cache = new VolumeFieldResidencyCache(128);
  const stale = brick('neptune', 'density', 1);
  const current = brick('neptune', 'temperature', 2);
  cache.put(stale); cache.put(current); cache.pin(stale.key);
  assert.equal(cache.invalidateBodyRevision('neptune', 2), 0);
  cache.unpin(stale.key);
  assert.equal(cache.invalidateBodyRevision('neptune', 2), 1);
  assert.equal(cache.get(stale.key), null);
  assert.ok(cache.get(current.key));
});

test('volume LOD increases sampling stride with distance and rejects sub-pixel bodies', () => {
  const base = {
    bodyRadiusM: 1_000_000, baseVoxelSizeM: 1000,
    viewportHeightPx: 1080, verticalFovRadians: Math.PI / 3,
    targetPixelsPerVoxel: 1, maxLevel: 6
  };
  const near = selectVolumeFieldLod({ ...base, cameraDistanceM: 1_100_000 });
  const far = selectVolumeFieldLod({ ...base, cameraDistanceM: 20_000_000 });
  const tiny = selectVolumeFieldLod({ ...base, cameraDistanceM: 1e12 });
  assert.equal(near.visible, true);
  assert.ok(far.level > near.level);
  assert.ok(far.sampleStride > near.sampleStride);
  assert.equal(tiny.visible, false);
  assert.equal(tiny.level, 6);
});

test('volume LOD validates physical and projection inputs', () => {
  assert.throws(() => selectVolumeFieldLod({
    cameraDistanceM: -1, bodyRadiusM: 1, baseVoxelSizeM: 1,
    viewportHeightPx: 100, verticalFovRadians: 1
  }), /finite distances/);
});
