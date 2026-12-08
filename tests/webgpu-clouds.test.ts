import test from 'node:test';
import assert from 'node:assert/strict';
import { CLOUD_MATERIAL_PROFILES, CloudSystem, cloudSpatialDensityMultiplier, normalizeCloudLayer } from '../src/rendering/atmosphere/cloud-system.ts';
import { readFile } from 'node:fs/promises';

test('cloud material presets provide distinct physically bounded optical profiles', () => {
  const water = normalizeCloudLayer({ id: 'water', altitudeM: 12000, coverage: .5, opacity: .5, wind: [0, 0], scale: 4, material: 'water-droplet' });
  const haze = normalizeCloudLayer({ id: 'haze', altitudeM: 30000, coverage: .5, opacity: .5, wind: [0, 0], scale: 4, material: 'hydrocarbon-haze' });
  assert.deepEqual(water.tint, [...CLOUD_MATERIAL_PROFILES['water-droplet'].tint]);
  assert.deepEqual(haze.tint, [...CLOUD_MATERIAL_PROFILES['hydrocarbon-haze'].tint]);
  assert.ok(water.singleScatteringAlbedo! > haze.singleScatteringAlbedo!);
  assert.ok(water.anisotropy! > haze.anisotropy!);
  assert.ok(water.verticalProfileExponent! > 0);
  assert.equal(water.verticalPeakOffset, 0);
  assert.equal(water.verticalWindShear, 0);
  assert.equal(water.edgeSoftness, 0.13);
  assert.equal(water.clearingStrength, 0.32);
});

test('cloud layer controls clamp optical values and preserve custom tint', () => {
  const layer = normalizeCloudLayer({
    id: 'test', altitudeM: 12000, coverage: 2, opacity: -1, wind: [1, -1], scale: 4,
    material: 'mineral-dust', tint: [1.4, -0.2, .3], singleScatteringAlbedo: 2,
    anisotropy: -2, verticalProfileExponent: 9, verticalPeakOffset: 2, verticalWindShear: 2, edgeSoftness: 2, clearingStrength: -1
  });
  assert.equal(layer.coverage, .98);
  assert.equal(layer.opacity, 0);
  assert.equal(layer.wind[0], .02);
  assert.equal(layer.wind[1], -.02);
  assert.deepEqual(layer.tint, [1, 0, .3]);
  assert.equal(layer.singleScatteringAlbedo, 1);
  assert.equal(layer.anisotropy, -.95);
  assert.equal(layer.verticalProfileExponent, 4);
  assert.equal(layer.verticalPeakOffset, 0.8);
  assert.equal(layer.verticalWindShear, 0.75);
  assert.equal(layer.edgeSoftness, 0.35);
  assert.equal(layer.clearingStrength, 0);
  assert.throws(() => normalizeCloudLayer({ id: 'bad', altitudeM: -1, coverage: .5, opacity: .5, wind: [0,0], scale: 1 }), RangeError);
});

test('cloud spatial distribution creates bounded latitude belts and moving longitude clusters', () => {
  const base = { id: 'clouds', altitudeM: 12000, coverage: .5, opacity: .7, wind: [.001, .002] as [number, number], scale: 5 };
  const equatorial = normalizeCloudLayer({ ...base, latitudeContrast: .6, longitudeContrast: 0 });
  const polar = normalizeCloudLayer({ ...base, latitudeContrast: -.6, longitudeContrast: 0 });
  assert.ok(cloudSpatialDensityMultiplier(equatorial, [1, 0, 0]) > cloudSpatialDensityMultiplier(equatorial, [0, 1, 0]));
  assert.ok(cloudSpatialDensityMultiplier(polar, [0, 1, 0]) > cloudSpatialDensityMultiplier(polar, [1, 0, 0]));
  const clustered = normalizeCloudLayer({ ...base, latitudeContrast: 0, longitudeContrast: .7, longitudePhase: 0 });
  const angle = .4;
  const first = cloudSpatialDensityMultiplier(clustered, [Math.cos(angle), 0, Math.sin(angle)], [0, 0]);
  const opposite = cloudSpatialDensityMultiplier(clustered, [Math.cos(-angle), 0, Math.sin(-angle)], [0, 0]);
  const advected = cloudSpatialDensityMultiplier(clustered, [Math.cos(angle), 0, Math.sin(angle)], [0, .8]);
  assert.notEqual(first, opposite); assert.notEqual(first, advected);
  assert.ok(first >= .2 && first <= 1.8);
  assert.equal(cloudSpatialDensityMultiplier(clustered, [0, 0, 0]), 1);
  assert.equal(normalizeCloudLayer({ ...base, latitudeContrast: 2 }).latitudeContrast, .75);
  assert.equal(normalizeCloudLayer({ ...base, longitudeContrast: -2 }).longitudeContrast, -.75);
  assert.equal(normalizeCloudLayer({ ...base, longitudePhase: 20 }).longitudePhase, Math.PI);
});

test('CloudSystem preserves independent ordered layers and clones mutable material data', () => {
  const system = new CloudSystem();
  system.setLayers('earth', [
    { id: 'cirrus', altitudeM: 10000, thicknessM: 2000, coverage: .2, opacity: .3, wind: [.001, 0], scale: 8, material: 'water-ice' },
    { id: 'cumulus', altitudeM: 2000, thicknessM: 1000, coverage: .6, opacity: .8, wind: [0, .001], scale: 4, material: 'water-droplet' }
  ]);
  const layers = system.getLayers('earth');
  assert.deepEqual(layers.map(layer => layer.id), ['cirrus', 'cumulus']);
  layers[0].wind[0] = 0;
  assert.equal(system.getLayers('earth')[0].wind[0], .001);
  assert.notStrictEqual(layers[0].tint, system.getLayers('earth')[0].tint);
  assert.deepEqual(system.getLayers('earth')[0].tint, CLOUD_MATERIAL_PROFILES['water-ice'].tint);
  system.removeBody('earth');
  assert.equal(system.getLayers('earth').length, 0);
});

test('active WebGPU cloud shader uses vertical density, material scattering and self-shadowing', async () => {
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  assert.ok(backend.includes('fn cloudVerticalEnvelope('));
  assert.ok(backend.includes('cloudVerticalEnvelope(verticalCoordinate, cloudOptics.w, verticalExponent)'));
  assert.match(backend, /cloudVerticalEnvelope\(upperVerticalCoordinate, upperCloudTransition\.w, upperCloudTransition\.z\)/);
  assert.match(backend, /cloudVerticalEnvelope\(secondVerticalCoordinate, secondUpperCloudTransition\.w, secondUpperCloudTransition\.z\)/);
  assert.match(backend, /cloudVerticalEnvelope\(thirdVerticalCoordinate, thirdUpperCloudTransition\.w, thirdUpperCloudTransition\.z\)/);
  assert.match(backend, /upperCloud\.verticalProfileExponent \?\? 1/);
  assert.match(backend, /upperCloud\.verticalPeakOffset \?\? 0/);
  assert.match(backend, /secondUpperCloud\.verticalProfileExponent \?\? 1/);
  assert.match(backend, /thirdUpperCloud\.verticalProfileExponent \?\? 1/);
  assert.ok(backend.indexOf('let cloudTransition = body.effectParams[8]') < backend.indexOf('var density = cloudField('), 'cloud transition uniforms must be declared before the first view-ray cloud sample');
  assert.ok(backend.indexOf('let upperCloud = body.effectParams[2]') < backend.indexOf('var density = cloudField('), 'upper cloud uniforms must be declared before the cloud sampling loop');
  assert.ok(backend.indexOf('let thirdUpperCloudTransition = body.effectParams[11]') < backend.indexOf('var density = cloudField('), 'all cloud transition uniforms must be in scope before cloud sampling');
  assert.match(backend, /fn cloudField\(/);
  assert.match(backend, /fn cloudVortexWarp\(/);
  assert.match(backend, /let vortexWarp = cloudVortexWarp\(direction\)/);
  assert.match(backend, /let broadClearings = fbm3/);
  assert.match(backend, /let mesoscaleClearings = fbm3/);
  assert.match(backend, /let clearingMask = smoothstep\(0\.24, 0\.76, mesoscaleClearings\)/);
  assert.match(backend, /let edgeSoftness = clamp\(transition\.x, 0\.025, 0\.35\)/);
  assert.match(backend, /smoothstep\(threshold - edgeSoftness, threshold \+ edgeSoftness, eroded\)/);
  assert.match(backend, /let cloudTransition = body\.effectParams\[8\]/);
  assert.match(backend, /let thirdUpperCloudTransition = body\.effectParams\[11\]/);
  assert.match(backend, /if \(cloudTransition\) shell\.set\(cloudTransition, 128\)/);
  assert.match(backend, /let cloudDistribution = body\.effectParams\[1\]/);
  assert.match(backend, /let shearOffset = \(clamp\(verticalCoordinate, 0\.0, 1\.0\) - 0\.5\) \* distribution\.w/);
  assert.match(backend, /let sunVerticalCoordinate = clamp/);
  assert.match(backend, /let upperCloudDistribution = body\.effectParams\[5\]/);
  assert.match(backend, /cloudField\(upperRadialDirection, drift, upperVerticalCoordinate, scale, upperCloud\.z, erosion, banding, upperCloudDistribution, upperCloudTransition\)/);
  assert.match(backend, /if \(upperCloudDistribution\) shell\.set\(upperCloudDistribution, 116\)/);
  assert.match(backend, /let spatialBias = clamp\(latitudeBias \* longitudeBias, 0\.2, 1\.8\)/);
  assert.match(backend, /cloudField\(sunDensityPosition, drift, sunVerticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition\)/);
  // Existing material and optical assertions continue below.
  assert.match(backend, /fn cloudField\(/);
  assert.match(backend, /fn cloudVolume\(/);
  assert.match(backend, /sampleCount = u32\(clamp\(3\.0 \+ detailLevel \* 1\.5, 4\.0, 12\.0\)\)/);
  assert.match(backend, /let selfShadow = exp\(-sunDensity \* 1\.65\)/);
  assert.match(backend, /let planetShadow = surfaceShadowVisibility\(samplePosition\)/);
  assert.match(backend, /let cloudOptics = body\.effectParams\[0\]/);
  assert.match(backend, /let upperCloud = body\.effectParams\[2\]/);
  assert.match(backend, /let secondUpperCloud = body\.effectParams\[3\]/);
  assert.match(backend, /let thirdUpperCloud = body\.effectParams\[4\]/);
  assert.match(backend, /thirdUpperCloud\.w > 0\.001/);
  assert.match(backend, /interLayerShadow \*= exp\(-thirdOpticalDepth\)/);
  assert.match(backend, /\.slice\(0, 3\)/);
  assert.match(backend, /thirdCloudOcclusion\) shell\.set\(thirdCloudOcclusion, 112\)/);
  assert.match(backend, /secondUpperCloud\.w > 0\.001/);
  assert.match(backend, /interLayerShadow \*= exp\(-secondOpticalDepth\)/);
  assert.match(backend, /let upperOpticalDepth = upperDensity \* upperCloud\.w/);
  assert.match(backend, /selfShadow \* interLayerShadow \* planetShadow/);
  assert.match(backend, /if \(cloudOcclusion\) shell\.set\(cloudOcclusion, 104\)/);
  assert.match(backend, /candidate\.altitudeRatio > cloud\.altitudeRatio/);
  assert.match(backend, /upperCloud \? \[upperCloud\.altitudeRatio, upperCloud\.thicknessRatio, upperCloud\.coverage, upperCloud\.opacity\]/);
  const atmosphere = await readFile(new URL('../src/rendering/webgpu/atmosphere-scattering.ts', import.meta.url), 'utf8');
  assert.match(backend, /effectParams: array<vec4<f32>, 12>/);
  assert.match(atmosphere, /body\.effectParams\[aerosolIndex \* 3u/);
  assert.doesNotMatch(atmosphere, /body\.aerosolLayers/);
  assert.ok(backend.includes('fn cloudVerticalEnvelope(verticalCoordinate: f32, peakOffset: f32, profileExponent: f32)'));
  assert.ok(backend.includes('let verticalPeak = clamp(0.5 + peakOffset * 0.45, 0.08, 0.92)'));
  assert.match(backend, /let shapedVerticalCoordinate = select\(/);
  assert.ok(backend.includes('return pow(max(sin(shapedVerticalCoordinate'));
  assert.ok(backend.includes('cloudVerticalEnvelope(verticalCoordinate, cloudOptics.w, verticalExponent)'));
  assert.match(backend, /cloudRadiance \+= cloudTint \* cloudAlbedo/);
  assert.match(backend, /fn planetaryHorizonVisibility\(/);
  assert.match(backend, /let horizonVisibility = planetaryHorizonVisibility\(samplePosition, sunDirection/);
  assert.match(backend, /let directLight = horizonVisibility/);
  assert.match(backend, /cloud\.thicknessRatio/);
  assert.match(backend, /cloud\.verticalPeakOffset \?\? 0/);
  assert.match(backend, /frame\.cloudDetail/);
});

test('Solar3DView assigns condensate materials to the planetary cloud decks', async () => {
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(solar, /material:'water-ice'/);
  assert.match(solar, /material:'sulfuric-acid'/);
  assert.match(solar, /material:'methane-ice'/);
  assert.match(solar, /material:'ammonium-hydrosulfide'/);
  assert.match(solar, /singleScatteringAlbedo:layer\.singleScatteringAlbedo/);
  assert.match(solar, /verticalProfileExponent:layer\.verticalProfileExponent/);
  assert.match(solar, /verticalPeakOffset:layer\.verticalPeakOffset\?\?0/);
  assert.match(solar, /verticalWindShear:layer\.verticalWindShear\?\?0/);
  assert.match(solar, /verticalWindShear:\.28/);
  assert.match(solar, /latitudeContrast:layer\.latitudeContrast\?\?0/);
  assert.match(solar, /longitudeContrast:layer\.longitudeContrast\?\?0/);
  assert.match(solar, /edgeSoftness:layer\.edgeSoftness\?\?\.13/);
  assert.match(solar, /clearingStrength:layer\.clearingStrength\?\?\.32/);
  assert.match(solar, /cloudDetail:this\.graphics\.cloudDetail/);
});
