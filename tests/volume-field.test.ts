import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick, sampleVolumeFieldGradient, sampleVolumeFieldTrilinear, volumeFieldBrickKey } from '../src/planetary-simulation/volume-field.ts';
import { MAX_VOLUME_BRICK_AXIS } from '../src/planetary-simulation/contracts/volume-field.ts';

function linearBrick() {
  const dimensions = [5, 5, 5] as const;
  const values = new Float32Array(125);
  for (let z = 0; z < 5; z++) for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) {
    const px = x - 2, py = y - 2, pz = z - 2;
    values[(z * 5 + y) * 5 + x] = 2 * px - 3 * py + .5 * pz + 7;
  }
  return createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'temperature', domain: 'solid', quantity: 'temperature', unit: 'K',
    revision: 1, brickCoord: [0, 0, 0], originM: [-2, -2, -2], spacingM: [1, 1, 1],
    dimensions, values
  });
}

test('volume bricks use body-local XYZ coordinates and deterministic sparse keys', () => {
  const brick = linearBrick();
  assert.equal(brick.key, volumeFieldBrickKey('earth', 'temperature', [0, 0, 0]));
  assert.equal(brick.dimensions.length, 3);
  assert.equal(brick.values.length, 5 * 5 * 5);
  assert.equal(MAX_VOLUME_BRICK_AXIS, 24);
});

test('trilinear sampling resolves all three spatial axes and reproduces linear fields exactly', () => {
  const brick = linearBrick();
  const sample = sampleVolumeFieldTrilinear(brick, [.25, -.5, 1.2]);
  assert.ok(sample !== null);
  assert.ok(Math.abs(sample - (2 * .25 - 3 * -.5 + .5 * 1.2 + 7)) < 1e-6);
  assert.equal(sampleVolumeFieldTrilinear(brick, [0, 0, 0]), 7);
  assert.equal(sampleVolumeFieldTrilinear(brick, [3, 0, 0]), null);
});

test('volume field gradients are central differences in SI metres', () => {
  const brick = linearBrick();
  const gradient = sampleVolumeFieldGradient(brick, [0, 0, 0]);
  assert.ok(gradient);
  assert.ok(Math.abs(gradient[0] - 2) < 1e-6);
  assert.ok(Math.abs(gradient[1] + 3) < 1e-6);
  assert.ok(Math.abs(gradient[2] - .5) < 1e-6);
  assert.equal(sampleVolumeFieldGradient(brick, [-2, 0, 0]), null);
});

test('volume bricks reject invalid dimensions, spacing, coordinates, units and sample data', () => {
  const brick = linearBrick();
  const { key: _key, ...input } = brick;
  assert.throws(() => createVolumeFieldBrick({ ...input, dimensions: [25, 2, 2], values: new Float32Array(100) }), /dimensions/);
  assert.throws(() => createVolumeFieldBrick({ ...input, spacingM: [1, 0, 1] }), /spacing/);
  assert.throws(() => createVolumeFieldBrick({ ...input, values: new Float32Array(2) }), /buffer/);
  const invalid = new Float32Array(125); invalid[17] = Number.NaN;
  assert.throws(() => createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'bad', domain: 'solid', quantity: 'scalar', unit: '1',
    revision: 0, brickCoord: [0, 0, 0], originM: [0, 0, 0], spacingM: [1, 1, 1],
    dimensions: [5, 5, 5], values: invalid
  }), /finite/);
  assert.throws(() => volumeFieldBrickKey('earth', 'density', [0, .5, 0]), /integer/);
});


test('volume bricks accept the 24-sample XYZ solid patch resolution', () => {
  const dimensions = [24, 24, 24] as const;
  const values = new Float32Array(24 ** 3);
  const brick = createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'solid-relief', domain: 'solid', quantity: 'scalar', unit: 'm',
    revision: 2, brickCoord: [0, 0, 0], originM: [-11.5, -11.5, -11.5],
    spacingM: [1, 1, 1], dimensions, values
  });
  assert.deepEqual(brick.dimensions, dimensions);
  assert.equal(brick.values.length, 24 ** 3);
});
