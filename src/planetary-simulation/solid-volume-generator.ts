import type { VolumeFieldBrick } from './contracts/volume-field.ts';
import type { SurfaceProfile } from '../rendering/geodesic/surface-profile-types.ts';
import { createVolumeFieldBrick } from './volume-field.ts';
import { createVolumeMaterialCatalog, type VolumeMaterialCatalog } from './volume-materials.ts';

export interface SolidVolumePatchRequest {
  readonly profile: SurfaceProfile;
  /** Body-local Cartesian XYZ centre of this subsurface sample block, in metres. */
  readonly centerM: readonly [number, number, number];
  readonly spacingM: number;
  readonly revision: number;
  readonly dimensions?: number;
}

export interface SolidVolumePatch {
  readonly catalog: VolumeMaterialCatalog;
  readonly bricks: readonly VolumeFieldBrick[];
  readonly centerM: readonly [number, number, number];
  readonly maximumDepthM: number;
}

export interface SolidVolumePatchAnchor {
  readonly key: string;
  readonly centerM: readonly [number, number, number];
  readonly spacingM: number;
}

/**
 * Quantizes a camera-facing crust patch on a fine body-local direction grid.
 * Adjacent anchors overlap substantially, so a small camera rotation cannot
 * move the active XYZ brick away from the sampled surface point.
 */
export function createSolidVolumePatchAnchor(
  bodyId: string,
  meanRadiusM: number,
  radialDirection: readonly [number, number, number]
): SolidVolumePatchAnchor {
  if (!bodyId.trim()) throw new RangeError('Solid volume patch body ID must not be empty.');
  if (!Number.isFinite(meanRadiusM) || meanRadiusM <= 0) {
    throw new RangeError('Solid volume patch body radius must be positive.');
  }
  const directionLength = Math.hypot(...radialDirection);
  if (!Number.isFinite(directionLength) || directionLength <= 1e-9 ||
      !radialDirection.every(Number.isFinite)) {
    throw new RangeError('Solid volume patch direction must be finite and non-zero.');
  }

  const directionQuantum = 256;
  const quantized = radialDirection.map(value =>
    Math.round(value / directionLength * directionQuantum)
  ) as [number, number, number];
  const quantizedLength = Math.hypot(...quantized);
  const snappedDirection = quantized.map(value => value / quantizedLength) as [number, number, number];
  const spacingM = Math.max(250, meanRadiusM * 0.00105);
  // Centre the Cartesian brick on the actual surface point. The shader
  // samples two voxels inward from that point; keeping the surface at the
  // brick centre makes that sample valid for every direction and octant.
  // Offsetting the centre radially by half the brick size only worked near
  // the positive XYZ octant because the brick origin is axis-aligned.
  return {
    key: bodyId + ':' + quantized.join(','),
    centerM: snappedDirection.map(value => value * meanRadiusM) as [number, number, number],
    spacingM
  };
}

const clamp = (value: number, minimum = 0, maximum = 1): number =>
  Math.max(minimum, Math.min(maximum, value));

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function hash3(x: number, y: number, z: number, seed: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) +
    Math.imul(z | 0, 2147483647) + Math.imul(seed | 0, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

function valueNoise3(position: readonly [number, number, number], seed: number): number {
  const x0 = Math.floor(position[0]), y0 = Math.floor(position[1]), z0 = Math.floor(position[2]);
  const tx = smoothstep(0, 1, position[0] - x0);
  const ty = smoothstep(0, 1, position[1] - y0);
  const tz = smoothstep(0, 1, position[2] - z0);
  const at = (x: number, y: number, z: number) => hash3(x, y, z, seed);
  const z0Low = lerp(lerp(at(x0, y0, z0), at(x0 + 1, y0, z0), tx),
    lerp(at(x0, y0 + 1, z0), at(x0 + 1, y0 + 1, z0), tx), ty);
  const z0High = lerp(lerp(at(x0, y0, z0 + 1), at(x0 + 1, y0, z0 + 1), tx),
    lerp(at(x0, y0 + 1, z0 + 1), at(x0 + 1, y0 + 1, z0 + 1), tx), ty);
  return lerp(z0Low, z0High, tz);
}

/**
 * Seeded ore bodies and fracture-hosted mineral veins in body-local XYZ.
 * The field is intentionally bounded: background rock retains its base
 * composition while discrete deposits enrich only connected local regions.
 */
export function mineralDepositStrength(
  positionM: readonly [number, number, number],
  radiusM: number,
  seed: number
): number {
  const veinScaleM = Math.max(900, Math.min(12_000, radiusM * 0.0018));
  const p: [number, number, number] = [
    positionM[0] / veinScaleM, positionM[1] / veinScaleM, positionM[2] / veinScaleM
  ];
  const plane = Math.min(
    Math.abs(Math.sin(p[0] * 0.71 + p[1] * 0.29 + p[2] * 0.17)),
    Math.abs(Math.sin(p[0] * -0.23 + p[1] * 0.63 + p[2] * 0.41 + 1.3)),
    Math.abs(Math.sin(p[0] * 0.37 + p[1] * -0.19 + p[2] * 0.59 + 2.1))
  );
  // Fracture bands are segmented by a low-frequency 3D field. This keeps
  // veins connected over useful distances without producing infinite planar
  // sheets throughout the crust.
  const veinContinuity = 0.28 + valueNoise3([
    p[0] * 0.14, p[1] * 0.14, p[2] * 0.14
  ], seed ^ 0x6d2b79f5) * 0.72;
  const veinStrength = (1 - smoothstep(0.035, 0.16, plane)) * veinContinuity;

  const depositScaleM = Math.max(5_000, Math.min(48_000, radiusM * 0.006));
  const cell = positionM.map(value => Math.floor(value / depositScaleM)) as [number, number, number];
  const local = positionM.map((value, axis) => value / depositScaleM - cell[axis]) as [number, number, number];
  const cellSeed = seed ^ 0x4f1bbcdc;
  let strongestLens = 0;

  // Evaluate the 3x3x3 neighbourhood so an ore body can cross voxel-cell
  // boundaries without being clipped into isolated, axis-aligned pockets.
  // Every candidate is generated from its integer cell and body seed, so its
  // centre, orientation and dimensions remain fixed across camera patches.
  for (let cellZ = -1; cellZ <= 1; cellZ++) {
    for (let cellY = -1; cellY <= 1; cellY++) {
      for (let cellX = -1; cellX <= 1; cellX++) {
        const cx = cell[0] + cellX;
        const cy = cell[1] + cellY;
        const cz = cell[2] + cellZ;
        const chance = hash3(cx, cy, cz, cellSeed);
        if (chance <= 0.82) continue;

        const center: [number, number, number] = [
          cellX + 0.18 + hash3(cx + 11, cy - 5, cz + 23, seed ^ 0x13579bdf) * 0.64,
          cellY + 0.18 + hash3(cx - 7, cy + 19, cz + 3, seed ^ 0x2468ace1) * 0.64,
          cellZ + 0.18 + hash3(cx + 29, cy + 13, cz - 17, seed ^ 0x10293847) * 0.64
        ];
        const dx = local[0] - center[0];
        const dy = local[1] - center[1];
        const dz = local[2] - center[2];
        const angleX = hash3(cx + 3, cy + 7, cz + 13, seed ^ 0x2c1b3c6d) * Math.PI;
        const angleY = hash3(cx - 17, cy + 5, cz + 31, seed ^ 0x6d2b79f5) * Math.PI;
        const angleZ = hash3(cx + 23, cy - 11, cz + 2, seed ^ 0x51f15e) * Math.PI;
        const cosX = Math.cos(angleX), sinX = Math.sin(angleX);
        const cosY = Math.cos(angleY), sinY = Math.sin(angleY);
        const cosZ = Math.cos(angleZ), sinZ = Math.sin(angleZ);

        // Rotate the sample into the lens frame (Z -> Y -> X).
        const rotatedX = dx * cosZ - dy * sinZ;
        const rotatedY = dx * sinZ + dy * cosZ;
        const rotatedZ = dz;
        const tiltedX = rotatedX * cosY + rotatedZ * sinY;
        const tiltedY = rotatedY;
        const tiltedZ = -rotatedX * sinY + rotatedZ * cosY;
        const localX = tiltedX;
        const localY = tiltedY * cosX - tiltedZ * sinX;
        const localZ = tiltedY * sinX + tiltedZ * cosX;

        const majorRadius = 0.24 + hash3(cx + 41, cy - 3, cz + 9, seed ^ 0x7f4a7c15) * 0.38;
        const middleRadius = 0.13 + hash3(cx - 13, cy + 37, cz - 1, seed ^ 0x5bd1e995) * 0.25;
        const minorRadius = 0.18 + hash3(cx + 5, cy + 17, cz - 29, seed ^ 0x3c6ef372) * 0.32;
        const distance = Math.sqrt(
          (localX / majorRadius) ** 2 +
          (localY / middleRadius) ** 2 +
          (localZ / minorRadius) ** 2
        );
        strongestLens = Math.max(strongestLens, 1 - smoothstep(0.78, 1.24, distance));
      }
    }
  }
  const deposit = strongestLens;
  return clamp(Math.max(veinStrength * 0.72, deposit));
}

function magmaIntrusionStrength(
  positionM: readonly [number, number, number],
  depthM: number,
  radiusM: number,
  volcanicActivity: number,
  tectonicActivity: number
): number {
  const volcanic = clamp(volcanicActivity);
  const tectonic = clamp(tectonicActivity);
  const activity = clamp(volcanic * 0.68 + tectonic * 0.32);
  if (activity < 0.04) return 0;

  // Two intersecting deterministic fracture families approximate narrow,
  // connected intrusion corridors in body-local XYZ space.
  const spacingM = Math.max(1800, Math.min(18_000, radiusM * 0.0025));
  const x = positionM[0] / spacingM;
  const y = positionM[1] / spacingM;
  const z = positionM[2] / spacingM;
  const planeA = Math.abs(Math.sin(x * 0.73 + y * 0.31 + z * 0.17));
  const planeB = Math.abs(Math.sin(x * -0.19 + y * 0.61 + z * 0.47 + 1.7));
  const planeC = Math.abs(Math.sin(x * 0.43 + y * -0.23 + z * 0.67 + 3.1));
  // Use individually sampled fracture bands and their overlap. Requiring two
  // narrow planes to intersect at exactly the sampled voxel made conduits
  // disappear in otherwise valid 1 km grids. The broader bands preserve
  // spatially localized pathways at the renderer's finite voxel resolution.
  const corridorA = 1 - smoothstep(0.12, 0.48, planeA);
  const corridorB = 1 - smoothstep(0.12, 0.48, planeB);
  const corridorC = 1 - smoothstep(0.12, 0.48, planeC);
  const corridor = Math.max(corridorA, corridorB, corridorC);
  const shallowGate = smoothstep(700, 4500, depthM);
  const deepGate = 1 - smoothstep(45_000, 95_000, depthM);
  return clamp(corridor * shallowGate * deepGate * activity);
}

function magmaChamberStrength(
  positionM: readonly [number, number, number],
  radiusM: number,
  seed: number,
  volcanicActivity: number,
  tectonicActivity: number
): number {
  const activity = clamp(clamp(volcanicActivity) * 0.68 + clamp(tectonicActivity) * 0.32);
  if (activity < 0.04) return 0;

  let strongestChamber = 0;
  const horizontalRadiusM = Math.max(radiusM * 0.0018, Math.min(42_000, radiusM * 0.006));
  const verticalRadiusM = Math.max(radiusM * 0.0007, Math.min(16_000, radiusM * 0.0022));
  const chamberDepthM = Math.max(radiusM * 0.001, Math.min(32_000, radiusM * 0.0028));

  // Three seeded body-local ellipsoids provide discrete magma reservoirs.
  // Their fixed directions keep chamber locations stable while the camera moves.
  for (let chamber = 0; chamber < 3; chamber++) {
    const phase = hash3(chamber + 17, seed, chamber * 31 + 5, seed ^ 0x2c1b3c6d) * Math.PI * 2;
    const vertical = -0.55 + chamber * 0.55;
    const horizontal = Math.sqrt(Math.max(0, 1 - vertical * vertical));
    const direction: [number, number, number] = [
      Math.cos(phase) * horizontal,
      vertical,
      Math.sin(phase) * horizontal
    ];
    const chamberCenter = direction.map(value => value * (radiusM - chamberDepthM));
    const offset: [number, number, number] = [
      positionM[0] - chamberCenter[0],
      positionM[1] - chamberCenter[1],
      positionM[2] - chamberCenter[2]
    ];
    const axial = offset[0] * direction[0] + offset[1] * direction[1] + offset[2] * direction[2];
    const lateralX = offset[0] - direction[0] * axial;
    const lateralY = offset[1] - direction[1] * axial;
    const lateralZ = offset[2] - direction[2] * axial;
    const normalizedDistance = Math.sqrt(
      (axial / verticalRadiusM) ** 2 +
      (lateralX * lateralX + lateralY * lateralY + lateralZ * lateralZ) /
        (horizontalRadiusM * horizontalRadiusM)
    );
    strongestChamber = Math.max(strongestChamber,
      1 - smoothstep(0.45, 1.35, normalizedDistance));
  }
  return strongestChamber * activity;
}

/**
 * Builds a deterministic Cartesian XYZ sample block inside a solid body.
 * This first solid-domain field uses a documented parametric crust model;
 * it is not a claim of a fully simulated mantle, core or fluid solver.
 */
export function createSolidVolumePatch(request: SolidVolumePatchRequest): SolidVolumePatch {
  const { profile } = request;
  const centerM = [...request.centerM] as [number, number, number];
  const radiusM = profile.meanRadiusM;
  const centerRadiusM = Math.hypot(...centerM);
  const dimensions = request.dimensions ?? 24;

  if (!profile.bodyId.trim() || !Number.isFinite(radiusM) || radiusM <= 0 ||
      !Number.isFinite(profile.gravityMS2) || profile.gravityMS2 <= 0 ||
      !Number.isFinite(profile.temperatureK) || profile.temperatureK < 0) {
    throw new RangeError('Solid volume patch requires a valid solid-body profile.');
  }
  if (!centerM.every(Number.isFinite) || centerRadiusM > radiusM) {
    throw new RangeError('Solid volume patch centre must lie inside the body (including its centre) in local XYZ metres.');
  }
  if (!Number.isFinite(request.spacingM) || request.spacingM <= 0) {
    throw new RangeError('Solid volume patch spacing must be positive metres.');
  }
  if (!Number.isInteger(request.revision) || request.revision < 0) {
    throw new RangeError('Solid volume patch revision must be a non-negative integer.');
  }
  if (!Number.isInteger(dimensions) || dimensions < 4 || dimensions > 24) {
    throw new RangeError('Solid volume patch dimensions must be an integer in [4, 24].');
  }
  if (profile.kind === 'gas-giant' || profile.kind === 'ice-giant') {
    throw new TypeError('Gas and ice giants do not receive a solid geological volume patch.');
  }

  const halfSpanM = (dimensions - 1) * request.spacingM * 0.5;
  const originM = centerM.map(value => value - halfSpanM) as [number, number, number];
  const dimensions3 = [dimensions, dimensions, dimensions] as const;
  const sampleCount = dimensions ** 3;
  const roles = ['density', 'temperature', 'porosity', 'composition', 'solid-fraction', 'relief', 'pressure', 'mineralization'] as const;
  const fieldIds = roles.map(role => profile.bodyId + ':solid:' + role);
  const channelSpecs = [
    { id: 'solid-density', fieldId: fieldIds[0], domain: 'solid' as const, quantity: 'density' as const, unit: 'kg/m3' as const, role: 'density' as const, minimum: 0, maximum: 15000 },
    { id: 'solid-temperature', fieldId: fieldIds[1], domain: 'solid' as const, quantity: 'temperature' as const, unit: 'K' as const, role: 'temperature' as const, minimum: 0, maximum: 10000 },
    { id: 'solid-porosity', fieldId: fieldIds[2], domain: 'solid' as const, quantity: 'scalar' as const, unit: '1' as const, role: 'porosity' as const, minimum: 0, maximum: 1 },
    { id: 'solid-composition', fieldId: fieldIds[3], domain: 'solid' as const, quantity: 'composition' as const, unit: '1' as const, role: 'composition' as const, minimum: 0, maximum: 1 },
    { id: 'solid-fraction', fieldId: fieldIds[4], domain: 'solid' as const, quantity: 'scalar' as const, unit: '1' as const, role: 'solid-fraction' as const, minimum: 0, maximum: 1 },
    { id: 'solid-relief', fieldId: fieldIds[5], domain: 'solid' as const, quantity: 'scalar' as const, unit: 'm' as const, role: 'relief' as const, minimum: -7800, maximum: 15000 },
    { id: 'solid-pressure', fieldId: fieldIds[6], domain: 'solid' as const, quantity: 'pressure' as const, unit: 'Pa' as const, role: 'pressure' as const, minimum: 0, maximum: 1e16 },
    { id: 'solid-mineralization', fieldId: fieldIds[7], domain: 'solid' as const, quantity: 'scalar' as const, unit: '1' as const, role: 'mineralization' as const, minimum: 0, maximum: 1 }
  ];
  const catalog = createVolumeMaterialCatalog(profile.bodyId, request.revision, channelSpecs);
  const buffers = roles.map(() => new Float32Array(sampleCount));
  const iron = Math.max(0, profile.ironFraction);
  const silicate = Math.max(0, profile.silicateFraction);
  const sulfur = Math.max(0, profile.sulfurFraction);
  const ice = Math.max(0, profile.iceFraction);
  const compositionTotal = Math.max(1e-9, iron + silicate + sulfur + ice);
  const ironShare = iron / compositionTotal;
  const silicateShare = silicate / compositionTotal;
  const sulfurShare = sulfur / compositionTotal;
  const iceShare = ice / compositionTotal;
  const grainDensity = 7870 * ironShare + 2900 * silicateShare + 2200 * sulfurShare + 920 * iceShare;
  const maximumDepthM = Math.min(radiusM, halfSpanM * Math.sqrt(3) + (radiusM - centerRadiusM));

  for (let z = 0; z < dimensions; z++) {
    for (let y = 0; y < dimensions; y++) {
      for (let x = 0; x < dimensions; x++) {
        const index = (z * dimensions + y) * dimensions + x;
        const position: [number, number, number] = [
          originM[0] + x * request.spacingM,
          originM[1] + y * request.spacingM,
          originM[2] + z * request.spacingM
        ];
        const radialDistanceM = Math.hypot(...position);
        if (radialDistanceM > radiusM) continue;
        const depthM = radiusM - radialDistanceM;
        const macroNoise = hash3(Math.floor(position[0] / (request.spacingM * 4)),
          Math.floor(position[1] / (request.spacingM * 4)),
          Math.floor(position[2] / (request.spacingM * 4)), profile.seed);
        const grainNoise = hash3(x, y, z, profile.seed ^ 0x51f15e);
        const compaction = clamp(depthM / Math.max(1, radiusM * 0.02));
        const mineralDeposit = mineralDepositStrength(position, radiusM, profile.seed);
        // Mineralized fractures alter the host rock around the ore vein:
        // dense infill raises bulk density while the fractured halo modestly
        // increases connected pore space. Both effects stay spatially local.
        const mineralAlteration = smoothstep(0.18, 0.72, mineralDeposit);
        const porosity = clamp((0.34 * Math.exp(-depthM / 8500) +
          (grainNoise - 0.5) * 0.035 + mineralAlteration * 0.035) *
          (1 - profile.tectonicActivity * 0.12), 0.015, 0.48);
        const pressurePa = Math.max(0, profile.pressurePa) + depthM * grainDensity * profile.gravityMS2;
        const compression = clamp(pressurePa / 2.5e11, 0, 0.12);
        // A steep near-surface geothermal gradient transitions into a gentler
        // deep-interior gradient; extending one crustal slope through hundreds
        // of kilometres would unrealistically drive ordinary rocky bodies to 10,000 K.
        const thermalTransitionM = Math.max(5_000, Math.min(60_000, radiusM * 0.008));
        const shallowGeothermalRiseK = 0.012 * thermalTransitionM *
          (1 - Math.exp(-depthM / thermalTransitionM));
        const deepGeothermalRiseK = depthM * (0.0012 + profile.tectonicActivity * 0.0009);
        const depthFactor = smoothstep(0, 12_000, depthM);
        const magmaThermalAnomalyK = (260 * clamp(profile.volcanicActivity) +
          120 * clamp(profile.tectonicActivity)) * depthFactor * (0.55 + macroNoise * 0.9);
        const intrusionStrength = magmaIntrusionStrength(position, depthM, radiusM,
          profile.volcanicActivity, profile.tectonicActivity);
        const intrusionThermalAnomalyK = intrusionStrength *
          (850 + 750 * clamp(profile.volcanicActivity));
        const chamberStrength = magmaChamberStrength(position, radiusM, profile.seed,
          profile.volcanicActivity, profile.tectonicActivity);
        const chamberThermalAnomalyK = chamberStrength *
          (900 + 1100 * clamp(profile.volcanicActivity));
        const temperatureK = Math.min(10000, profile.temperatureK + shallowGeothermalRiseK +
          deepGeothermalRiseK + compaction * 18 + magmaThermalAnomalyK +
          intrusionThermalAnomalyK + chamberThermalAnomalyK +
          (macroNoise - 0.5) * Math.min(12, depthM * 0.0004));
        // Approximate a composition- and pressure-dependent solidus. Volatiles
        // lower the melting point; pressure raises it. This is a crustal melt
        // estimate, not a thermodynamic phase-equilibrium solver.
        const compositionSolidusK = 1150 * silicateShare + 1450 * ironShare +
          385 * sulfurShare + 273 * iceShare;
        const solidusK = compositionSolidusK + pressurePa * 3e-8 -
          clamp(profile.volatileFraction) * 350 - sulfurShare * 180;
        const meltPotential = smoothstep(solidusK - 80, solidusK + 180, temperatureK);
        const meltActivity = clamp(0.12 + clamp(profile.volcanicActivity) * 0.58 +
          clamp(profile.tectonicActivity) * 0.30);
        const meltFraction = clamp(meltPotential * meltActivity);
        const densityKgM3 = grainDensity * (1 - porosity) * (1 + compression) *
          (1 + mineralAlteration * 0.16) * (1 - meltFraction * 0.08);
        const solidFraction = 1 - meltFraction;

        buffers[0][index] = densityKgM3;
        buffers[1][index] = temperatureK;
        buffers[2][index] = porosity;
        // The composition channel remains the GPU-visible mineral fraction:
        // ore-rich voxels enrich the local recipe without changing bulk chemistry.
        buffers[3][index] = clamp(ironShare + (macroNoise - 0.5) * 0.035 +
          mineralDeposit * (0.16 + sulfurShare * 0.22));
        buffers[4][index] = solidFraction;
        // Precompute one physical displacement channel so the vertex shader
        // needs only a single trilinear 3D lookup, not four material lookups.
        // Three coherent body-local scales create continent-sized uplifts,
        // broad mountain belts and sharper ridged ranges. Amplitude scales
        // with the body's radius, but remains bounded for small moons and worlds.
        const terrainScaleM = Math.max(12_000, Math.min(90_000, radiusM * 0.008));
        const terrainPosition: [number, number, number] = [
          position[0] / terrainScaleM,
          position[1] / terrainScaleM,
          position[2] / terrainScaleM
        ];
        const broadTerrain = valueNoise3([
          terrainPosition[0] / 2.8,
          terrainPosition[1] / 2.8,
          terrainPosition[2] / 2.8
        ], profile.seed ^ 0x3c6ef372);
        const macroTerrain = valueNoise3(terrainPosition, profile.seed ^ 0x6d2b79f5);
        // Keep the smallest relief octave above the XYZ brick's sampling
        // limit. Sub-voxel ridges alias into flat or unstable displacement
        // when the camera crosses between neighbouring volume samples.
        const detailScale = Math.max(terrainScaleM * 0.32, request.spacingM * 3.5);
        const detailTerrain = valueNoise3([
          position[0] / detailScale,
          position[1] / detailScale,
          position[2] / detailScale
        ], profile.seed ^ 0x1b56c4e9);
        const ridgedTerrain = 1 - Math.abs(detailTerrain * 2 - 1);
        const terrainAmplitudeM = clamp(radiusM * 0.0015, 1200, 12000);
        const continentalUpliftM = (broadTerrain - 0.5) * terrainAmplitudeM * 1.25;
        const regionalReliefM = (macroTerrain - 0.5) * terrainAmplitudeM * 0.85;
        const mountainRidgesM = (Math.pow(ridgedTerrain, 1.55) - 0.34) * terrainAmplitudeM * 1.15;
        const coherentTerrainReliefM = continentalUpliftM + regionalReliefM + mountainRidgesM;
        buffers[6][index] = pressurePa;
        // Dedicated ore concentration: bulk composition remains independent.
        buffers[7][index] = mineralDeposit;
        buffers[5][index] = clamp(
          (porosity - 0.16) * 1100 +
          (buffers[3][index] - 0.32) * 900 +
          meltFraction * 1800 +
          mineralAlteration * 140 +
          (clamp(densityKgM3 / 4000, 0, 1) - 0.5) * 260 +
          coherentTerrainReliefM,
          -7800, 15000
        );
      }
    }
  }

  const common = {
    bodyId: profile.bodyId,
    revision: request.revision,
    brickCoord: centerM.map(value => Math.floor(value / (dimensions * request.spacingM))) as [number, number, number],
    originM,
    spacingM: [request.spacingM, request.spacingM, request.spacingM] as const,
    dimensions: dimensions3
  };
  const bricks = roles.map((role, index) => createVolumeFieldBrick({
    ...common,
    fieldId: fieldIds[index],
    domain: 'solid',
    quantity: role === 'density' ? 'density' : role === 'temperature' ? 'temperature' : role === 'composition' ? 'composition' : role === 'pressure' ? 'pressure' : 'scalar',
    unit: role === 'density' ? 'kg/m3' : role === 'temperature' ? 'K' : role === 'relief' ? 'm' : role === 'pressure' ? 'Pa' : '1',
    values: buffers[index]
  }));

  return Object.freeze({
    catalog,
    bricks: Object.freeze(bricks),
    centerM: Object.freeze(centerM),
    maximumDepthM
  });
}
