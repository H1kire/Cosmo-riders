import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { WebGPUVolumeBrickCache } from '../src/rendering/webgpu/webgpu-volume-brick-cache.ts';

function brick(bodyId: string, fieldId: string, revision = 1, dimensions: readonly [number, number, number] = [2, 2, 2]) {
  const count = dimensions[0] * dimensions[1] * dimensions[2];
  return createVolumeFieldBrick({
    bodyId, fieldId, domain: 'atmosphere', quantity: 'density', unit: 'kg/m3',
    revision, brickCoord: [0, 0, 0], originM: [0, 0, 0], spacingM: [1, 1, 1],
    dimensions, values: new Float32Array(count).fill(1)
  });
}
function mockDevice() {
  const writes: any[] = [];
  const textures: any[] = [];
  return {
    writes, textures,
    device: {
      limits: { maxTextureDimension3D: 16 },
      queue: { writeTexture: (...args: any[]) => writes.push(args) },
      createTexture: (descriptor: any) => {
        const texture = {
          descriptor, destroyed: false,
          destroy() { this.destroyed = true; },
          createView: (options: any) => ({ texture, options })
        };
        textures.push(texture);
        return texture;
      }
    }
  };
}

test('GPU volume cache uploads Float32 XYZ bricks as R32Float 3D textures', () => {
  const mock = mockDevice();
  const cache = new WebGPUVolumeBrickCache(mock.device, 128);
  const source = brick('earth', 'density');
  assert.equal(cache.upload(source), true);
  const view = cache.getView(source.key);
  assert.equal(view.options.dimension, '3d');
  assert.equal(view.texture.descriptor.dimension, '3d');
  assert.equal(view.texture.descriptor.format, 'r32float');
  assert.deepEqual(view.texture.descriptor.size, { width: 2, height: 2, depthOrArrayLayers: 2 });
  assert.equal(mock.writes.length, 1);
  assert.equal(mock.writes[0][1], source.values);
  assert.equal(cache.residentBytes, source.values.byteLength);
});

test('GPU volume cache uses LRU eviction and never evicts pinned textures', () => {
  const mock = mockDevice();
  const cache = new WebGPUVolumeBrickCache(mock.device, 64);
  const a = brick('jupiter', 'a');
  const b = brick('jupiter', 'b');
  const c = brick('jupiter', 'c');
  cache.upload(a); cache.upload(b);
  cache.getView(a.key);
  assert.equal(cache.upload(c), true);
  assert.equal(cache.getView(b.key), null);
  assert.ok(cache.getView(a.key));
  assert.equal(cache.diagnostics.evictions, 1);
  cache.pin(a.key);
  assert.equal(cache.upload(b), true);
  assert.equal(cache.evict(a.key), false);
  assert.equal(cache.diagnostics.pinnedBricks, 1);
  assert.equal(cache.unpin(a.key), true);
});

test('GPU volume cache rejects over-budget or device-limit bricks without changing resident textures', () => {
  const mock = mockDevice();
  const cache = new WebGPUVolumeBrickCache(mock.device, 64);
  const resident = brick('saturn', 'resident');
  cache.upload(resident);
  assert.equal(cache.upload(brick('saturn', 'large', 1, [3, 3, 3])), false);
  assert.ok(cache.getView(resident.key));
  assert.equal(cache.residentBricks, 1);
  assert.equal(cache.diagnostics.uploadFailures, 1);

  const dimensionCache = new WebGPUVolumeBrickCache(mock.device, 1024);
  assert.equal(dimensionCache.upload(brick('saturn', 'too-wide', 1, [18, 2, 2])), false);
  assert.equal(dimensionCache.residentBricks, 0);
  assert.equal(dimensionCache.diagnostics.uploadFailures, 1);
});

test('GPU volume cache keeps the previous resident set when a replacement allocation fails', () => {
  const mock = mockDevice();
  const cache = new WebGPUVolumeBrickCache({
    ...mock.device,
    createTexture(descriptor: any) {
      if (descriptor.label.includes('fail-upload')) throw new Error('simulated allocation failure');
      return mock.device.createTexture(descriptor);
    }
  }, 64);
  const resident = brick('earth', 'resident');
  assert.equal(cache.upload(resident), true);
  const beforeBytes = cache.residentBytes;
  const failed = brick('earth', 'fail-upload');
  assert.equal(cache.upload(failed), false);
  assert.ok(cache.getView(resident.key));
  assert.equal(cache.residentBricks, 1);
  assert.equal(cache.residentBytes, beforeBytes);
  assert.equal(cache.diagnostics.evictions, 0);
  assert.equal(cache.diagnostics.uploadFailures, 1);
  cache.dispose();
});

test('GPU volume cache replaces revisions, invalidates stale body data and disposes textures', () => {
  const mock = mockDevice();
  const cache = new WebGPUVolumeBrickCache(mock.device, 128);
  const old = brick('neptune', 'density', 1);
  cache.upload(old);
  const oldTexture = mock.textures[0];
  const revised = brick('neptune', 'density', 2);
  assert.equal(cache.upload(revised), true);
  assert.equal(oldTexture.destroyed, true);
  cache.upload(brick('uranus', 'density', 1));
  assert.equal(cache.invalidateBodyRevision('neptune', 2), 0);
  assert.equal(cache.invalidateBodyRevision('neptune', 3), 1);
  cache.dispose();
  assert.equal(cache.residentBytes, 0);
  assert.equal(mock.textures.every(texture => texture.destroyed), true);
  assert.throws(() => cache.getView(old.key), /disposed/);
});


test('GPU volume cache rejects mutated samples under an unchanged revision', () => {
  const mock = mockDevice();
  const cache = new WebGPUVolumeBrickCache(mock.device, 128);
  const source = brick('earth', 'mutable-density', 4);
  assert.equal(cache.upload(source), true);
  const residentTexture = mock.textures[0];

  source.values[0] = 99;
  assert.equal(cache.upload(source), false,
    'a changed CPU payload must not silently reuse a stale GPU texture under the same revision');
  assert.equal(cache.diagnostics.uploads, 1);
  assert.equal(cache.diagnostics.uploadFailures, 1);
  assert.equal(cache.residentBricks, 1);
  assert.equal(mock.textures.length, 1);
  assert.equal(residentTexture.destroyed, false);

  const revised = createVolumeFieldBrick({
    bodyId: 'earth', fieldId: 'mutable-density', domain: 'atmosphere',
    quantity: 'density', unit: 'kg/m3', revision: 5,
    brickCoord: [0, 0, 0], originM: [0, 0, 0], spacingM: [1, 1, 1],
    dimensions: [2, 2, 2], values: source.values
  });
  assert.equal(cache.upload(revised), true,
    'advancing the revision permits the updated sample payload to replace the old texture');
  assert.equal(residentTexture.destroyed, true);
  assert.equal(cache.diagnostics.uploads, 2);
  assert.equal(cache.diagnostics.uploadFailures, 1);
  cache.dispose();
});
