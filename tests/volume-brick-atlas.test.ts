import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { packVolumeBrickAtlas } from '../src/planetary-simulation/volume-brick-atlas.ts';

function brick(coord: number, dimensions: readonly [number, number, number], values: number[]) {
  return createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'air-density', domain: 'atmosphere',
    quantity: 'density', unit: 'kg/m3', revision: 4,
    brickCoord: [coord, 0, 0], originM: [coord * 10, 0, 0],
    spacingM: [1, 1, 1], dimensions, values: new Float32Array(values)
  });
}

test('volume atlas packs bricks deterministically along X and preserves per-brick transforms', () => {
  const right = brick(1, [2, 2, 2], [3, 4, 7, 8, 11, 12, 15, 16]);
  const left = brick(0, [2, 2, 2], [1, 2, 5, 6, 9, 10, 13, 14]);
  const atlas = packVolumeBrickAtlas([right, left], 8);
  assert.deepEqual(atlas.dimensions, [4, 2, 2]);
  assert.deepEqual([...atlas.values], [
    1, 2, 3, 4, 5, 6, 7, 8,
    9, 10, 11, 12, 13, 14, 15, 16
  ]);
  assert.deepEqual(atlas.entries.map(entry => [entry.key, entry.atlasOffsetX]), [
    ['earth|air-density|0,0,0', 0],
    ['earth|air-density|1,0,0', 2]
  ]);
  assert.deepEqual(atlas.entries[1].originM, right.originM);
  assert.deepEqual(atlas.entries[1].dimensions, right.dimensions);
  assert.equal(atlas.revision, 4);
});

test('volume atlas rejects mixed field identity, duplicate keys and malformed samples', () => {
  const a = brick(0, [2, 2, 2], [1, 2, 3, 4, 5, 6, 7, 8]);
  const otherField = createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'temperature', domain: 'atmosphere',
    quantity: 'temperature', unit: 'K', revision: 4,
    brickCoord: [1, 0, 0], originM: [10, 0, 0], spacingM: [1, 1, 1],
    dimensions: [2, 2, 2], values: new Float32Array([200, 210, 220, 230, 240, 250, 260, 270])
  });
  assert.throws(() => packVolumeBrickAtlas([a, otherField]), /one body, field and revision/);
  assert.throws(() => packVolumeBrickAtlas([a, { ...a }]), /keys must be unique/);
  assert.throws(() => packVolumeBrickAtlas([{ ...a, values: new Float32Array([1]) }]), /value count/);
});

test('volume atlas enforces the WebGPU 3D texture dimension limit', () => {
  const a = brick(0, [3, 2, 2], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.throws(() => packVolumeBrickAtlas([a], 2), /dimension limit/);
  assert.throws(() => packVolumeBrickAtlas([], 8), /At least one/);
});
