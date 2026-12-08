import type { VolumeBrickAtlas } from '../../planetary-simulation/volume-brick-atlas.ts';

const TEXTURE_USAGE = { COPY_DST: 0x0002, TEXTURE_BINDING: 0x0004 };

export interface WebGPUVolumeAtlasResource {
  readonly bodyId: string;
  readonly fieldId: string;
  readonly revision: number;
  readonly dimensions: VolumeBrickAtlas['dimensions'];
  readonly entries: VolumeBrickAtlas['entries'];
  readonly texture: any;
  readonly view: any;
  readonly byteLength: number;
  dispose(): void;
}

/**
 * Uploads a CPU-packed sparse brick atlas as one R32Float 3D texture.
 * Brick transforms and X offsets stay attached to the resource so the shader
 * can address each original brick without losing its physical coordinate frame.
 */
export function createWebGPUVolumeAtlas(
  device: any,
  atlas: VolumeBrickAtlas
): WebGPUVolumeAtlasResource {
  if (!device?.createTexture || !device?.queue?.writeTexture) {
    throw new TypeError('WebGPU volume atlas requires texture allocation and upload support.');
  }
  const [width, height, depth] = atlas.dimensions;
  const maxDimension = Number(device.limits?.maxTextureDimension3D ?? 256);
  if (![width, height, depth].every(value => Number.isSafeInteger(value) && value > 0) ||
      width > maxDimension || height > maxDimension || depth > maxDimension) {
    throw new RangeError('Packed volume atlas exceeds the device 3D texture dimension limit.');
  }
  if (atlas.values.length !== width * height * depth) {
    throw new RangeError('Packed volume atlas sample count does not match its dimensions.');
  }
  if (atlas.entries.length === 0) {
    throw new RangeError('Packed volume atlas must contain at least one brick entry.');
  }

  const texture = device.createTexture({
    label: 'Cosmo-riders volume atlas ' + atlas.bodyId + '/' + atlas.fieldId + '@' + atlas.revision,
    size: { width, height, depthOrArrayLayers: depth },
    dimension: '3d',
    format: 'r32float',
    mipLevelCount: 1,
    sampleCount: 1,
    usage: TEXTURE_USAGE.TEXTURE_BINDING | TEXTURE_USAGE.COPY_DST
  });

  try {
    device.queue.writeTexture(
      { texture },
      atlas.values,
      { offset: 0, bytesPerRow: width * 4, rowsPerImage: height },
      { width, height, depthOrArrayLayers: depth }
    );
    const view = texture.createView({ dimension: '3d' });
    let disposed = false;
    return Object.freeze({
      bodyId: atlas.bodyId,
      fieldId: atlas.fieldId,
      revision: atlas.revision,
      dimensions: atlas.dimensions,
      entries: atlas.entries,
      texture,
      view,
      byteLength: atlas.values.byteLength,
      dispose() {
        if (disposed) return;
        disposed = true;
        texture.destroy?.();
      }
    });
  } catch (error) {
    texture.destroy?.();
    throw error;
  }
}
