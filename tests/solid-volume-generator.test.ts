import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolidVolumePatch } from '../src/planetary-simulation/solid-volume-generator.ts';
import type { SurfaceProfile } from '../src/rendering/geodesic/surface-profile-types.ts';

const earth: SurfaceProfile = {
  bodyId: 'earth', seed: 12345, kind: 'oceanic', massKg: 5.9722e24,
  meanRadiusM: 6_371_000, gravityMS2: 9.81, temperatureK: 288, pressurePa: 101325,
  waterFraction: .71, iceFraction: .025, ironFraction: .32, silicateFraction: .62,
  volatileFraction: .03, sulfurFraction: .01, tectonicActivity: .8, volcanicActivity: .32,
  erosion: .78, age: .18, lifeEnabled: true, rotationPeriodSeconds: 86400, algorithmVersion: 1
};

test('solid volume generator creates deterministic body-local XYZ material fields', () => {
  const request = { profile: earth, centerM: [6_370_000, 0, 0] as const, spacingM: 1000, revision: 4, dimensions: 10 as const };
  const a = createSolidVolumePatch(request), b = createSolidVolumePatch(request);
  assert.equal(a.bricks.length, 5);
  assert.equal(a.catalog.channels.length, 5);
  for (let i = 0; i < a.bricks.length; i++) {
    assert.deepEqual(a.bricks[i].values, b.bricks[i].values);
    assert.equal(a.bricks[i].domain, 'solid');
    assert.deepEqual(a.bricks[i].dimensions, [10, 10, 10]);
    assert.ok(a.bricks[i].values.some(value => value > 0));
  }
});

test('solid volume fields vary through XYZ and depth with physically typed channels', () => {
  const patch = createSolidVolumePatch({
    profile: earth, centerM: [6_370_000, 0, 0], spacingM: 1000, revision: 1, dimensions: 10
  });
  const byRole = new Map(patch.catalog.channels.map(channel => [channel.role, patch.bricks.find(brick => brick.fieldId === channel.fieldId)!]));
  const density = byRole.get('density')!, temperature = byRole.get('temperature')!;
  const porosity = byRole.get('porosity')!, composition = byRole.get('composition')!;
  assert.ok(density.values.some(value => value > 0 && value < 5000));
  assert.ok(temperature.values.some(value => value >= earth.temperatureK));
  assert.ok(porosity.values.some(value => value > 0 && value < .5));
  assert.ok(composition.values.every(value => value >= 0 && value <= 1));
  assert.ok(new Set(temperature.values).size > 1);
  assert.ok(new Set(density.values).size > 1);
  const solidFraction = byRole.get('solid-fraction')!;
  assert.ok(solidFraction.values.every(value => value >= 0 && value <= 1));
  const hotMagmaProfile = { ...earth, temperatureK: 1850, volcanicActivity: 1, tectonicActivity: 1 };
  const hotMagma = createSolidVolumePatch({
    profile: hotMagmaProfile, centerM: [6_000_000, 0, 0], spacingM: 1000, revision: 1, dimensions: 10
  });
  const coolRock = createSolidVolumePatch({
    profile: earth, centerM: [6_000_000, 0, 0], spacingM: 1000, revision: 1, dimensions: 10
  });
  const meanOverSolid = (values: Float32Array, density: Float32Array) => {
    let sum = 0;
    let count = 0;
    for (let index = 0; index < values.length; index++) {
      if (density[index] <= 0) continue;
      sum += values[index];
      count++;
    }
    return sum / Math.max(1, count);
  };
  const hotSolid = hotMagma.bricks.find(brick => hotMagma.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'solid-fraction')!;
  const coolSolid = coolRock.bricks.find(brick => coolRock.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'solid-fraction')!;
  const hotDensity = hotMagma.bricks.find(brick => hotMagma.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'density')!;
  const coolDensity = coolRock.bricks.find(brick => coolRock.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'density')!;
  assert.ok(meanOverSolid(hotSolid.values, hotDensity.values) <
    meanOverSolid(coolSolid.values, coolDensity.values),
    'hot, tectonically active rock should contain a larger partial-melt fraction');
  const shallow = createSolidVolumePatch({
    profile: earth, centerM: [6_370_000, 0, 0], spacingM: 1000, revision: 1, dimensions: 10
  });
  const deep = createSolidVolumePatch({
    profile: earth, centerM: [6_000_000, 0, 0], spacingM: 1000, revision: 1, dimensions: 10
  });
  const meanTemperature = (values: Float32Array) => {
    const valid = [...values].filter(value => value > 0);
    return valid.reduce((sum, value) => sum + value, 0) / valid.length;
  };
  const shallowTemperature = shallow.bricks.find(brick => brick.quantity === 'temperature')!;
  const deepTemperature = deep.bricks.find(brick => brick.quantity === 'temperature')!;
  assert.ok(meanTemperature(deepTemperature.values) > meanTemperature(shallowTemperature.values));
  assert.ok(meanTemperature(deepTemperature.values) < 4000,
    'ordinary rocky-body crust and upper-mantle samples should not jump to extreme stellar temperatures');
});

test('solid volume generator rejects gas giants and invalid body-local coordinates', () => {
  const jupiter = { ...earth, bodyId: 'jupiter', kind: 'gas-giant' as const };
  assert.throws(() => createSolidVolumePatch({
    profile: jupiter, centerM: [1, 0, 0], spacingM: 1000, revision: 0
  }), /do not receive/);
  assert.throws(() => createSolidVolumePatch({
    profile: earth, centerM: [6_372_000, 0, 0], spacingM: 1000, revision: 0
  }), /inside the body/);
  assert.throws(() => createSolidVolumePatch({
    profile: earth, centerM: [6_370_000, 0, 0], spacingM: 0, revision: 0
  }), /spacing/);
});

test('solid volume generator supports a centred whole-body XYZ grid for spherical sampling', () => {
  const patch = createSolidVolumePatch({
    profile: earth, centerM: [0, 0, 0], spacingM: 2 * earth.meanRadiusM / 9,
    revision: 2, dimensions: 10
  });
  assert.equal(patch.bricks.length, 5);
  for (const brick of patch.bricks) {
    assert.deepEqual(brick.originM, [-earth.meanRadiusM, -earth.meanRadiusM, -earth.meanRadiusM]);
    assert.deepEqual(brick.dimensions, [10, 10, 10]);
    assert.ok(brick.values.some(value => value > 0));
  }
});
