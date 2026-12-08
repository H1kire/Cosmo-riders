import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { packVolumeBrickAtlas } from '../src/planetary-simulation/volume-brick-atlas.ts';

function brick(key: string, coord: number, dimensions: readonly [number, number, number], values: number[]) {
  return createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'air-density', domain: 'atmosphere',
    quantity: 'density', unit: 'kg/m3', revision: 4,
    brickCoord: [coord, 0, 0], originM: [coord * 10, 0, 0],
    spacingM: [1, 1, 1], dimensions, values: new Float32Array(values)
  });
}

test('volume atlas packs bricks deterministically along X and preserves per-brick transforms', () => {
  const right = brick('b', 1, [2, 1, 1], [3, 4]);
  const left = brick('a', 0, [2, 2, 1], [1, 2, 5, 6]);
  const atlas = packVolumeBrickAtlas([right, left], 8);
  assert.deepEqual(atlas.dimensions, [4, 2, 1]);
  assert.deepEqual([...atlas.values], [1, 2, 3, 4, 5, 6, 0, 0]);
  assert.deepEqual(atlas.entries.map(entry => [entry.key, entry.atlasOffsetX]), [['a', 0], ['b', 2]]);
  assert.deepEqual(atlas.entries[1].originM, right.originM);
  assert.deepEqual(atlas.entries[1].dimensions, right.dimensions);
  assert.equal(atlas.revision, 4);
});

test('volume atlas rejects mixed field identity, duplicate keys and malformed samples', () => {
  const a = brick('a', 0, [2, 1, 1], [1, 2]);
  const otherField = createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'temperature', domain: 'atmosphere',
    quantity: 'temperature', unit: 'K', revision: 4,
    brickCoord: [1, 0, 0], originM: [10, 0, 0], spacingM: [1, 1, 1],
    dimensions: [2, 1, 1], values: new Float32Array([200, 210])
  });
  assert.throws(() => packVolumeBrickAtlas([a, otherField]), /one body, field and revision/);
  assert.throws(() => packVolumeBrickAtlas([a, { ...a }]), /keys must be unique/);
  assert.throws(() => packVolumeBrickAtlas([{ ...a, values: new Float32Array([1]) }]), /value count/);
});

test('volume atlas enforces the WebGPU 3D texture dimension limit', () => {
  const a = brick('a', 0, [3, 1, 1], [1, 2, 3]);
  assert.throws(() => packVolumeBrickAtlas([a], 2), /dimension limit/);
  assert.throws(() => packVolumeBrickAtlas([], 8), /At least one/);
});
