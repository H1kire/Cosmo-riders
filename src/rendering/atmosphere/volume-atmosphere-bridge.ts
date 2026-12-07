import type { VolumeFieldBrick, VolumeFieldVec3 } from '../../planetary-simulation/contracts/volume-field.ts';
import {
  sampleVolumeMaterialChannel,
  type VolumeMaterialCatalog,
  type VolumeMaterialChannel
} from '../../planetary-simulation/volume-materials.ts';
import type { CloudLayer } from './cloud-system.ts';

export interface AtmosphereVolumeChannelIds {
  readonly density: string;
  readonly temperature?: string;
  readonly composition?: string;
  readonly cloudDensity?: string;
}

export interface AtmosphereVolumeColumnRequest {
  readonly bodyId: string;
  readonly surfacePositionM: VolumeFieldVec3;
  readonly radialDirection: VolumeFieldVec3;
  readonly altitudesM: readonly number[];
  readonly channels: AtmosphereVolumeChannelIds;
}

export interface AtmosphereVolumeSample {
  readonly altitudeM: number;
  readonly densityKgM3: number | null;
  readonly temperatureK: number | null;
  readonly composition: number | null;
  readonly cloudDensityKgM3: number | null;
}

const dotLength = (v: VolumeFieldVec3) => Math.hypot(v[0], v[1], v[2]);
const normalized = (v: VolumeFieldVec3): VolumeFieldVec3 => {
  const length = dotLength(v);
  if (!Number.isFinite(length) || length <= 0) throw new RangeError('Atmosphere radial direction must be finite and non-zero.');
  return [v[0] / length, v[1] / length, v[2] / length];
};

function channelById(catalog: VolumeMaterialCatalog, id: string | undefined): VolumeMaterialChannel | null {
  return id ? catalog.channels.find(channel => channel.id === id) ?? null : null;
}

function sampleRole(
  catalog: VolumeMaterialCatalog,
  channel: VolumeMaterialChannel | null,
  brickByField: ReadonlyMap<string, VolumeFieldBrick>,
  positionM: VolumeFieldVec3,
  role: VolumeMaterialChannel['role'],
  domain: VolumeMaterialChannel['domain']
): number | null {
  if (!channel) return null;
  if (channel.role !== role || channel.domain !== domain) {
    throw new TypeError(`Atmosphere volume channel "${channel.id}" must use role ${role} in domain ${domain}.`);
  }
  const brick = brickByField.get(channel.fieldId);
  return brick ? sampleVolumeMaterialChannel(catalog, channel.id, brick, positionM) : null;
}

/**
 * Samples a sparse XYZ atmospheric column at physical altitudes above a body's surface.
 * Missing neighbouring bricks remain null; no edge clamping or fabricated atmosphere is used.
 */
export function sampleAtmosphereVolumeColumn(
  catalog: VolumeMaterialCatalog,
  bricks: readonly VolumeFieldBrick[],
  request: AtmosphereVolumeColumnRequest
): AtmosphereVolumeSample[] {
  if (catalog.bodyId !== request.bodyId) throw new TypeError('Atmosphere volume catalogue body does not match the request.');
  if (request.altitudesM.some(value => !Number.isFinite(value) || value < 0)) {
    throw new RangeError('Atmosphere sample altitudes must be finite non-negative metres.');
  }
  const radial = normalized(request.radialDirection);
  const brickByField = new Map(bricks.filter(brick => brick.bodyId === request.bodyId).map(brick => [brick.fieldId, brick]));
  const density = channelById(catalog, request.channels.density);
  const temperature = channelById(catalog, request.channels.temperature);
  const composition = channelById(catalog, request.channels.composition);
  const cloudDensity = channelById(catalog, request.channels.cloudDensity);
  if (!density || density.role !== 'density' || density.domain !== 'atmosphere' || density.unit !== 'kg/m3') {
    throw new TypeError('Atmosphere density channel must be a kg/m3 density channel in the atmosphere domain.');
  }
  if (temperature && (temperature.role !== 'temperature' || temperature.domain !== 'atmosphere' || temperature.unit !== 'K')) {
    throw new TypeError('Atmosphere temperature channel must use kelvin in the atmosphere domain.');
  }
  if (composition && (composition.role !== 'composition' || composition.domain !== 'atmosphere' || composition.unit !== '1')) {
    throw new TypeError('Atmosphere composition channel must be dimensionless in the atmosphere domain.');
  }
  if (cloudDensity && (cloudDensity.role !== 'density' || cloudDensity.domain !== 'cloud' || cloudDensity.unit !== 'kg/m3')) {
    throw new TypeError('Cloud density channel must be a kg/m3 density channel in the cloud domain.');
  }

  return request.altitudesM.map(altitudeM => {
    const position: VolumeFieldVec3 = [
      request.surfacePositionM[0] + radial[0] * altitudeM,
      request.surfacePositionM[1] + radial[1] * altitudeM,
      request.surfacePositionM[2] + radial[2] * altitudeM
    ];
    return {
      altitudeM,
      densityKgM3: sampleRole(catalog, density, brickByField, position, 'density', 'atmosphere'),
      temperatureK: sampleRole(catalog, temperature, brickByField, position, 'temperature', 'atmosphere'),
      composition: sampleRole(catalog, composition, brickByField, position, 'composition', 'atmosphere'),
      cloudDensityKgM3: sampleRole(catalog, cloudDensity, brickByField, position, 'density', 'cloud')
    };
  });
}

/** Applies sampled cloud density as a bounded modulation while preserving the existing layer controls. */
export function modulateCloudLayerByVolumeDensity(
  layer: CloudLayer,
  densityKgM3: number | null,
  referenceDensityKgM3: number
): CloudLayer {
  if (!Number.isFinite(referenceDensityKgM3) || referenceDensityKgM3 <= 0) {
    throw new RangeError('Cloud reference density must be positive and finite.');
  }
  const densityFactor = densityKgM3 === null || !Number.isFinite(densityKgM3)
    ? 0
    : Math.max(0, Math.min(1, densityKgM3 / referenceDensityKgM3));
  return { ...layer, wind: [...layer.wind] as [number, number], opacity: layer.opacity * densityFactor };
}
