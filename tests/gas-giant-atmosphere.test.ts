import test from 'node:test';
import assert from 'node:assert/strict';
import { gasGiantAtmosphereModelForId, sampleGasGiantAtmosphere } from '../src/planetary-simulation/gas-giant-atmosphere.ts';

test('gas giants have distinct immutable physical atmosphere profiles', () => {
  const ids = ['jupiter', 'saturn', 'uranus', 'neptune'];
  const models = ids.map(id => gasGiantAtmosphereModelForId(id));
  assert.ok(models.every(Boolean));
  assert.equal(new Set(models.map(model => model!.rotationPeriodS)).size, 4);
  assert.equal(new Set(models.map(model => model!.jetCount)).size, 4);
  assert.equal(gasGiantAtmosphereModelForId('earth'), null);
  assert.ok(Object.isFrozen(models[0]));
  assert.ok(Object.isFrozen(models[0]!.vortices));
});

test('zonal circulation alternates by latitude and differential rotation is finite', () => {
  const model = gasGiantAtmosphereModelForId('jupiter')!;
  const samples = Array.from({ length: 61 }, (_, i) =>
    sampleGasGiantAtmosphere(model, -Math.PI / 2 + i * Math.PI / 60, 0.7, 0));
  assert.ok(samples.every(sample => Number.isFinite(sample.angularVelocityRadS) && sample.angularVelocityRadS > 0));
  assert.ok(new Set(samples.map(sample => Math.sign(sample.zonalWindMS))).size > 1);
  assert.ok(samples.every(sample => Math.abs(sample.zonalWindMS) <= model.peakJetWindMS + 1e-9));
  const equator = sampleGasGiantAtmosphere(model, 0, 0.7, 0);
  const midLatitude = sampleGasGiantAtmosphere(model, 0.2, 0.7, 0);
  assert.notEqual(equator.angularVelocityRadS, midLatitude.angularVelocityRadS);
});

test('hydrostatic pressure and density decrease with altitude while temperature stays bounded', () => {
  const model = gasGiantAtmosphereModelForId('neptune')!;
  const low = sampleGasGiantAtmosphere(model, 0.1, 0.2, 0);
  const high = sampleGasGiantAtmosphere(model, 0.1, 0.2, 100_000);
  assert.equal(low.pressurePa, model.referencePressurePa);
  assert.ok(high.pressurePa < low.pressurePa);
  assert.ok(high.densityKgM3 < low.densityKgM3);
  assert.ok(high.temperatureK >= 40);
  assert.ok(high.pressurePa > 0 && Number.isFinite(high.densityKgM3));
});

test('storm vortices are localized, deterministic and bounded', () => {
  const model = gasGiantAtmosphereModelForId('jupiter')!;
  const storm = model.vortices[0];
  const center = sampleGasGiantAtmosphere(model, storm.latitudeRad, storm.longitudeRad, 0);
  const distant = sampleGasGiantAtmosphere(model, 1.1, -2.4, 0);
  const repeated = sampleGasGiantAtmosphere(model, storm.latitudeRad, storm.longitudeRad, 0);
  assert.ok(Math.abs(center.vortexWindMS) > Math.abs(distant.vortexWindMS));
  assert.deepEqual(center, repeated);
  assert.ok(Math.abs(center.vortexWindMS) <= model.vortices.reduce((sum, vortex) => sum + vortex.peakWindMS, 0));
});

test('gas giant sampler rejects invalid coordinates and negative altitude', () => {
  const model = gasGiantAtmosphereModelForId('saturn')!;
  assert.throws(() => sampleGasGiantAtmosphere(model, Math.PI, 0, 0), /latitude/);
  assert.throws(() => sampleGasGiantAtmosphere(model, 0, 0, -1), /altitude/);
  assert.throws(() => sampleGasGiantAtmosphere(model, Number.NaN, 0, 0), /finite/);
});
