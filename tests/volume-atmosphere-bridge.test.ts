import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeFieldBrick } from '../src/planetary-simulation/volume-field.ts';
import { createVolumeMaterialCatalog } from '../src/planetary-simulation/volume-materials.ts';
import { modulateCloudLayerByVolumeDensity, sampleAtmosphereVolumeColumn, sampleAtmosphereVolumeColumnResident } from '../src/rendering/atmosphere/volume-atmosphere-bridge.ts';
import { VolumeFieldResidencyCache } from '../src/planetary-simulation/volume-field-residency.ts';

function fixture() {
  const catalog = createVolumeMaterialCatalog('earth', 3, [
    { id: 'air-density', fieldId: 'air-density', domain: 'atmosphere', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 2 },
    { id: 'air-temperature', fieldId: 'air-temperature', domain: 'atmosphere', quantity: 'temperature', unit: 'K', role: 'temperature', minimum: 100, maximum: 400 },
    { id: 'air-composition', fieldId: 'air-composition', domain: 'atmosphere', quantity: 'composition', unit: '1', role: 'composition', minimum: 0, maximum: 1 },
    { id: 'cloud-density', fieldId: 'cloud-density', domain: 'cloud', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 2 }
  ]);
  const makeBrick = (fieldId: string, domain: 'atmosphere' | 'cloud', quantity: 'density' | 'temperature' | 'composition', unit: 'kg/m3' | 'K' | '1', value: number) =>
    createVolumeFieldBrick({
      bodyId: 'earth', fieldId, domain, quantity, unit, revision: 3, brickCoord: [0, 0, 0],
      originM: [0, 0, 0], spacingM: [1, 1, 1], dimensions: [3, 3, 3], values: new Float32Array(27).fill(value)
    });
  return {
    catalog,
    bricks: [
      makeBrick('air-density', 'atmosphere', 'density', 'kg/m3', 1.2),
      makeBrick('air-temperature', 'atmosphere', 'temperature', 'K', 288),
      makeBrick('air-composition', 'atmosphere', 'composition', '1', .78),
      makeBrick('cloud-density', 'cloud', 'density', 'kg/m3', .6)
    ]
  };
}

test('XYZ atmosphere columns sample density, temperature and composition at SI altitudes', () => {
  const { catalog, bricks } = fixture();
  const samples = sampleAtmosphereVolumeColumn(catalog, bricks, {
    bodyId: 'earth', surfacePositionM: [0, 0, 0], radialDirection: [0, 0, 5],
    altitudesM: [0, .5, 1], channels: {
      density: 'air-density', temperature: 'air-temperature',
      composition: 'air-composition', cloudDensity: 'cloud-density'
    }
  });
  assert.equal(samples.length, 3);
  assert.ok(Math.abs(samples[1].densityKgM3 - 1.2) < 1e-6);
  assert.ok(Math.abs(samples[1].temperatureK! - 288) < 1e-5);
  assert.ok(Math.abs(samples[1].composition! - .78) < 1e-6);
  assert.ok(Math.abs(samples[1].cloudDensityKgM3! - .6) < 1e-6);
});

test('XYZ atmosphere sampling preserves missing-brick gaps instead of clamping', () => {
  const { catalog, bricks } = fixture();
  const samples = sampleAtmosphereVolumeColumn(catalog, bricks.slice(0, 1), {
    bodyId: 'earth', surfacePositionM: [0, 0, 0], radialDirection: [1, 0, 0],
    altitudesM: [0, 5], channels: { density: 'air-density', temperature: 'air-temperature' }
  });
  assert.ok(Math.abs(samples[0].densityKgM3! - 1.2) < 1e-6);
  assert.equal(samples[0].temperatureK, null);
  assert.equal(samples[1].densityKgM3, null);
});

test('atmosphere column spatially filters distant bricks and rejects diagonal AABB false positives', async () => {
  const { catalog, bricks } = fixture();
  const near = bricks[0];
  const far = createVolumeFieldBrick({
    ...near, brickCoord: [100, 0, 0], originM: [100, 0, 0]
  });
  const request = {
    bodyId: 'earth',
    surfacePositionM: [0, 0, 0] as const,
    radialDirection: [1, 0, 0] as const,
    altitudesM: [0, 1, 2],
    channels: { density: 'air-density' }
  };

  const direct = sampleAtmosphereVolumeColumn(catalog, [far], request);
  assert.deepEqual(direct.map(sample => sample.densityKgM3), [null, null, null]);

  const residentCache = new VolumeFieldResidencyCache(1024);
  const resident = sampleAtmosphereVolumeColumnResident(
    catalog, [near, far], request, residentCache,
    { ...farLodRequest, cameraDistanceM: 1_100_000 }
  );
  assert.equal(resident.residency.cachedBricks, 1);
  assert.equal(resident.residency.bypassedBricks, 0);
  assert.ok(Math.abs(resident.samples[0].densityKgM3! - 1.2) < 1e-6);
  assert.equal(residentCache.residentBricks, 1);

  const diagonalFalsePositive = createVolumeFieldBrick({
    ...near, brickCoord: [0, 9, 0], originM: [0, 9, 0]
  });
  const diagonal = sampleAtmosphereVolumeColumn(catalog, [diagonalFalsePositive], {
    ...request, radialDirection: [1, 1, 0], altitudesM: [10]
  });
  assert.equal(diagonal[0].densityKgM3, null);

  const { WebGPUVolumeBrickCache } = await import('../src/rendering/webgpu/webgpu-volume-brick-cache.ts');
  const device = {
    limits: { maxTextureDimension3D: 16 },
    queue: { writeTexture() {} },
    createTexture(descriptor: any) {
      return {
        descriptor, destroy() {},
        createView(options: any) { return { options }; }
      };
    }
  };
  const gpuCache = new WebGPUVolumeBrickCache(device, 4096);
  const { prepareAtmosphereVolumeGpuColumn } = await import('../src/rendering/atmosphere/volume-atmosphere-bridge.ts');
  const lease = prepareAtmosphereVolumeGpuColumn(catalog, [near, far], request, gpuCache, {
    ...farLodRequest, cameraDistanceM: 1_100_000
  });
  assert.equal(lease.views.length, 1);
  assert.equal(lease.residency.uploadedBricks, 1);
  lease.release();
  gpuCache.dispose();
});

test('GPU atmosphere preparation does not upload bricks for an empty altitude request', async () => {
  const { catalog, bricks } = fixture();
  const { WebGPUVolumeBrickCache } = await import('../src/rendering/webgpu/webgpu-volume-brick-cache.ts');
  const device = {
    limits: { maxTextureDimension3D: 16 },
    queue: { writeTexture() {} },
    createTexture() { throw new Error('empty column must not allocate'); }
  };
  const cache = new WebGPUVolumeBrickCache(device, 4096);
  const { prepareAtmosphereVolumeGpuColumn } = await import('../src/rendering/atmosphere/volume-atmosphere-bridge.ts');
  const lease = prepareAtmosphereVolumeGpuColumn(catalog, bricks, {
    bodyId: 'earth', surfacePositionM: [0, 0, 0], radialDirection: [1, 0, 0],
    altitudesM: [], channels: { density: 'air-density' }
  }, cache, { ...farLodRequest, cameraDistanceM: 1_100_000 });
  assert.equal(lease.views.length, 0);
  assert.equal(lease.residency.uploadedBricks, 0);
  assert.equal(cache.residentBricks, 0);
  lease.release();
  cache.dispose();
});

test('cloud density modulates existing layer opacity without changing geometry controls', () => {
  const layer = { id: 'cirrus', altitudeM: 10000, coverage: .5, opacity: .8, wind: [.001, 0] as [number, number], scale: 4, thicknessM: 2000 };
  const result = modulateCloudLayerByVolumeDensity(layer, .5, 1);
  assert.equal(result.opacity, .4);
  assert.equal(result.altitudeM, layer.altitudeM);
  assert.deepEqual(result.wind, layer.wind);
  assert.notEqual(result.wind, layer.wind);
  assert.equal(modulateCloudLayerByVolumeDensity(layer, null, 1).opacity, 0);
  assert.throws(() => modulateCloudLayerByVolumeDensity(layer, 1, 0), RangeError);
});


const farLodRequest = {
  cameraDistanceM: 10_000_000,
  bodyRadiusM: 1_000_000,
  baseVoxelSizeM: 1000,
  viewportHeightPx: 1080,
  verticalFovRadians: Math.PI / 3,
  targetPixelsPerVoxel: 1,
  maxLevel: 6
};

test('resident atmosphere sampling uses shared cache, pins during sampling, and applies distance LOD', () => {
  const { catalog, bricks } = fixture();
  const cache = new VolumeFieldResidencyCache(1024);
  const request = {
    bodyId: 'earth',
    surfacePositionM: [0, 0, 0] as const,
    radialDirection: [1, 0, 0] as const,
    altitudesM: Array.from({ length: 17 }, (_, index) => index),
    channels: {
      density: 'air-density',
      temperature: 'air-temperature',
      composition: 'air-composition',
      cloudDensity: 'cloud-density'
    }
  };

  const result = sampleAtmosphereVolumeColumnResident(catalog, bricks, request, cache, farLodRequest);
  assert.ok(result.lod.sampleStride > 1);
  assert.deepEqual(result.samples.map(sample => sample.altitudeM), [0, 8, 16]);
  assert.equal(result.residency.cachedBricks, 4);
  assert.equal(result.residency.pinnedBricks, 4);
  assert.equal(result.residency.bypassedBricks, 0);
  assert.equal(cache.diagnostics.pinnedBricks, 0);
  assert.equal(cache.residentBricks, 4);

  const repeated = sampleAtmosphereVolumeColumnResident(catalog, bricks, request, cache, farLodRequest);
  assert.equal(repeated.samples.length, 3);
  assert.ok(cache.diagnostics.hits >= 4);
});

test('resident atmosphere sampling bypasses cache safely when its budget cannot admit every brick', () => {
  const { catalog, bricks } = fixture();
  const cache = new VolumeFieldResidencyCache(128);
  const result = sampleAtmosphereVolumeColumnResident(catalog, bricks, {
    bodyId: 'earth',
    surfacePositionM: [0, 0, 0],
    radialDirection: [1, 0, 0],
    altitudesM: [0, 1],
    channels: { density: 'air-density', temperature: 'air-temperature' }
  }, cache, { ...farLodRequest, cameraDistanceM: 1_100_000 });

  assert.equal(result.residency.cachedBricks, 1);
  assert.equal(result.residency.bypassedBricks, 1);
  assert.ok(Math.abs(result.samples[0].densityKgM3! - 1.2) < 1e-6);
  assert.ok(Math.abs(result.samples[0].temperatureK! - 288) < 1e-5);
  assert.equal(cache.diagnostics.pinnedBricks, 0);
});

test('resident atmosphere sampling skips stale revisions and invisible sub-pixel bodies', () => {
  const { catalog, bricks } = fixture();
  const stale = createVolumeFieldBrick({
    ...bricks[0], revision: catalog.revision - 1, brickCoord: [1, 0, 0]
  });
  const cache = new VolumeFieldResidencyCache(1024);
  const request = {
    bodyId: 'earth',
    surfacePositionM: [0, 0, 0] as const,
    radialDirection: [1, 0, 0] as const,
    altitudesM: [0, 1],
    channels: { density: 'air-density' }
  };
  const invisible = sampleAtmosphereVolumeColumnResident(catalog, [stale], request, cache, {
    ...farLodRequest, cameraDistanceM: 1e12
  });
  assert.equal(invisible.samples.length, 0);
  assert.equal(invisible.lod.visible, false);
  assert.equal(cache.residentBricks, 0);

  const staleOnly = sampleAtmosphereVolumeColumnResident(catalog, [stale], request, cache, {
    ...farLodRequest, cameraDistanceM: 1_100_000
  });
  assert.equal(staleOnly.samples[0].densityKgM3, null);
  assert.equal(cache.residentBricks, 0);
});


test('GPU atmosphere preparation uploads only requested current fields and leases pinned views', async () => {
  const { catalog, bricks } = fixture();
  const { WebGPUVolumeBrickCache } = await import('../src/rendering/webgpu/webgpu-volume-brick-cache.ts');
  const textures: any[] = [];
  const device = {
    limits: { maxTextureDimension3D: 16 },
    queue: { writeTexture() {} },
    createTexture(descriptor: any) {
      const texture = {
        descriptor,
        destroyed: false,
        destroy() { this.destroyed = true; },
        createView(options: any) { return { texture, options }; }
      };
      textures.push(texture);
      return texture;
    }
  };
  const cache = new WebGPUVolumeBrickCache(device, 4096);
  const request = {
    bodyId: 'earth',
    surfacePositionM: [0, 0, 0] as const,
    radialDirection: [1, 0, 0] as const,
    altitudesM: [0, 1],
    channels: { density: 'air-density', temperature: 'air-temperature' }
  };
  const { prepareAtmosphereVolumeGpuColumn } = await import('../src/rendering/atmosphere/volume-atmosphere-bridge.ts');
  const lease = prepareAtmosphereVolumeGpuColumn(catalog, bricks, request, cache, {
    ...farLodRequest, cameraDistanceM: 1_100_000
  });
  assert.equal(lease.views.length, 2);
  assert.equal(lease.residency.uploadedBricks, 2);
  assert.equal(lease.residency.reusedBricks, 0);
  assert.equal(lease.residency.bypassedBricks, 0);
  assert.equal(cache.diagnostics.pinnedBricks, 2);
  assert.ok(lease.views.every(item => item.view.options.dimension === '3d'));
  lease.release();
  lease.release();
  assert.equal(cache.diagnostics.pinnedBricks, 0);

  const repeated = prepareAtmosphereVolumeGpuColumn(catalog, bricks, request, cache, {
    ...farLodRequest, cameraDistanceM: 1_100_000
  });
  assert.equal(repeated.residency.uploadedBricks, 0);
  assert.equal(repeated.residency.reusedBricks, 2);
  repeated.release();
  assert.equal(cache.residentBricks, 2);
  assert.equal(textures.length, 2);
  cache.dispose();
});

test('GPU atmosphere preparation skips invisible bodies and safely bypasses over-budget bricks', async () => {
  const { catalog, bricks } = fixture();
  const { WebGPUVolumeBrickCache } = await import('../src/rendering/webgpu/webgpu-volume-brick-cache.ts');
  const device = {
    limits: { maxTextureDimension3D: 16 },
    queue: { writeTexture() {} },
    createTexture() { throw new Error('oversized volume must not allocate'); }
  };
  const cache = new WebGPUVolumeBrickCache(device, 4);
  const request = {
    bodyId: 'earth',
    surfacePositionM: [0, 0, 0] as const,
    radialDirection: [1, 0, 0] as const,
    altitudesM: [0, 1],
    channels: { density: 'air-density' }
  };
  const { prepareAtmosphereVolumeGpuColumn } = await import('../src/rendering/atmosphere/volume-atmosphere-bridge.ts');
  const invisible = prepareAtmosphereVolumeGpuColumn(catalog, bricks, request, cache, {
    ...farLodRequest, cameraDistanceM: 1e12
  });
  assert.equal(invisible.views.length, 0);
  assert.equal(cache.diagnostics.uploadFailures, 0);
  const visible = prepareAtmosphereVolumeGpuColumn(catalog, bricks, request, cache, {
    ...farLodRequest, cameraDistanceM: 1_100_000
  });
  assert.equal(visible.views.length, 0);
  assert.equal(visible.residency.bypassedBricks, 1);
  assert.equal(cache.residentBricks, 0);
  cache.dispose();
});
