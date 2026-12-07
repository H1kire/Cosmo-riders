import type { VolumeMaterialCatalog } from '../../planetary-simulation/volume-materials.ts';
import type { GpuAtmosphereColumnLease } from '../atmosphere/volume-atmosphere-bridge.ts';

export const VOLUME_ATMOSPHERE_WGSL = `
struct VolumeBrickTransform {
  originM: vec4<f32>,
  spacingM: vec4<f32>,
  dimensions: vec4<u32>,
};
struct VolumeAtmosphereParams {
  transforms: array<VolumeBrickTransform, 4>,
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
fn sampleVolumeAtmosphere(positionM: vec3<f32>) -> vec4<f32> {
  let densityCoordinate = volumeBrickCoordinate(positionM, volumeAtmosphere.transforms[0]);
  let temperatureCoordinate = volumeBrickCoordinate(positionM, volumeAtmosphere.transforms[1]);
  let compositionCoordinate = volumeBrickCoordinate(positionM, volumeAtmosphere.transforms[2]);
  let cloudCoordinate = volumeBrickCoordinate(positionM, volumeAtmosphere.transforms[3]);
  var result = vec4<f32>(0.0);
  if (volumeBrickContains(densityCoordinate, volumeAtmosphere.transforms[0])) {
    result.x = textureLoad(volumeDensity, densityCoordinate, 0).r;
  }
  if (volumeBrickContains(temperatureCoordinate, volumeAtmosphere.transforms[1])) {
    result.y = textureLoad(volumeTemperature, temperatureCoordinate, 0).r;
  }
  if (volumeBrickContains(compositionCoordinate, volumeAtmosphere.transforms[2])) {
    result.z = textureLoad(volumeComposition, compositionCoordinate, 0).r;
  }
  if (volumeBrickContains(cloudCoordinate, volumeAtmosphere.transforms[3])) {
    result.w = textureLoad(volumeCloudDensity, cloudCoordinate, 0).r;
  }
  return result;
}
`;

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
    { binding: 4, visibility: 2, buffer: { type: 'uniform', minBindingSize: 192 } }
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
  const selected = ids.map(id => {
    if (!id) return null;
    const channel = catalog.channels.find(item => item.id === id);
    if (!channel) throw new TypeError('Unknown volume atmosphere channel: ' + id);
    return lease.views.find(item => item.fieldId === channel.fieldId) ?? null;
  });
  const transformBufferData = new ArrayBuffer(192);
  const transforms = new Float32Array(transformBufferData);
  const dimensions = new Uint32Array(transformBufferData);
  const entries: any[] = [];
  selected.forEach((item, index) => {
    const view = item?.view ?? zeroTextureView;
    entries.push({ binding: index, resource: view });
    if (item) {
      transforms.set([...item.originM, 0], index * 12);
      transforms.set([...item.spacingM, 0], index * 12 + 4);
      dimensions.set([...item.dimensions, 0], index * 12 + 8);
    }
  });
  const transformBuffer = device.createBuffer({ size: transformBufferData.byteLength, usage: 0x0040 | 0x0008 });
  device.queue.writeBuffer(transformBuffer, 0, transformBufferData);
  entries.push({ binding: 4, resource: { buffer: transformBuffer, offset: 0, size: transforms.byteLength } });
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
