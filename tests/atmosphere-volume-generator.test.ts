import test from 'node:test';
import assert from 'node:assert/strict';
import { createAtmosphereVolumePatch } from '../src/planetary-simulation/atmosphere-volume-generator.ts';

const earthProfile = {
  bodyId: 'earth', groundRadiusM: 6_371_000, atmosphereHeightM: 110_000,
  rayleigh: [0.22, 0.48, 1] as [number, number, number], mie: 0.62,
  rayleighScaleHeightM: 8_400, mieScaleHeightM: 1_200, mieAnisotropy: 0.76
};

test('atmosphere patch produces deterministic body-local density bricks and a matching catalogue', () => {
  const request = {
    profile: earthProfile,
    surfacePositionM: [6_371_000, 0, 0] as const,
    revision: 4,
    clouds: [{ id: 'cirrus', altitudeM: 10_000, thicknessM: 4_000, coverage: 0.5, opacity: 0.8, wind: [0, 0] as [number, number], scale: 4 }]
  };
  const first = createAtmosphereVolumePatch(request);
  const second = createAtmosphereVolumePatch(request);
  assert.equal(first.catalog.bodyId, 'earth');
  assert.equal(first.catalog.revision, 4);
  assert.deepEqual(first.bricks.map(brick => brick.fieldId), [
    'earth:atmosphere-density', 'earth:cloud-density'
  ]);
  assert.deepEqual(first.bricks[0].values, second.bricks[0].values);
  assert.deepEqual(first.bricks[1].values, second.bricks[1].values);
  assert.equal(first.bricks[0].dimensions[0], 18);
  assert.ok(first.bricks[0].values.some(value => value > 0));
  assert.ok(first.bricks[0].values.some(value => value === 0));
  assert.ok(first.bricks[1].values.some(value => value > 0));
  assert.equal(first.bricks[0].domain, 'atmosphere');
  assert.equal(first.bricks[1].domain, 'cloud');
});

test('atmosphere patch preserves radial orientation and distinct keys for different surface regions', () => {
  const east = createAtmosphereVolumePatch({
    profile: earthProfile, surfacePositionM: [6_371_000, 0, 0], revision: 1
  });
  const north = createAtmosphereVolumePatch({
    profile: earthProfile, surfacePositionM: [0, 6_371_000, 0], revision: 1
  });
  assert.deepEqual(east.radialDirection, [1, 0, 0]);
  assert.deepEqual(north.radialDirection, [0, 1, 0]);
  assert.notEqual(east.bricks[0].key, north.bricks[0].key);
  assert.equal(east.bricks[0].values.length, 18 ** 3);
});

test('atmosphere patch validates physical inputs and supports cloud-free bodies', () => {
  const patch = createAtmosphereVolumePatch({
    profile: earthProfile, surfacePositionM: [6_371_000, 0, 0], revision: 0
  });
  assert.equal(patch.bricks.length, 1);
  assert.equal(patch.catalog.channels.length, 1);
  assert.throws(() => createAtmosphereVolumePatch({
    profile: earthProfile, surfacePositionM: [6_000_000, 0, 0], revision: 0
  }), RangeError);
  assert.throws(() => createAtmosphereVolumePatch({
    profile: earthProfile, surfacePositionM: [6_371_000, 0, 0], revision: -1
  }), RangeError);
});
