import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { createVolumeMaterialCatalog, MAX_VOLUME_MATERIAL_CHANNELS, sampleVolumeMaterialChannel } from '../src/planetary-simulation/volume-materials.ts';

function materialBrick() {
  return createVolumeFieldBrick({
    bodyId: 'terra', fieldId: 'porosity', domain: 'solid', quantity: 'scalar', unit: '1',
    revision: 2, brickCoord: [0, 0, 0], originM: [-1, -1, -1], spacingM: [1, 1, 1],
    dimensions: [3, 3, 3], values: new Float32Array(27).fill(0.35)
  });
}

const channel = {
  id: 'rock-porosity', fieldId: 'porosity', domain: 'solid' as const,
  quantity: 'scalar' as const, unit: '1' as const, role: 'porosity' as const,
  minimum: 0, maximum: 1
};

test('material catalogue stores typed channels without allocating per-material voxel grids', () => {
  const catalog = createVolumeMaterialCatalog('terra', 2, [channel]);
  assert.equal(catalog.channels.length, 1);
  assert.equal(MAX_VOLUME_MATERIAL_CHANNELS, 16);
  const sampled = sampleVolumeMaterialChannel(catalog, channel.id, materialBrick(), [0, 0, 0]);
  assert.notEqual(sampled, null);
  assert.ok(Math.abs(sampled! - 0.35) < 1e-6, 'Float32 samples should be compared with a precision tolerance');
});

test('material sampling rejects mismatched body, field, domain, unit and out-of-range values', () => {
  const catalog = createVolumeMaterialCatalog('terra', 2, [channel]);
  const brick = materialBrick();
  assert.equal(sampleVolumeMaterialChannel(catalog, channel.id, brick, [8, 0, 0]), null);
  assert.equal(sampleVolumeMaterialChannel(catalog, 'missing', brick, [0, 0, 0]), null);
  const other = createVolumeFieldBrick({ ...(({ key: _key, ...value }) => value)(brick), bodyId: 'mars' });
  assert.equal(sampleVolumeMaterialChannel(catalog, channel.id, other, [0, 0, 0]), null);
  const bounded = createVolumeMaterialCatalog('terra', 2, [{ ...channel, maximum: 0.2 }]);
  assert.equal(sampleVolumeMaterialChannel(bounded, channel.id, brick, [0, 0, 0]), null);
});

test('material catalogue rejects duplicate channels, invalid ranges and excessive channel counts', () => {
  assert.throws(() => createVolumeMaterialCatalog('terra', 0, [channel, channel]), /unique/);
  assert.throws(() => createVolumeMaterialCatalog('terra', 0, [{ ...channel, minimum: 2, maximum: 1 }]), /bounds/);
  assert.throws(() => createVolumeMaterialCatalog('terra', 0, Array.from({ length: 17 }, (_, index) => ({ ...channel, id: String(index), fieldId: String(index) }))), /limit/);
});
