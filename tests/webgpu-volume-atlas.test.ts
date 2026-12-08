import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { packVolumeBrickAtlas } from '../src/planetary-simulation/volume-brick-atlas.ts';
import { createWebGPUVolumeAtlas } from '../src/rendering/webgpu/webgpu-volume-atlas.ts';

function createAtlas() {
  const bricks = [0, 1].map(coord => createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'air-density', domain: 'atmosphere',
    quantity: 'density', unit: 'kg/m3', revision: 7,
    brickCoord: [coord, 0, 0], originM: [coord * 2, 0, 0],
    spacingM: [1, 1, 1], dimensions: [2, 2, 2],
    values: new Float32Array(8).fill(coord + 1)
  }));
  return packVolumeBrickAtlas(bricks, 16);
}

function mockDevice(overrides: Record<string, unknown> = {}) {
  const writes: any[] = [];
  const textures: any[] = [];
  const device: any = {
    limits: { maxTextureDimension3D: 16 },
    queue: { writeTexture: (...args: any[]) => writes.push(args) },
    createTexture(descriptor: any) {
      const texture = {
        descriptor,
        destroyed: false,
        destroy() { this.destroyed = true; },
        createView(options: any) { return { texture, options }; }
      };
      textures.push(texture);
      return texture;
    },
    ...overrides
  };
  return { device, writes, textures };
}

test('GPU volume atlas uploads packed bricks into one R32Float 3D texture', () => {
  const mock = mockDevice();
  const atlas = createAtlas();
  const resource = createWebGPUVolumeAtlas(mock.device, atlas);

  assert.deepEqual(resource.dimensions, [4, 2, 2]);
  assert.equal(resource.entries.length, 2);
  assert.equal(resource.entries[1].atlasOffsetX, 2);
  assert.equal(resource.bodyId, 'earth');
  assert.equal(resource.fieldId, 'air-density');
  assert.equal(resource.revision, 7);
  assert.equal(resource.texture.descriptor.format, 'r32float');
  assert.equal(resource.texture.descriptor.dimension, '3d');
  assert.deepEqual(resource.texture.descriptor.size, {
    width: 4, height: 2, depthOrArrayLayers: 2
  });
  assert.equal(resource.view.texture, resource.texture);
  assert.deepEqual(mock.writes[0][1], atlas.values);
  assert.deepEqual(mock.writes[0][2], {
    offset: 0, bytesPerRow: 16, rowsPerImage: 2
  });
  assert.equal(resource.byteLength, atlas.values.byteLength);

  resource.dispose();
  resource.dispose();
  assert.equal(resource.texture.destroyed, true);
});

test('GPU volume atlas rejects invalid dimensions and sample counts before allocation', () => {
  const mock = mockDevice();
  const atlas = createAtlas();
  assert.throws(() => createWebGPUVolumeAtlas(mock.device, {
    ...atlas, dimensions: [17, 2, 2]
  } as any), /dimension limit/);
  assert.throws(() => createWebGPUVolumeAtlas(mock.device, {
    ...atlas, values: new Float32Array(1)
  } as any), /sample count/);
  assert.equal(mock.textures.length, 0);
});

test('GPU volume atlas destroys its texture when upload or view creation fails', () => {
  const uploadFailure = mockDevice({
    queue: { writeTexture() { throw new Error('upload failed'); } }
  });
  assert.throws(() => createWebGPUVolumeAtlas(uploadFailure.device, createAtlas()), /upload failed/);
  assert.equal(uploadFailure.textures[0].destroyed, true);

  const viewFailure = mockDevice({
    createTexture(descriptor: any) {
      const texture = {
        descriptor,
        destroyed: false,
        destroy() { this.destroyed = true; },
        createView() { throw new Error('view failed'); }
      };
      viewFailure.textures.push(texture);
      return texture;
    }
  });
  assert.throws(() => createWebGPUVolumeAtlas(viewFailure.device, createAtlas()), /view failed/);
  assert.equal(viewFailure.textures[0].destroyed, true);
});
