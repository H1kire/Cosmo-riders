import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolidVolumePatch } from '../src/planetary-simulation/solid-volume-generator.ts';
import { prepareSolidVolumeGpuPatch } from '../src/rendering/webgpu/solid-volume-gpu-bridge.ts';
import { WebGPUVolumeBrickCache } from '../src/rendering/webgpu/webgpu-volume-brick-cache.ts';
import type { SurfaceProfile } from '../src/rendering/geodesic/surface-profile-types.ts';

const profile: SurfaceProfile = {
  bodyId: 'earth', seed: 42, kind: 'oceanic', massKg: 5.9722e24,
  meanRadiusM: 6_371_000, gravityMS2: 9.81, temperatureK: 288, pressurePa: 101325,
  waterFraction: .71, iceFraction: .025, ironFraction: .32, silicateFraction: .62,
  volatileFraction: .03, sulfurFraction: .01, tectonicActivity: .8, volcanicActivity: .32,
  erosion: .78, age: .18, lifeEnabled: true, rotationPeriodSeconds: 86400, algorithmVersion: 1
};

function fakeDevice() {
  const textures: any[] = [];
  return {
    textures,
    limits: { maxTextureDimension3D: 256 },
    createTexture() {
      const texture = {
        destroyed: false,
        writes: 0,
        createView() { return { texture }; },
        destroy() { this.destroyed = true; }
      };
      textures.push(texture);
      return texture;
    },
    queue: { writeTexture({ texture }: any) { texture.writes++; } }
  };
}

test('solid XYZ patch uploads all material fields as pinned WebGPU 3D textures', () => {
  const device = fakeDevice();
  const cache = new WebGPUVolumeBrickCache(device, 2 * 1024 * 1024);
  const patch = createSolidVolumePatch({
    profile, centerM: [6_370_000, 0, 0], spacingM: 1000, revision: 3, dimensions: 8
  });
  const lease = prepareSolidVolumeGpuPatch(cache, patch);
  assert.ok(lease);
  assert.equal(lease!.views.length, 7);
  assert.equal(lease!.views[5].fieldId, patch.bricks[5].fieldId);
  assert.equal(cache.diagnostics.residentBricks, 7);
  assert.equal(cache.diagnostics.pinnedBricks, 7);
  assert.ok(device.textures.every(texture => texture.writes === 1 && !texture.destroyed));

  // A second frame reuses the same immutable revision: it must pin resident
  // textures, not upload all seven 3D fields again.
  const secondLease = prepareSolidVolumeGpuPatch(cache, patch);
  assert.ok(secondLease);
  assert.equal(cache.diagnostics.uploads, 7);
  // Seven cache hits on the second upload pass plus fourteen view lookups across both leases.
  assert.equal(cache.diagnostics.hits, 21);
  assert.ok(device.textures.every(texture => texture.writes === 1 && !texture.destroyed));

  lease!.release();
  lease!.release();
  secondLease!.release();
  assert.equal(cache.diagnostics.pinnedBricks, 0);
  cache.dispose();
  assert.ok(device.textures.every(texture => texture.destroyed));
});

test('solid GPU bridge does not expose an incomplete field set when the cache budget is insufficient', () => {
  const device = fakeDevice();
  const cache = new WebGPUVolumeBrickCache(device, 64);
  const patch = createSolidVolumePatch({
    profile, centerM: [6_370_000, 0, 0], spacingM: 1000, revision: 1, dimensions: 8
  });
  assert.equal(prepareSolidVolumeGpuPatch(cache, patch), null);
  assert.equal(cache.diagnostics.pinnedBricks, 0);
  cache.dispose();
});
