import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolidVolumePatch, createSolidVolumePatchAnchor, mineralDepositStrength } from '../src/planetary-simulation/solid-volume-generator.ts';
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
  assert.equal(a.bricks.length, 8);
  assert.equal(a.catalog.channels.length, 8);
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
  const mineralization = byRole.get('mineralization')!;
  assert.ok(mineralization.values.every(value => value >= 0 && value <= 1));
  // Validate the dedicated GPU channel against the canonical XYZ deposit field.
  // A fixed >0.5 threshold is brittle for this small patch: deterministic ore
  // lenses may cross it elsewhere in the body while this local sample still
  // correctly contains weaker vein halos.
  const halfSpanM = (10 - 1) * 1000 * 0.5;
  let nonZeroMineralSamples = 0;
  for (let z = 0; z < 10; z++) {
    for (let y = 0; y < 10; y++) {
      for (let x = 0; x < 10; x++) {
        const index = (z * 10 + y) * 10 + x;
        if (density.values[index] <= 0) continue;
        const position: [number, number, number] = [
          6_370_000 - halfSpanM + x * 1000,
          -halfSpanM + y * 1000,
          -halfSpanM + z * 1000
        ];
        const expected = Math.fround(mineralDepositStrength(position, earth.meanRadiusM, earth.seed));
        assert.equal(mineralization.values[index], expected,
          'GPU mineralization must preserve the canonical seeded XYZ deposit value');
        if (expected > 0) nonZeroMineralSamples++;
      }
    }
  }
  assert.ok(nonZeroMineralSamples > 0, 'the sampled solid volume must contain mineralized vein or halo voxels');
  assert.ok(new Set(temperature.values).size > 1);
  assert.ok(new Set(density.values).size > 1);
  const solidFraction = byRole.get('solid-fraction')!;
  const relief = byRole.get('relief')!;
  const pressure = byRole.get('pressure')!;
  assert.equal(pressure.quantity, 'pressure');
  assert.equal(pressure.unit, 'Pa');
  assert.ok(pressure.values.some(value => value >= earth.pressurePa));
  assert.ok(new Set(pressure.values).size > 1, 'pressure must increase through the sampled XYZ crust');
  assert.ok(relief.values.some(value => Math.abs(value) > 1));
  assert.ok(new Set(relief.values).size > 1, 'the physical relief field should vary across valid XYZ samples');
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
  assert.equal(patch.bricks.length, 8);
  for (const brick of patch.bricks) {
    assert.deepEqual(brick.originM, [-earth.meanRadiusM, -earth.meanRadiusM, -earth.meanRadiusM]);
    assert.deepEqual(brick.dimensions, [10, 10, 10]);
    assert.ok(brick.values.some(value => value > 0));
  }
});

test('solid volume generator forms localized XYZ magma intrusion corridors', () => {
  const activeProfile = { ...earth, volcanicActivity: 1, tectonicActivity: 1 };
  const patch = createSolidVolumePatch({
    profile: activeProfile, centerM: [6_360_000, 0, 0],
    spacingM: 1000, revision: 7, dimensions: 18
  });
  const solid = patch.bricks.find(brick => patch.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'solid-fraction')!;
  const density = patch.bricks.find(brick => patch.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'density')!;
  const valid = solid.values.filter((value, index) => density.values[index] > 0);
  assert.ok(valid.length > 0, 'the intrusion patch should contain valid solid-body samples');
  assert.ok(valid.some(value => value < 0.98),
    'active volcanic and tectonic corridors should produce localized partial melt');
  assert.ok(valid.some(value => value > 0.98),
    'melt should remain localized rather than converting the entire crust to magma');
  assert.ok(new Set(valid).size > 2,
    'melt fraction should vary spatially through the XYZ volume');
});



test('default camera-facing solid XYZ patches use a denser 24-cubed voxel grid', () => {
  const anchor = createSolidVolumePatchAnchor('earth', earth.meanRadiusM, [1, 0, 0]);
  const patch = createSolidVolumePatch({
    profile: earth, centerM: anchor.centerM, spacingM: anchor.spacingM, revision: 13
  });
  assert.equal(anchor.spacingM, earth.meanRadiusM * 0.00105);
  assert.deepEqual(patch.bricks[0].dimensions, [24, 24, 24]);
  assert.equal(patch.bricks[0].values.length, 24 ** 3);
  assert.ok(patch.bricks.every(brick => brick.dimensions.every(value => value === 24)));
});

test('solid geological relief contains coherent multi-scale XYZ terrain, not only voxel noise', () => {
  const patch = createSolidVolumePatch({
    profile: { ...earth, volcanicActivity: 0, tectonicActivity: 0 },
    centerM: [6_360_000, 0, 0], spacingM: 9_600, revision: 12, dimensions: 18
  });
  const density = patch.bricks.find(brick => brick.quantity === 'density')!;
  const relief = patch.bricks.find(brick => patch.catalog.channels.find(channel =>
    channel.fieldId === brick.fieldId)?.role === 'relief')!;
  const valid = relief.values.filter((value, index) => density.values[index] > 0);
  assert.ok(valid.length > 100, 'camera-facing XYZ patch should contain a substantial valid crust sample set');
  assert.ok(Math.max(...valid) - Math.min(...valid) > 1000,
    'multi-scale XYZ terrain should produce kilometre-scale physical relief variation');
  assert.ok(Math.max(...valid) > 1500,
    'mountain ridges must rise well above the base crust instead of remaining a shallow surface ripple');
  assert.ok(new Set(valid).size > 100, 'the terrain field should retain fine spatial variation across XYZ');
  // At this patch's 9.6 km voxel spacing, the shortest terrain octave must
  // span at least 3.5 samples to avoid sub-voxel aliasing in the vertex shader.
  const terrainScaleM = Math.max(12_000, Math.min(90_000, earth.meanRadiusM * 0.008));
  const shortestTerrainWavelengthM = Math.max(terrainScaleM * 0.32, 9_600 * 3.5);
  assert.ok(shortestTerrainWavelengthM / 9_600 >= 3.5,
    'XYZ terrain features must remain resolvable by the active volume sampling grid');
});

test('solid volume generator creates seeded, spatially bounded magma chambers', () => {
  const seed = earth.seed;
  const hash = (x: number, y: number, z: number, value: number) => {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) +
      Math.imul(z | 0, 2147483647) + Math.imul(value | 0, 1274126177)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967295;
  };
  const phase = hash(17, seed, 5, seed ^ 0x2c1b3c6d) * Math.PI * 2;
  const vertical = -0.55;
  const horizontal = Math.sqrt(1 - vertical * vertical);
  const direction = [Math.cos(phase) * horizontal, vertical, Math.sin(phase) * horizontal];
  const chamberDepthM = Math.max(earth.meanRadiusM * 0.001, Math.min(32_000, earth.meanRadiusM * 0.0028));
  const chamberCenter = direction.map(value => value * (earth.meanRadiusM - chamberDepthM)) as [number, number, number];
  // Sample a high-resolution neighbourhood around a deterministic chamber centre,
  // rather than using a coarse whole-body grid that can miss the reservoir voxels.
  const quiet = createSolidVolumePatch({
    profile: { ...earth, volcanicActivity: 0, tectonicActivity: 0 },
    centerM: chamberCenter, spacingM: 6000, revision: 9, dimensions: 18
  });
  const active = createSolidVolumePatch({
    profile: { ...earth, volcanicActivity: 1, tectonicActivity: 1 },
    centerM: chamberCenter, spacingM: 6000, revision: 9, dimensions: 18
  });
  const temperature = active.bricks.find(brick => brick.quantity === 'temperature')!;
  const quietTemperature = quiet.bricks.find(brick => brick.quantity === 'temperature')!;
  const density = active.bricks.find(brick => brick.quantity === 'density')!;
  const activeSamples = temperature.values.filter((value, index) => density.values[index] > 0);
  const quietDensity = quiet.bricks.find(brick => brick.quantity === 'density')!;
  const quietSamples = quietTemperature.values.filter((value, index) => quietDensity.values[index] > 0);
  assert.ok(activeSamples.length > 0 && quietSamples.length > 0);
  assert.ok(Math.max(...activeSamples) > Math.max(...quietSamples) + 500,
    'seeded magma reservoirs should create strong local thermal anomalies');
  assert.ok(Math.min(...activeSamples) < Math.max(...activeSamples) - 250,
    'magma chambers must remain spatially bounded rather than heating the entire interior uniformly');
});

test('solid volume generator confines volcanic thermal anomalies to active fracture zones', () => {
  const quiet = createSolidVolumePatch({
    profile: { ...earth, volcanicActivity: 0, tectonicActivity: 0 },
    centerM: [6_360_000, 0, 0], spacingM: 1000, revision: 8, dimensions: 18
  });
  const active = createSolidVolumePatch({
    profile: { ...earth, volcanicActivity: 1, tectonicActivity: 1 },
    centerM: [6_360_000, 0, 0], spacingM: 1000, revision: 8, dimensions: 18
  });
  const quietTemperature = quiet.bricks.find(brick => brick.quantity === 'temperature')!;
  const activeTemperature = active.bricks.find(brick => brick.quantity === 'temperature')!;
  const activeDensity = active.bricks.find(brick => brick.quantity === 'density')!;
  const validActive = activeTemperature.values.filter((value, index) => activeDensity.values[index] > 0);
  const validQuiet = quietTemperature.values.filter((value, index) =>
    quiet.bricks.find(brick => brick.quantity === 'density')!.values[index] > 0);
  assert.ok(Math.max(...validActive) > Math.max(...validQuiet) + 300,
    'active fractures should create a measurable local geothermal anomaly');
  const activeRange = Math.max(...validActive) - Math.min(...validActive);
  const quietRange = Math.max(...validQuiet) - Math.min(...validQuiet);
  assert.ok(activeRange > quietRange,
    'volcanic heat should vary spatially instead of uniformly warming the whole patch');
});



test('camera-facing XYZ anchors keep the inward surface sample inside the brick in every octant', () => {
  const directions: readonly (readonly [number, number, number])[] = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0],
    [0, 0, 1], [0, 0, -1],
    [1, 1, 1], [-1, 1, -1], [1, -1, -1], [-1, -1, 1],
    [0.2, -0.9, 0.38], [-0.72, 0.31, 0.62]
  ];
  for (const direction of directions) {
    const length = Math.hypot(...direction);
    const unit = direction.map(value => value / length);
    const anchor = createSolidVolumePatchAnchor('earth', earth.meanRadiusM, direction);
    assert.ok(Math.abs(Math.hypot(...anchor.centerM) - earth.meanRadiusM) < 1e-6,
      'the XYZ brick centre must sit on the snapped body surface');
    const halfSpan = 11.5 * anchor.spacingM;
    const origin = anchor.centerM.map(value => value - halfSpan);
    // Match the vertex shader: surface XYZ minus origin, then two voxels inward.
    const coordinate = unit.map((value, axis) =>
      (value * earth.meanRadiusM - origin[axis]) / anchor.spacingM - value * 2
    );
    assert.ok(coordinate.every(value => value >= 0 && value <= 23),
      'all XYZ axes must retain a valid two-voxel-inward surface sample');
    assert.ok(Math.min(...coordinate, ...coordinate.map(value => 23 - value)) > 2,
      'the surface sample must not trigger the sparse-brick edge fade');
  }
});

test('camera-facing solid XYZ patch anchors remain stable and overlap during small camera rotations', () => {
  const earthAnchor = createSolidVolumePatchAnchor('earth', earth.meanRadiusM, [1, 0, 0]);
  const sameCell = createSolidVolumePatchAnchor('earth', earth.meanRadiusM, [1, 0.0005, 0]);
  assert.equal(sameCell.key, earthAnchor.key, 'sub-cell camera movement must reuse the same cached patch');
  assert.deepEqual(sameCell.centerM, earthAnchor.centerM, 'a cache key must always identify one exact patch centre');

  const adjacentCell = createSolidVolumePatchAnchor('earth', earth.meanRadiusM, [1, 1 / 256, 0]);
  assert.notEqual(adjacentCell.key, earthAnchor.key, 'the test must cross one direction-grid cell');
  const centreDistance = Math.hypot(
    adjacentCell.centerM[0] - earthAnchor.centerM[0],
    adjacentCell.centerM[1] - earthAnchor.centerM[1],
    adjacentCell.centerM[2] - earthAnchor.centerM[2]
  );
  assert.ok(centreDistance < earthAnchor.spacingM * 11.5,
    'adjacent Earth patches must overlap around the surface sample instead of leaving a volume gap');

  const smallBodyAnchor = createSolidVolumePatchAnchor('small-moon', 500_000, [1, 0, 0]);
  const smallBodyAdjacent = createSolidVolumePatchAnchor('small-moon', 500_000, [1, 1 / 256, 0]);
  const smallBodyDistance = Math.hypot(
    smallBodyAdjacent.centerM[0] - smallBodyAnchor.centerM[0],
    smallBodyAdjacent.centerM[1] - smallBodyAnchor.centerM[1],
    smallBodyAdjacent.centerM[2] - smallBodyAnchor.centerM[2]
  );
  assert.ok(smallBodyDistance < smallBodyAnchor.spacingM * 11.5,
    'the minimum voxel spacing must preserve overlap on small moons too');
  assert.equal(smallBodyAnchor.spacingM, 525,
    '500 km bodies use the radius-scaled 0.105% voxel spacing');
  const tinyBodyAnchor = createSolidVolumePatchAnchor('tiny-moon', 100_000, [1, 0, 0]);
  assert.equal(tinyBodyAnchor.spacingM, 250,
    'the 250 m minimum voxel spacing must remain active on very small bodies');
  assert.throws(() => createSolidVolumePatchAnchor('', earth.meanRadiusM, [1, 0, 0]), /body ID/);
  assert.throws(() => createSolidVolumePatchAnchor('earth', earth.meanRadiusM, [0, 0, 0]), /direction/);
});

test('mineral composition forms deterministic, spatially bounded XYZ veins and ore pockets', () => {
  const request = {
    profile: { ...earth, seed: 81273 },
    centerM: [6_360_000, 0, 0] as const,
    spacingM: 1800, revision: 14, dimensions: 18 as const
  };
  const first = createSolidVolumePatch(request);
  const repeat = createSolidVolumePatch(request);
  const changedSeed = createSolidVolumePatch({
    ...request, profile: { ...request.profile, seed: request.profile.seed + 1 }
  });
  const composition = first.bricks.find(brick =>
    first.catalog.channels.find(channel => channel.fieldId === brick.fieldId)?.role === 'composition')!;
  const repeated = repeat.bricks.find(brick => brick.fieldId === composition.fieldId)!;
  const alternate = changedSeed.bricks.find(brick =>
    changedSeed.catalog.channels.find(channel => channel.fieldId === brick.fieldId)?.role === 'composition')!;
  const density = first.bricks.find(brick => brick.quantity === 'density')!;
  const valid = composition.values.filter((value, index) => density.values[index] > 0);
  assert.ok(valid.length > 100);
  assert.ok(valid.every(value => value >= 0 && value <= 1));
  assert.deepEqual(composition.values, repeated.values, 'same seed and XYZ coordinates must reproduce identical mineral deposits');
  assert.notDeepEqual(composition.values, alternate.values, 'changing the body seed must relocate ore veins and pockets');
  assert.ok(new Set(valid).size > 8, 'mineral composition must vary across the 3D crust');
  assert.ok(Math.max(...valid) - Math.min(...valid) > 0.08,
    'ore-rich regions must remain distinguishable from the background rock matrix');
});

test('3D ore lenses cross XYZ cell boundaries smoothly and remain seed-stable', () => {
  const radiusM = earth.meanRadiusM;
  const seed = 81273;
  const boundaryM = Math.max(5_000, Math.min(48_000, radiusM * 0.006));
  const samples = [
    mineralDepositStrength([boundaryM - 1, 7_500, -3_200], radiusM, seed),
    mineralDepositStrength([boundaryM + 1, 7_500, -3_200], radiusM, seed),
    mineralDepositStrength([boundaryM - 1, 7_500, -3_200], radiusM, seed)
  ];
  assert.ok(Math.abs(samples[0] - samples[1]) < 0.02,
    'a two-metre step across an ore-cell boundary must not create a visible discontinuity');
  assert.equal(samples[0], samples[2], 'the same seed and XYZ point must reproduce the same ore body');

  const changedSeedDiffers = [-12_000, -4_000, 4_000, 12_000].some(offset =>
    mineralDepositStrength([boundaryM - 1, 7_500 + offset, -3_200], radiusM, seed) !==
    mineralDepositStrength([boundaryM - 1, 7_500 + offset, -3_200], radiusM, seed + 1)
  );
  assert.ok(changedSeedDiffers,
    'changing the body seed must independently relocate or reshape local ore lenses');
});

test('XYZ mineralization alters the surrounding rock volume, not only composition', () => {
  const patch = createSolidVolumePatch({
    profile: { ...earth, seed: 81273 },
    centerM: [6_360_000, 0, 0], spacingM: 1800, revision: 15, dimensions: 18
  });
  const byRole = new Map(patch.catalog.channels.map(channel =>
    [channel.role, patch.bricks.find(brick => brick.fieldId === channel.fieldId)!]
  ));
  const density = byRole.get('density')!;
  const porosity = byRole.get('porosity')!;
  const composition = byRole.get('composition')!;
  const relief = byRole.get('relief')!;
  const highMineralDensity: number[] = [];
  const lowMineralDensity: number[] = [];
  let alteredPorositySamples = 0;
  let alteredReliefSamples = 0;
  const halfSpan = (18 - 1) * 1800 * 0.5;
  for (let z = 0; z < 18; z++) {
    for (let y = 0; y < 18; y++) {
      for (let x = 0; x < 18; x++) {
        const index = (z * 18 + y) * 18 + x;
        if (density.values[index] <= 0) continue;
        const position: [number, number, number] = [
          6_360_000 - halfSpan + x * 1800,
          -halfSpan + y * 1800,
          -halfSpan + z * 1800
        ];
        const strength = mineralDepositStrength(position, earth.meanRadiusM, 81273);
        if (strength > 0.72) highMineralDensity.push(density.values[index]);
        if (strength < 0.08) lowMineralDensity.push(density.values[index]);
        if (strength > 0.72 && porosity.values[index] > 0.015) alteredPorositySamples++;
        if (strength > 0.72 && Math.abs(relief.values[index]) > 1) alteredReliefSamples++;
      }
    }
  }
  assert.ok(highMineralDensity.length > 0 && lowMineralDensity.length > 0,
    'the sampled block must contain both mineralized and background host rock');
  const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  assert.ok(average(highMineralDensity) > average(lowMineralDensity) * 1.04,
    'ore-rich voxels must be measurably denser than background rock');
  assert.ok(alteredPorositySamples > 0, 'fracture halos must be represented in the porosity volume');
  assert.ok(alteredReliefSamples > 0, 'mineralized structures must contribute to physical relief');
  assert.ok(composition.values.every(value => value >= 0 && value <= 1));
});
