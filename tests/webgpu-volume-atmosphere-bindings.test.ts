import test from 'node:test';
import assert from 'node:assert/strict';
import { createVolumeMaterialCatalog } from '../src/planetary-simulation/volume-materials.ts';
import { createVolumeAtmosphereBindGroup, createVolumeAtmosphereBindGroupLayout, createVolumeAtmosphereEffectShader, VOLUME_ATMOSPHERE_WGSL } from '../src/rendering/webgpu/volume-atmosphere-bindings.ts';

test('volume atmosphere WGSL binds four 3D scalar channels and samples only inside brick bounds', () => {
  assert.match(VOLUME_ATMOSPHERE_WGSL, /@group\(1\) @binding\(0\) var volumeDensity: texture_3d<f32>/);
  assert.match(VOLUME_ATMOSPHERE_WGSL, /textureLoad\(volumeCloudDensity, coordinate \+ vec3<i32>\(i32\(transform.dimensions.w\), 0, 0\), 0\)/);
  assert.match(VOLUME_ATMOSPHERE_WGSL, /MAX_VOLUME_BRICKS_PER_CHANNEL: u32 = 8u/);
  assert.match(VOLUME_ATMOSPHERE_WGSL, /volumeAtmosphere.transforms\[24u \+ i\]/);
  assert.match(VOLUME_ATMOSPHERE_WGSL, /volumeBrickContains/);
  assert.match(VOLUME_ATMOSPHERE_WGSL, /sampleVolumeAtmosphere/);
});

test('volume atmosphere bind group maps channel fields to leased 3D views and owns its transform buffer', () => {
  const catalog = createVolumeMaterialCatalog('earth', 2, [
    { id: 'rho', fieldId: 'air', domain: 'atmosphere', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 2 },
    { id: 'temp', fieldId: 'temperature', domain: 'atmosphere', quantity: 'temperature', unit: 'K', role: 'temperature', minimum: 100, maximum: 400 },
    { id: 'mix', fieldId: 'mix', domain: 'atmosphere', quantity: 'composition', unit: '1', role: 'composition', minimum: 0, maximum: 1 },
    { id: 'cloud', fieldId: 'cloud', domain: 'cloud', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 1 }
  ]);
  const views = ['air', 'temperature', 'mix', 'cloud'].map((fieldId, index) => ({
    key: fieldId, fieldId, view: { fieldId }, originM: [index, 2, 3] as const,
    spacingM: [1, 2, 3] as const, dimensions: [4, 5, 6] as const
  }));
  const lease = { views, lod: { visible: true, level: 2, sampleStride: 4 }, residency: { uploadedBricks: 4, reusedBricks: 0, bypassedBricks: 0 }, release() {} } as any;
  const writes: any[] = [];
  const device = {
    createBindGroupLayout: (descriptor: any) => descriptor,
    createBuffer: (descriptor: any) => ({ descriptor, destroyed: false, destroy() { this.destroyed = true; } }),
    queue: { writeBuffer: (...args: any[]) => writes.push(args) },
    createBindGroup: (descriptor: any) => descriptor
  };
  const layout = createVolumeAtmosphereBindGroupLayout(device);
  assert.equal(layout.entries.length, 5);
  const zeroView = { zero: true };
  const bindings = createVolumeAtmosphereBindGroup(device, layout, lease, catalog, {
    density: 'rho', temperature: 'temp', composition: 'mix', cloudDensity: 'cloud'
  }, zeroView);
  assert.equal(bindings.bindGroup.entries.length, 5);
  assert.deepEqual(bindings.bindGroup.entries.slice(0, 4).map(entry => entry.resource.fieldId), ['air', 'temperature', 'mix', 'cloud']);
  assert.equal(writes.length, 1);
  assert.equal(new Float32Array(writes[0][2])[0], 0);
  assert.equal(new Float32Array(writes[0][2])[7], 4);
  assert.equal(new Uint32Array(writes[0][2])[8], 4);
  const dimensions = new Uint32Array(writes[0][2]);
  assert.equal(dimensions[8], 4);
  assert.equal(dimensions[104], 4);
  assert.equal(dimensions[200], 4);
  assert.equal(dimensions[296], 4);
  bindings.dispose();
  bindings.dispose();
  assert.equal(bindings.transformBuffer.destroyed, true);
});

test('volume atmosphere binding maps packed atlas entries to bounded per-channel WGSL transforms', () => {
  const catalog = createVolumeMaterialCatalog('earth', 4, [
    { id: 'rho', fieldId: 'air', domain: 'atmosphere', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 2 }
  ]);
  const lease = {
    views: [],
    atlases: [{
      fieldId: 'air',
      view: { atlas: 'air' },
      entries: [
        { atlasOffsetX: 0, originM: [0, 0, 0], spacingM: [10, 10, 10], dimensions: [2, 2, 2] },
        { atlasOffsetX: 2, originM: [20, 0, 0], spacingM: [10, 10, 10], dimensions: [2, 2, 2] }
      ]
    }],
    lod: { visible: true, level: 1, sampleStride: 2 },
    residency: { uploadedBricks: 0, reusedBricks: 0, bypassedBricks: 0 },
    release() {}
  } as any;
  const writes: any[] = [];
  const device = {
    createBuffer: (descriptor: any) => ({ descriptor, destroy() {} }),
    queue: { writeBuffer: (...args: any[]) => writes.push(args) },
    createBindGroup: (descriptor: any) => descriptor
  };
  const result = createVolumeAtmosphereBindGroup(device, {}, lease, catalog, { density: 'rho' }, { zero: true });
  assert.equal(result.bindGroup.entries[0].resource.atlas, 'air');
  const data = writes[0][2] as ArrayBuffer;
  const floats = new Float32Array(data);
  const uints = new Uint32Array(data);
  assert.deepEqual(Array.from(floats.slice(0, 4)), [0, 0, 0, 2]);
  assert.deepEqual(Array.from(floats.slice(4, 8)), [10, 10, 10, 2]);
  assert.deepEqual(Array.from(uints.slice(8, 12)), [2, 2, 2, 0]);
  assert.deepEqual(Array.from(floats.slice(12, 16)), [20, 0, 0, 2]);
  assert.deepEqual(Array.from(uints.slice(20, 24)), [2, 2, 2, 2]);
  assert.equal(data.byteLength, 1536);
  result.dispose();
});

test('volume atmosphere binding rejects multiple bricks for one channel instead of silently dropping coverage', () => {
  const catalog = createVolumeMaterialCatalog('earth', 1, [
    { id: 'rho', fieldId: 'air', domain: 'atmosphere', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 2 }
  ]);
  const view = { key: 'air-0', fieldId: 'air', view: { fieldId: 'air-0' }, originM: [0,0,0], spacingM: [1,1,1], dimensions: [2,2,2] };
  const lease = {
    lod: { visible: true, level: 0, sampleStride: 1 },
    views: [view, { ...view, key: 'air-1', view: { fieldId: 'air-1' }, originM: [2,0,0] }],
    release() {}
  } as any;
  let allocated = false;
  const device = {
    createBuffer() { allocated = true; throw new Error('must reject before GPU allocation'); }
  };
  assert.throws(
    () => createVolumeAtmosphereBindGroup(device, {}, lease, catalog, { density: 'rho' }, {}),
    /multiple bricks but no packed GPU atlas/
  );
  assert.equal(allocated, false);
});

test('missing volume channels use the explicit zero 3D view rather than inventing data', () => {
  const catalog = createVolumeMaterialCatalog('earth', 1, [
    { id: 'rho', fieldId: 'air', domain: 'atmosphere', quantity: 'density', unit: 'kg/m3', role: 'density', minimum: 0, maximum: 2 }
  ]);
  const lease = { lod: { visible: true, level: 0, sampleStride: 1 }, views: [{ key: 'air', fieldId: 'air', view: { fieldId: 'air' }, originM: [0,0,0], spacingM: [1,1,1], dimensions: [2,2,2] }], release() {} } as any;
  const device = {
    createBuffer: (descriptor: any) => ({ descriptor, destroy() {} }),
    queue: { writeBuffer() {} },
    createBindGroup: (descriptor: any) => descriptor
  };
  const zeroView = { zero: true };
  const result = createVolumeAtmosphereBindGroup(device, {}, lease, catalog, { density: 'rho' }, zeroView);
  assert.equal(result.bindGroup.entries[0].resource.fieldId, 'air');
  assert.ok(result.bindGroup.entries.slice(1, 4).every(entry => entry.resource === zeroView));
  result.dispose();
});

test('active atmosphere shader samples sparse density and cloud fields with procedural fallback', () => {
  const source = [
    '    let densityR = atmosphereDensity(altitude, rayleighScale);',
    '    let densityM = atmosphereDensity(altitude, mieScale);',
    '    viewDepthR += densityR * stepLength / planetRadius;',
    '    var density = cloudField(radialDirection, drift, verticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition);',
    '  let samples = u32(clamp(body.surfaceParams.w, 2.0, 16.0));',
    '  let sampleCount = u32(clamp(3.0 + detailLevel * 1.5, 4.0, 12.0));'
  ].join('\n');
  const shader = createVolumeAtmosphereEffectShader(source);
  assert.ok(shader.includes('@group(1) @binding(3) var volumeCloudDensity'));
  assert.ok(shader.includes('volumeBrickAvailable(volumeAtmosphere.transforms[0])'));
  assert.ok(shader.includes('volumeBrickAvailable(volumeAtmosphere.transforms[3])'));
  assert.ok(shader.includes('cloudField(radialDirection'));
  assert.match(shader, /let densityM = atmosphereDensity\(altitude, mieScale\) \* select\([^\n]+\);\n    viewDepthR \+=/);
  assert.ok(shader.includes('149597870700.0'));
  assert.ok(shader.includes('sqrt(volumeSampleStride)'));
  assert.ok(shader.includes('sqrt(cloudSampleStride)'));
});

test('active WebGPU shader keeps every volume-injection anchor in sync', async () => {
  const fs = await import('node:fs/promises');
  const atmosphere = await fs.readFile(new URL('../src/rendering/webgpu/atmosphere-scattering.ts', import.meta.url), 'utf8');
  const backend = await fs.readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  assert.ok(atmosphere.includes('let densityR = atmosphereDensity(altitude, rayleighScale);'));
  assert.ok(atmosphere.includes('let densityM = atmosphereDensity(altitude, mieScale);'));
  assert.ok(atmosphere.includes('let samples = u32(clamp(body.surfaceParams.w, 2.0, 16.0));'));
  assert.ok(backend.includes('let sampleCount = u32(clamp(3.0 + detailLevel * 1.5, 4.0, 12.0));'));
  assert.ok(backend.includes('var density = cloudField(radialDirection, drift, verticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition);'));
});
