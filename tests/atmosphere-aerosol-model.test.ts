import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aerosolDensityAtAltitude,
  aerosolOpticalDepth,
  aerosolSpatialDensityMultiplier,
  normalizeAerosolLayer,
  sampleAerosolsAtAltitude
} from '../src/rendering/atmosphere/aerosol-model.ts';
import { AtmosphereSystem } from '../src/rendering/atmosphere/atmosphere-system.ts';

const dust = {
  id: 'dust-layer', species: 'mineral-dust' as const,
  baseAltitudeM: 2_000, topAltitudeM: 18_000, scaleHeightM: 5_000,
  referenceExtinctionPerM: 2e-5, singleScatteringAlbedo: 0.82,
  anisotropy: 0.62, tint: [0.92, 0.58, 0.28] as [number, number, number]
};

test('aerosol density is smoothly bounded and exponentially decreases with altitude', () => {
  assert.equal(aerosolDensityAtAltitude(dust, 1_999), 0);
  assert.equal(aerosolDensityAtAltitude(dust, 18_001), 0);
  assert.equal(aerosolDensityAtAltitude(dust, 2_000), 0);
  assert.ok(aerosolDensityAtAltitude(dust, 4_000) > aerosolDensityAtAltitude(dust, 12_000));
  assert.ok(aerosolDensityAtAltitude(dust, 10_000) > 0);
  assert.equal(aerosolDensityAtAltitude(dust, Number.NaN), 0);
});

test('aerosol layers form controllable latitude belts and longitude plumes', () => {
  const patterned = normalizeAerosolLayer({ ...dust, latitudeContrast: 0.7, longitudeContrast: 0.65, longitudePhase: 0.4 });
  const northPole = aerosolSpatialDensityMultiplier(patterned, [0, 1, 0]);
  const equator = aerosolSpatialDensityMultiplier(patterned, [1, 0, 0]);
  const plume = aerosolSpatialDensityMultiplier(patterned, [Math.cos(1.2), 0, Math.sin(1.2)]);
  const opposite = aerosolSpatialDensityMultiplier(patterned, [Math.cos(1.2 + Math.PI), 0, Math.sin(1.2 + Math.PI)]);
  assert.ok(northPole > equator);
  assert.notEqual(plume, opposite);
  assert.ok(northPole >= 0.15 && northPole <= 1.85);
  assert.equal(aerosolSpatialDensityMultiplier(patterned, [0, 0, 0]), 0);
  assert.throws(() => normalizeAerosolLayer({ ...dust, latitudeContrast: 0.9 }), /latitude contrast/);
  assert.throws(() => normalizeAerosolLayer({ ...dust, longitudeContrast: -1 }), /longitude contrast/);
  assert.throws(() => normalizeAerosolLayer({ ...dust, longitudePhase: 4 }), /longitude phase/);
});

test('aerosol samples separate scattering and absorption contributions', () => {
  const [sample] = sampleAerosolsAtAltitude([dust], 8_000);
  assert.ok(sample.extinctionPerM > 0);
  assert.ok(sample.scatteringPerM > sample.absorptionPerM);
  assert.ok(Math.abs(sample.extinctionPerM - sample.scatteringPerM - sample.absorptionPerM) < 1e-15);
  assert.equal(sample.species, 'mineral-dust');
});

test('optical depth integrates the full aerosol column and is order independent', () => {
  const haze = { ...dust, id: 'haze', species: 'photochemical-haze' as const, baseAltitudeM: 0, topAltitudeM: 30_000 };
  const tau = aerosolOpticalDepth([dust, haze], 0, 30_000);
  const reversed = aerosolOpticalDepth([haze, dust], 30_000, 0);
  assert.ok(tau > 0);
  assert.ok(Math.abs(tau - reversed) < 1e-10);
  assert.equal(aerosolOpticalDepth([dust], 4_000, 4_000), 0);
});

test('aerosol profiles reject non-physical coefficients and invalid layer geometry', () => {
  assert.throws(() => normalizeAerosolLayer({ ...dust, topAltitudeM: 1_000 }), /altitude/);
  assert.throws(() => normalizeAerosolLayer({ ...dust, scaleHeightM: 0 }), /scale height/);
  assert.throws(() => normalizeAerosolLayer({ ...dust, singleScatteringAlbedo: 1.2 }), /albedo/);
  assert.throws(() => normalizeAerosolLayer({ ...dust, anisotropy: 1 }), /anisotropy/);
});

test('atmosphere profiles retain independent validated aerosol layers', () => {
  const system = new AtmosphereSystem();
  system.setProfile({
    bodyId: 'mars', groundRadiusM: 3_389_500, atmosphereHeightM: 100_000,
    rayleigh: [0.8, 0.35, 0.18], mie: 0.4,
    rayleighScaleHeightM: 10_800, mieScaleHeightM: 11_000, mieAnisotropy: 0.65,
    aerosols: [dust]
  });
  const profile = system.getProfile('mars')!;
  assert.equal(profile.aerosols?.[0].species, 'mineral-dust');
  assert.notEqual(profile.aerosols?.[0].tint, dust.tint);
  assert.throws(() => system.setProfile({
    bodyId: 'bad', groundRadiusM: 1, atmosphereHeightM: 10,
    rayleigh: [1, 1, 1], mie: 0.1, rayleighScaleHeightM: 1,
    mieScaleHeightM: 1, mieAnisotropy: 0,
    aerosols: [{ ...dust, referenceExtinctionPerM: -1 }]
  }), /extinction/);
});
