import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeologicalProfile } from '../src/rendering/geodesic/surface-profile.ts';
import { createSurfaceGeometryModel, surfaceHeightToMeters, surfaceRadiusAtHeight } from '../src/rendering/geodesic/surface-geometry.ts';

const earth = createGeologicalProfile({
  id: 'earth', massKg: 5.9722e24, meanRadiusM: 6_371_000, surfaceSeed: 1,
  surface: { temperatureK: 288, pressurePa: 101325, waterFraction: .71, iceFraction: .025 },
  rotationPeriodSeconds: 86164
} as never);

test('Earth geometry uses its measured mean radius and asymmetric relief bounds', () => {
  const model = createSurfaceGeometryModel(earth);
  assert.equal(model.baseRadiusM, 6_371_000);
  assert.equal(model.hasSolidSurface, true);
  const gravityScale = Math.sqrt(9.81 / earth.gravityMS2);
  const positiveLimit = 9_000 * gravityScale;
  const negativeLimit = 11_000 * gravityScale;
  assert.equal(model.positiveReliefLimitM, positiveLimit);
  assert.equal(model.negativeReliefLimitM, negativeLimit);
  assert.equal(model.minimumRadiusM, earth.meanRadiusM - negativeLimit);
  assert.equal(model.maximumRadiusM, earth.meanRadiusM + positiveLimit);
});

test('signed normalized heights convert to physical metres and radial distances', () => {
  const model = createSurfaceGeometryModel(earth);
  const positiveLimit = model.positiveReliefLimitM;
  const negativeLimit = model.negativeReliefLimitM;
  assert.equal(surfaceHeightToMeters(1, model), positiveLimit);
  assert.equal(surfaceHeightToMeters(-1, model), -negativeLimit);
  assert.equal(surfaceHeightToMeters(.5, model), positiveLimit * .5);
  assert.equal(surfaceHeightToMeters(-.5, model), -negativeLimit * .5);
  assert.equal(surfaceRadiusAtHeight(1, model), model.maximumRadiusM);
  assert.equal(surfaceRadiusAtHeight(-1, model), model.minimumRadiusM);
  assert.equal(surfaceHeightToMeters(4, model), positiveLimit);
});

test('relief bounds scale with body gravity and radius without exceeding the body-radius guard', () => {
  const moon = createGeologicalProfile({
    id: 'moon', massKg: 7.342e22, meanRadiusM: 1_737_400, surfaceSeed: 2,
    surface: { temperatureK: 220, pressurePa: 0, iceFraction: .025 },
    rotationPeriodSeconds: 2_360_000
  } as never);
  const model = createSurfaceGeometryModel(moon);
  assert.ok(model.positiveReliefLimitM > 0);
  assert.ok(model.negativeReliefLimitM > 0);
  assert.ok(model.positiveReliefLimitM <= moon.meanRadiusM * .08);
  assert.ok(model.negativeReliefLimitM <= moon.meanRadiusM * .08);
  assert.ok(model.minimumRadiusM > 0);
});

test('gas and ice giants do not receive a fictitious solid-surface relief shell', () => {
  for (const id of ['jupiter', 'uranus']) {
    const profile = createGeologicalProfile({
      id, massKg: id === 'jupiter' ? 1.8982e27 : 8.681e25,
      meanRadiusM: id === 'jupiter' ? 69_911_000 : 25_362_000,
      surfaceSeed: 3, surface: { temperatureK: 150, pressurePa: 100_000 },
      rotationPeriodSeconds: 40_000
    } as never);
    const model = createSurfaceGeometryModel(profile);
    assert.equal(model.hasSolidSurface, false);
    assert.equal(model.positiveReliefLimitM, 0);
    assert.equal(model.negativeReliefLimitM, 0);
    assert.equal(surfaceRadiusAtHeight(.8, model), model.baseRadiusM);
  }
});

test('invalid physical geometry inputs and non-finite samples are rejected', () => {
  assert.throws(() => createSurfaceGeometryModel({ bodyId: 'bad', kind: 'rocky', meanRadiusM: 0, gravityMS2: 1 }), /radius/);
  assert.throws(() => createSurfaceGeometryModel({ bodyId: 'bad', kind: 'rocky', meanRadiusM: 1, gravityMS2: 0 }), /gravity/);
  const model = createSurfaceGeometryModel(earth);
  assert.throws(() => surfaceHeightToMeters(Number.NaN, model), /finite/);
});
