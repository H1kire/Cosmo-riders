import type { VolumeMaterialCatalog } from '../../planetary-simulation/volume-materials.ts';
import type { GpuAtmosphereColumnLease } from '../atmosphere/volume-atmosphere-bridge.ts';

export const VOLUME_ATMOSPHERE_WGSL = `
const MAX_VOLUME_BRICKS_PER_CHANNEL: u32 = 8u;
struct VolumeBrickTransform {
  originM: vec4<f32>,
  spacingM: vec4<f32>,
  // dimensions.w stores the brick's X offset inside the channel atlas.
  dimensions: vec4<u32>,
};
struct VolumeAtmosphereParams {
  transforms: array<VolumeBrickTransform, 32>,
};
@group(1) @binding(0) var volumeDensity: texture_3d<f32>;
@group(1) @binding(1) var volumeTemperature: texture_3d<f32>;
@group(1) @binding(2) var volumeComposition: texture_3d<f32>;
@group(1) @binding(3) var volumeCloudDensity: texture_3d<f32>;
@group(1) @binding(4) var<uniform> volumeAtmosphere: VolumeAtmosphereParams;

fn volumeBrickCoordinate(positionM: vec3<f32>, transform: VolumeBrickTransform) -> vec3<i32> {
  let spacing = max(transform.spacingM.xyz, vec3<f32>(0.000001));
  return vec3<i32>(floor((positionM - transform.originM.xyz) / spacing + vec3<f32>(0.5)));
}
fn volumeBrickContains(coordinate: vec3<i32>, transform: VolumeBrickTransform) -> bool {
  let dimensions = vec3<i32>(transform.dimensions.xyz);
  return all(coordinate >= vec3<i32>(0)) && all(coordinate < dimensions);
}
fn volumeBrickAvailable(transform: VolumeBrickTransform) -> bool {
  return any(transform.dimensions.xyz > vec3<u32>(0u));
}
fn sampleVolumeDensity(positionM: vec3<f32>) -> f32 {
  for (var i = 0u; i < MAX_VOLUME_BRICKS_PER_CHANNEL; i++) {
    let transform = volumeAtmosphere.transforms[i];
    if (volumeBrickAvailable(transform)) {
      let coordinate = volumeBrickCoordinate(positionM, transform);
      if (volumeBrickContains(coordinate, transform)) {
        return textureLoad(volumeDensity, coordinate + vec3<i32>(i32(transform.dimensions.w), 0, 0), 0).r;
      }
    }
  }
  return 0.0;
}
fn sampleVolumeTemperature(positionM: vec3<f32>) -> f32 {
  for (var i = 0u; i < MAX_VOLUME_BRICKS_PER_CHANNEL; i++) {
    let transform = volumeAtmosphere.transforms[8u + i];
    if (volumeBrickAvailable(transform)) {
      let coordinate = volumeBrickCoordinate(positionM, transform);
      if (volumeBrickContains(coordinate, transform)) {
        return textureLoad(volumeTemperature, coordinate + vec3<i32>(i32(transform.dimensions.w), 0, 0), 0).r;
      }
    }
  }
  return 0.0;
}
fn sampleVolumeComposition(positionM: vec3<f32>) -> f32 {
  for (var i = 0u; i < MAX_VOLUME_BRICKS_PER_CHANNEL; i++) {
    let transform = volumeAtmosphere.transforms[16u + i];
    if (volumeBrickAvailable(transform)) {
      let coordinate = volumeBrickCoordinate(positionM, transform);
      if (volumeBrickContains(coordinate, transform)) {
        return textureLoad(volumeComposition, coordinate + vec3<i32>(i32(transform.dimensions.w), 0, 0), 0).r;
      }
    }
  }
  return 0.0;
}
fn sampleVolumeCloudDensity(positionM: vec3<f32>) -> f32 {
  for (var i = 0u; i < MAX_VOLUME_BRICKS_PER_CHANNEL; i++) {
    let transform = volumeAtmosphere.transforms[24u + i];
    if (volumeBrickAvailable(transform)) {
      let coordinate = volumeBrickCoordinate(positionM, transform);
      if (volumeBrickContains(coordinate, transform)) {
        return textureLoad(volumeCloudDensity, coordinate + vec3<i32>(i32(transform.dimensions.w), 0, 0), 0).r;
      }
    }
  }
  return 0.0;
}
fn sampleVolumeAtmosphere(positionM: vec3<f32>) -> vec4<f32> {
  return vec4<f32>(
    sampleVolumeDensity(positionM),
    sampleVolumeTemperature(positionM),
    sampleVolumeComposition(positionM),
    sampleVolumeCloudDensity(positionM)
  );
}
`;


/** Builds the active atmosphere shader variant without changing the solid-body pipeline. */
export function createVolumeAtmosphereEffectShader(shader: string): string {
  const atmosphereAnchor = '    const densityR = atmosphereDensity(altitude, rayleighScale);\\n    const densityM = atmosphereDensity(altitude, mieScale);';
  const atmosphereReplacement = [
    '    let volumeLocalPositionM = transpose(mat3x3<f32>(normalize(body.model[0].xyz), normalize(body.model[1].xyz), normalize(body.model[2].xyz))) * (samplePosition - center) * 149597870700.0;',
    '    let volumeSample = sampleVolumeAtmosphere(volumeLocalPositionM);',
    '    let hasVolumeDensity = volumeBrickAvailable(volumeAtmosphere.transforms[0]);',
    '    let baseDensityR = atmosphereDensity(altitude, rayleighScale);',
    '    let normalizedVolumeDensity = clamp(volumeSample.x / max(volumeAtmosphere.transforms[0].originM.w, 0.000001), 0.0, 1.0);',
    '    let densityR = select(baseDensityR, normalizedVolumeDensity, hasVolumeDensity);',
    '    let densityM = atmosphereDensity(altitude, mieScale) * select(1.0, normalizedVolumeDensity / max(baseDensityR, 0.000001), hasVolumeDensity)'
  ].join('\\n');
  const atmosphereSamplesAnchor = '  let samples = u32(clamp(body.surfaceParams.w, 2.0, 16.0));';
  const atmosphereSamplesReplacement = [
    '  let volumeSampleStride = max(volumeAtmosphere.transforms[0].spacingM.w, 1.0);',
    '  let samples = u32(clamp(body.surfaceParams.w / sqrt(volumeSampleStride), 2.0, 16.0));'
  ].join('\\n');
  const cloudSamplesAnchor = '  let sampleCount = u32(clamp(3.0 + detailLevel * 1.5, 4.0, 12.0));';
  const cloudSamplesReplacement = [
    '  let cloudSampleStride = max(volumeAtmosphere.transforms[3].spacingM.w, 1.0);',
    '  let sampleCount = u32(clamp((3.0 + detailLevel * 1.5) / sqrt(cloudSampleStride), 4.0, 12.0));'
  ].join('\\n');
  // Keep this anchor synchronized with the active cloud-volume shader. The cloud
  // field now receives vertical profile, distribution and transition parameters.
  const cloudAnchor = '    var density = cloudField(radialDirection, drift, verticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition);';
  const cloudReplacement = [
    '    let volumeLocalPositionM = transpose(mat3x3<f32>(normalize(body.model[0].xyz), normalize(body.model[1].xyz), normalize(body.model[2].xyz))) * (samplePosition - center) * 149597870700.0;',
    '    let volumeSample = sampleVolumeAtmosphere(volumeLocalPositionM);',
    '    var density = cloudField(radialDirection, drift, verticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition);',
    '    if (volumeBrickAvailable(volumeAtmosphere.transforms[3])) { density *= clamp(volumeSample.w / max(volumeAtmosphere.transforms[3].originM.w, 0.000001), 0.0, 1.0); }'
  ].join('\\n');
  if (!shader.includes(atmosphereAnchor) || !shader.includes(cloudAnchor) || !shader.includes(atmosphereSamplesAnchor) || !shader.includes(cloudSamplesAnchor)) throw new Error('Active atmosphere shader anchors were not found.');
  return shader.replace(atmosphereAnchor, atmosphereReplacement).replace(cloudAnchor, cloudReplacement).replace(atmosphereSamplesAnchor, atmosphereSamplesReplacement).replace(cloudSamplesAnchor, cloudSamplesReplacement) + '\\n' + VOLUME_ATMOSPHERE_WGSL;
}

export interface VolumeAtmosphereAtlasBinding {
  readonly fieldId: string;
  readonly view: any;
  readonly entries: readonly {
    readonly atlasOffsetX: number;
    readonly originM: readonly [number, number, number];
    readonly spacingM: readonly [number, number, number];
    readonly dimensions: readonly [number, number, number];
  }[];
}

export interface VolumeAtmosphereGpuBindings {
  readonly bindGroupLayout: any;
  readonly bindGroup: any;
  readonly transformBuffer: any;
  dispose(): void;
}

export function createVolumeAtmosphereBindGroupLayout(device: any): any {
  return device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '3d', multisampled: false } },
    { binding: 1, visibility: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '3d', multisampled: false } },
    { binding: 2, visibility: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '3d', multisampled: false } },
    { binding: 3, visibility: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '3d', multisampled: false } },
    { binding: 4, visibility: 2, buffer: { type: 'uniform', minBindingSize: 1536 } }
  ] });
}

/** Creates group(1) bindings for the WGSL volume sampler. Missing channels use an explicit caller-provided zero texture. */
export function createVolumeAtmosphereBindGroup(
  device: any,
  layout: any,
  lease: GpuAtmosphereColumnLease,
  catalog: VolumeMaterialCatalog,
  channelIds: { density: string; temperature?: string; composition?: string; cloudDensity?: string },
  zeroTextureView: any
): VolumeAtmosphereGpuBindings {
  const ids = [channelIds.density, channelIds.temperature, channelIds.composition, channelIds.cloudDensity];
  const extendedLease = lease as GpuAtmosphereColumnLease & { readonly atlases?: readonly VolumeAtmosphereAtlasBinding[] };
  const transformBufferData = new ArrayBuffer(1536);
  const transforms = new Float32Array(transformBufferData);
  const dimensions = new Uint32Array(transformBufferData);
  const entries: any[] = [];

  ids.forEach((id, channelIndex) => {
    const channel = id ? catalog.channels.find(item => item.id === id) : null;
    if (id && !channel) throw new TypeError('Unknown volume atmosphere channel: ' + id);
    const fieldId = channel?.fieldId;
    const atlas = fieldId ? extendedLease.atlases?.find(item => item.fieldId === fieldId) : null;
    const fieldViews = fieldId ? lease.views.filter(item => item.fieldId === fieldId) : [];
    if (atlas && fieldViews.length) {
      throw new TypeError('Atmosphere field "' + fieldId + '" cannot bind both individual bricks and an atlas.');
    }
    if (atlas) {
      if (atlas.entries.length > 8) throw new RangeError('Atmosphere atlas exceeds eight resident bricks per channel.');
      entries.push({ binding: channelIndex, resource: atlas.view });
      atlas.entries.forEach((item, brickIndex) => {
        const offset = (channelIndex * 8 + brickIndex) * 12;
        transforms.set([...item.originM, channel?.maximum ?? 0], offset);
        transforms.set([...item.spacingM, lease.lod.sampleStride], offset + 4);
        dimensions.set([...item.dimensions, item.atlasOffsetX], offset + 8);
      });
      return;
    }
    if (fieldViews.length > 1) {
      throw new RangeError('Atmosphere field "' + fieldId + '" has multiple bricks but no packed GPU atlas.');
    }
    const item = fieldViews[0] ?? null;
    entries.push({ binding: channelIndex, resource: item?.view ?? zeroTextureView });
    if (item) {
      const offset = channelIndex * 8 * 12;
      transforms.set([...item.originM, channel?.maximum ?? 0], offset);
      transforms.set([...item.spacingM, lease.lod.sampleStride], offset + 4);
      dimensions.set([...item.dimensions, 0], offset + 8);
    }
  });

  const transformBuffer = device.createBuffer({ size: transformBufferData.byteLength, usage: 0x0040 | 0x0008 });
  device.queue.writeBuffer(transformBuffer, 0, transformBufferData);
  entries.push({ binding: 4, resource: { buffer: transformBuffer, offset: 0, size: transformBufferData.byteLength } });
  try {
    const bindGroup = device.createBindGroup({ layout, entries });
    let disposed = false;
    return {
      bindGroupLayout: layout,
      bindGroup,
      transformBuffer,
      dispose() {
        if (disposed) return;
        disposed = true;
        transformBuffer.destroy?.();
      }
    };
  } catch (error) {
    transformBuffer.destroy?.();
    throw error;
  }
}
