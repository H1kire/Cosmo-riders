import type { VolumeFieldBrick } from './contracts/volume-field.ts';
import { createVolumeFieldBrick } from './volume-field.ts';
import { createVolumeMaterialCatalog, type VolumeMaterialCatalog } from './volume-materials.ts';
import type { AtmosphereProfile } from '../rendering/atmosphere/atmosphere-system.ts';
import type { CloudLayer } from '../rendering/atmosphere/cloud-system.ts';

export interface AtmosphereVolumePatchRequest {
  readonly profile: AtmosphereProfile;
  readonly clouds?: readonly CloudLayer[];
  /** Body-local Cartesian surface point in metres. */
  readonly surfacePositionM: readonly [number, number, number];
  /** Monotonic body field revision supplied by the simulation/runtime owner. */
  readonly revision: number;
  /** Reference density at the surface. Defaults to standard terrestrial sea-level density. */
  readonly surfaceDensityKgM3?: number;
  /** Maximum patch voxel count per axis, including the one-sample halo. */
  readonly dimensions?: 18;
}

export interface AtmosphereVolumePatch {
  readonly catalog: VolumeMaterialCatalog;
  readonly bricks: readonly VolumeFieldBrick[];
  readonly surfacePositionM: readonly [number, number, number];
  readonly radialDirection: readonly [number, number, number];
  readonly maximumAltitudeM: number;
}

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));
const smoothstep = (value: number): number => {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Creates a deterministic, body-local XYZ atmosphere patch around one surface point.
 * Density follows the configured Rayleigh scale-height envelope; cloud occupancy is
 * derived from the existing cloud-layer altitude, thickness, coverage and opacity.
 * This is a compact rendering field, not a replacement for a future fluid solver.
 */
export function createAtmosphereVolumePatch(
  request: AtmosphereVolumePatchRequest
): AtmosphereVolumePatch {
  const { profile } = request;
  const surfacePositionM = [...request.surfacePositionM] as [number, number, number];
  const radiusM = profile.groundRadiusM;
  const radialLength = Math.hypot(...surfacePositionM);
  if (!profile.bodyId.trim() || !Number.isFinite(radiusM) || radiusM <= 0 ||
      !Number.isFinite(profile.atmosphereHeightM) || profile.atmosphereHeightM <= 0 ||
      !Number.isFinite(profile.rayleighScaleHeightM) || profile.rayleighScaleHeightM <= 0 ||
      !Number.isFinite(profile.mieScaleHeightM) || profile.mieScaleHeightM <= 0) {
    throw new RangeError('Atmosphere patch requires a valid body profile and positive scale heights.');
  }
  if (!surfacePositionM.every(Number.isFinite) || radialLength <= 0 ||
      Math.abs(radialLength - radiusM) > Math.max(1, radiusM * 0.01)) {
    throw new RangeError('Atmosphere patch surface position must lie on the configured body radius.');
  }
  if (!Number.isInteger(request.revision) || request.revision < 0) {
    throw new RangeError('Atmosphere patch revision must be a non-negative integer.');
  }
  const surfaceDensity = request.surfaceDensityKgM3 ?? 1.225;
  if (!Number.isFinite(surfaceDensity) || surfaceDensity <= 0) {
    throw new RangeError('Atmosphere surface density must be positive and finite.');
  }
  const dimensions = request.dimensions ?? 18;
  if (!Number.isInteger(dimensions) || dimensions < 4 || dimensions > 18) {
    throw new RangeError('Atmosphere patch dimensions must be an integer in [4, 18].');
  }
  const clouds = request.clouds ?? [];
  const maximumCloudAltitude = clouds.reduce((maximum, layer) =>
    Math.max(maximum, layer.altitudeM + (layer.thicknessM ?? layer.altitudeM * 0.22)), 0);
  const maximumAltitudeM = Math.max(profile.atmosphereHeightM, maximumCloudAltitude);
  if (!Number.isFinite(maximumAltitudeM) || maximumAltitudeM <= 0) {
    throw new RangeError('Atmosphere patch extent must be positive and finite.');
  }
  const radialDirection = surfacePositionM.map(value => value / radialLength) as [number, number, number];
  const spacing = 2 * maximumAltitudeM / (dimensions - 1);
  const originM = surfacePositionM.map(value => value - maximumAltitudeM) as [number, number, number];
  const brickDimensions = [dimensions, dimensions, dimensions] as const;
  const brickCoord = radialDirection.map(value => Math.round((value + 1) * 10000)) as [number, number, number];
  const densityFieldId = profile.bodyId + ':atmosphere-density';
  const cloudFieldId = profile.bodyId + ':cloud-density';
  const channels = [
    {
      id: 'atmosphere-density',
      fieldId: densityFieldId,
      domain: 'atmosphere' as const,
      quantity: 'density' as const,
      unit: 'kg/m3' as const,
      role: 'density' as const,
      minimum: 0,
      maximum: surfaceDensity
    },
    ...(clouds.length ? [{
      id: 'cloud-density',
      fieldId: cloudFieldId,
      domain: 'cloud' as const,
      quantity: 'density' as const,
      unit: 'kg/m3' as const,
      role: 'density' as const,
      minimum: 0,
      maximum: 1
    }] : [])
  ];
  const catalog = createVolumeMaterialCatalog(profile.bodyId, request.revision, channels);
  const densityValues = new Float32Array(dimensions ** 3);
  const cloudValues = clouds.length ? new Float32Array(dimensions ** 3) : null;
  const indexOf = (x: number, y: number, z: number) => (z * dimensions + y) * dimensions + x;

  for (let z = 0; z < dimensions; z++) {
    for (let y = 0; y < dimensions; y++) {
      for (let x = 0; x < dimensions; x++) {
        const position: [number, number, number] = [
          originM[0] + x * spacing,
          originM[1] + y * spacing,
          originM[2] + z * spacing
        ];
        const altitudeM = Math.max(0, Math.hypot(...position) - radiusM);
        const index = indexOf(x, y, z);
        densityValues[index] = altitudeM > profile.atmosphereHeightM
          ? 0
          : surfaceDensity * Math.exp(-altitudeM / profile.rayleighScaleHeightM);
        if (cloudValues) {
          let occupancy = 0;
          for (const layer of clouds) {
            const thickness = layer.thicknessM ?? Math.max(1, layer.altitudeM * 0.22);
            if (!Number.isFinite(thickness) || thickness <= 0 ||
                !Number.isFinite(layer.altitudeM) || !Number.isFinite(layer.coverage) ||
                !Number.isFinite(layer.opacity)) continue;
            const halfThickness = thickness * 0.5;
            const normalized = Math.abs(altitudeM - layer.altitudeM) / halfThickness;
            if (normalized >= 1) continue;
            const edge = smoothstep((1 - normalized) / 0.25);
            const profileValue = Math.exp(-2 * normalized * normalized) * edge;
            occupancy = Math.max(occupancy, profileValue * clamp(layer.coverage, 0, 1) * clamp(layer.opacity, 0, 1));
          }
          cloudValues[index] = occupancy;
        }
      }
    }
  }

  const common = {
    bodyId: profile.bodyId,
    revision: request.revision,
    brickCoord,
    originM,
    spacingM: [spacing, spacing, spacing] as const,
    dimensions: brickDimensions
  };
  const bricks = [
    createVolumeFieldBrick({
      ...common, fieldId: densityFieldId, domain: 'atmosphere',
      quantity: 'density', unit: 'kg/m3', values: densityValues
    }),
    ...(cloudValues ? [createVolumeFieldBrick({
      ...common, fieldId: cloudFieldId, domain: 'cloud',
      quantity: 'density', unit: 'kg/m3', values: cloudValues
    })] : [])
  ];
  return Object.freeze({
    catalog,
    bricks: Object.freeze(bricks),
    surfacePositionM: Object.freeze(surfacePositionM),
    radialDirection: Object.freeze(radialDirection),
    maximumAltitudeM
  });
}
