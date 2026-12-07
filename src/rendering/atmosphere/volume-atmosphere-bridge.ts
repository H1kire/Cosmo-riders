import type { VolumeFieldBrick, VolumeFieldVec3 } from '../../planetary-simulation/contracts/volume-field.ts';
import {
  sampleVolumeMaterialChannel,
  type VolumeMaterialCatalog,
  type VolumeMaterialChannel
} from '../../planetary-simulation/volume-materials.ts';
import {
  VolumeFieldResidencyCache,
  selectVolumeFieldLod,
  type VolumeFieldLodRequest,
  type VolumeFieldLodSelection
} from '../../planetary-simulation/volume-field-residency.ts';
import type { CloudLayer } from './cloud-system.ts';
import { WebGPUVolumeBrickCache } from '../webgpu/webgpu-volume-brick-cache.ts';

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

/**
 * Conservative segment-vs-brick-AABB test for a radial atmospheric column.
 * Brick bounds cover sample coordinates [0, dimensions - 1], including halo samples.
 */
function brickIntersectsAtmosphereColumn(
  brick: VolumeFieldBrick,
  request: AtmosphereVolumeColumnRequest,
  radial: VolumeFieldVec3
): boolean {
  if (request.altitudesM.length === 0) return false;
  const maxAltitudeM = Math.max(0, ...request.altitudesM);
  let tMin = 0;
  let tMax = maxAltitudeM;
  for (let axis = 0; axis < 3; axis++) {
    const start = request.surfacePositionM[axis];
    const direction = radial[axis];
    const brickMin = brick.originM[axis];
    const brickMax = brickMin + brick.spacingM[axis] * (brick.dimensions[axis] - 1);
    if (Math.abs(direction) < 1e-12) {
      if (start < brickMin || start > brickMax) return false;
      continue;
    }
    let near = (brickMin - start) / direction;
    let far = (brickMax - start) / direction;
    if (near > far) [near, far] = [far, near];
    tMin = Math.max(tMin, near);
    tMax = Math.min(tMax, far);
    if (tMin > tMax) return false;
  }
  return tMax >= 0 && tMin <= maxAltitudeM;
}

function channelById(catalog: VolumeMaterialCatalog, id: string | undefined): VolumeMaterialChannel | null {
  return id ? catalog.channels.find(channel => channel.id === id) ?? null : null;
}

function sampleRole(
  catalog: VolumeMaterialCatalog,
  channel: VolumeMaterialChannel | null,
  bricksByField: ReadonlyMap<string, readonly VolumeFieldBrick[]>,
  positionM: VolumeFieldVec3,
  role: VolumeMaterialChannel['role'],
  domain: VolumeMaterialChannel['domain']
): number | null {
  if (!channel) return null;
  if (channel.role !== role || channel.domain !== domain) {
    throw new TypeError(`Atmosphere volume channel "${channel.id}" must use role ${role} in domain ${domain}.`);
  }
  for (const brick of bricksByField.get(channel.fieldId) ?? []) {
    const value = sampleVolumeMaterialChannel(catalog, channel.id, brick, positionM);
    if (value !== null) return value;
  }
  return null;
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
  const bricksByField = new Map<string, VolumeFieldBrick[]>();
  for (const brick of bricks) {
    if (
      brick.bodyId !== request.bodyId ||
      brick.revision !== catalog.revision ||
      !brickIntersectsAtmosphereColumn(brick, request, radial)
    ) continue;
    const group = bricksByField.get(brick.fieldId) ?? [];
    group.push(brick);
    bricksByField.set(brick.fieldId, group);
  }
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
      densityKgM3: sampleRole(catalog, density, bricksByField, position, 'density', 'atmosphere'),
      temperatureK: sampleRole(catalog, temperature, bricksByField, position, 'temperature', 'atmosphere'),
      composition: sampleRole(catalog, composition, bricksByField, position, 'composition', 'atmosphere'),
      cloudDensityKgM3: sampleRole(catalog, cloudDensity, bricksByField, position, 'density', 'cloud')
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


export interface ResidentAtmosphereColumnResult {
  readonly samples: readonly AtmosphereVolumeSample[];
  readonly lod: VolumeFieldLodSelection;
  readonly residency: {
    readonly cachedBricks: number;
    readonly pinnedBricks: number;
    readonly bypassedBricks: number;
  };
}

/**
 * Atmosphere sampling path backed by the shared sparse-brick cache.
 * The LOD stride reduces column sample count; missing bricks remain null and are never synthesized.
 */
export function sampleAtmosphereVolumeColumnResident(
  catalog: VolumeMaterialCatalog,
  sourceBricks: readonly VolumeFieldBrick[],
  request: AtmosphereVolumeColumnRequest,
  cache: VolumeFieldResidencyCache,
  lodRequest: VolumeFieldLodRequest
): ResidentAtmosphereColumnResult {
  const lod = selectVolumeFieldLod(lodRequest);
  if (!lod.visible) {
    return {
      samples: [],
      lod,
      residency: { cachedBricks: 0, pinnedBricks: 0, bypassedBricks: 0 }
    };
  }

  const channelIds = [
    request.channels.density, request.channels.temperature,
    request.channels.composition, request.channels.cloudDensity
  ].filter((id): id is string => Boolean(id));
  const fieldIds = new Set(catalog.channels
    .filter(channel => channelIds.includes(channel.id))
    .map(channel => channel.fieldId));
  const radial = normalized(request.radialDirection);
  const candidates = sourceBricks.filter(brick =>
    brick.bodyId === request.bodyId &&
    brick.revision === catalog.revision &&
    fieldIds.has(brick.fieldId) &&
    brickIntersectsAtmosphereColumn(brick, request, radial)
  );

  const activeBricks: VolumeFieldBrick[] = [];
  const pinnedKeys: string[] = [];
  const visited = new Set<string>();
  let cachedBricks = 0;
  let bypassedBricks = 0;

  for (const source of candidates) {
    if (visited.has(source.key)) continue;
    visited.add(source.key);

    let resident = cache.get(source.key);
    if (!resident || resident.revision !== catalog.revision) {
      if (!cache.put(source)) {
        activeBricks.push(source);
        bypassedBricks++;
        continue;
      }
      resident = cache.get(source.key);
    }

    if (resident && cache.pin(resident.key)) {
      activeBricks.push(resident);
      pinnedKeys.push(resident.key);
      cachedBricks++;
    } else {
      activeBricks.push(source);
      bypassedBricks++;
    }
  }

  const lastIndex = request.altitudesM.length - 1;
  const selectedAltitudes = request.altitudesM.filter((_, index) =>
    index % lod.sampleStride === 0 || index === lastIndex
  );

  try {
    const samples = sampleAtmosphereVolumeColumn(catalog, activeBricks, {
      ...request,
      altitudesM: selectedAltitudes
    });
    return {
      samples,
      lod,
      residency: {
        cachedBricks,
        pinnedBricks: pinnedKeys.length,
        bypassedBricks
      }
    };
  } finally {
    for (const key of pinnedKeys) cache.unpin(key);
  }
}


export interface GpuAtmosphereBrickView {
  readonly key: string;
  readonly fieldId: string;
  readonly view: any;
  readonly originM: VolumeFieldVec3;
  readonly spacingM: VolumeFieldVec3;
  readonly dimensions: readonly [number, number, number];
}

export interface GpuAtmosphereColumnLease {
  readonly lod: VolumeFieldLodSelection;
  readonly views: readonly GpuAtmosphereBrickView[];
  readonly residency: {
    readonly uploadedBricks: number;
    readonly reusedBricks: number;
    readonly bypassedBricks: number;
  };
  /** Keeps textures pinned while the caller builds/submits GPU work using these views. */
  release(): void;
}

/**
 * Prepares only the atmosphere fields needed by a visible column for GPU binding.
 * The returned lease pins every exposed texture until release(); callers must release it
 * after command submission. This does not allocate dense volume grids or fabricate gaps.
 */
export function prepareAtmosphereVolumeGpuColumn(
  catalog: VolumeMaterialCatalog,
  sourceBricks: readonly VolumeFieldBrick[],
  request: AtmosphereVolumeColumnRequest,
  cache: WebGPUVolumeBrickCache,
  lodRequest: VolumeFieldLodRequest
): GpuAtmosphereColumnLease {
  if (catalog.bodyId !== request.bodyId) {
    throw new TypeError('Atmosphere volume catalogue body does not match the GPU request.');
  }
  const lod = selectVolumeFieldLod(lodRequest);
  const emptyLease = (): GpuAtmosphereColumnLease => ({
    lod,
    views: [],
    residency: { uploadedBricks: 0, reusedBricks: 0, bypassedBricks: 0 },
    release() {}
  });
  if (!lod.visible) return emptyLease();
  if (request.altitudesM.length === 0) return emptyLease();

  const channelIds = [
    request.channels.density, request.channels.temperature,
    request.channels.composition, request.channels.cloudDensity
  ].filter((id): id is string => Boolean(id));
  const fieldIds = new Set(catalog.channels
    .filter(channel => channelIds.includes(channel.id))
    .map(channel => channel.fieldId));
  const radial = normalized(request.radialDirection);
  const candidates = sourceBricks.filter(brick =>
    brick.bodyId === request.bodyId &&
    brick.revision === catalog.revision &&
    fieldIds.has(brick.fieldId) &&
    brickIntersectsAtmosphereColumn(brick, request, radial)
  );
  const views: GpuAtmosphereBrickView[] = [];
  const pinnedKeys: string[] = [];
  let uploadedBricks = 0;
  let reusedBricks = 0;
  let bypassedBricks = 0;
  const visited = new Set<string>();

  try {
    for (const brick of candidates) {
      if (visited.has(brick.key)) continue;
      visited.add(brick.key);
      const alreadyResident = cache.hasRevision(brick.key, catalog.revision);
      if (!alreadyResident && !cache.upload(brick)) {
        bypassedBricks++;
        continue;
      }
      if (alreadyResident) reusedBricks++;
      else uploadedBricks++;

      if (!cache.pin(brick.key)) {
        bypassedBricks++;
        continue;
      }
      pinnedKeys.push(brick.key);
      const view = cache.getView(brick.key);
      if (!view) {
        cache.unpin(brick.key);
        pinnedKeys.pop();
        bypassedBricks++;
        continue;
      }
      views.push({ key: brick.key, fieldId: brick.fieldId, view, originM: brick.originM, spacingM: brick.spacingM, dimensions: brick.dimensions });
    }
  } catch (error) {
    for (const key of pinnedKeys) cache.unpin(key);
    throw error;
  }

  let released = false;
  return {
    lod,
    views,
    residency: { uploadedBricks, reusedBricks, bypassedBricks },
    release() {
      if (released) return;
      released = true;
      for (const key of pinnedKeys) cache.unpin(key);
    }
  };
}
