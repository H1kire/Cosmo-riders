import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Solar3DView builds camera-facing solid XYZ patches at chamber-resolving voxel spacing', async () => {
  const [source, generator] = await Promise.all([
    readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/planetary-simulation/solid-volume-generator.ts', import.meta.url), 'utf8')
  ]);
  assert.match(source, /private createRuntimeSolidVolumePatch\\(profile:any,bodyId:string,radialDirection:readonly number\\[\\]\\):SolidVolumePatch\\|null/);
  assert.match(source, /createSolidVolumePatchAnchor\\(bodyId,profile\\.meanRadiusM,radialDirection/);
  assert.match(generator, /const directionQuantum = 256/);
  assert.match(generator, /const spacingM = Math\\.max\\(250, meanRadiusM \\* 0\\.0015\\)/);
  assert.match(generator, /centerM: snappedDirection\\.map/);
  assert.match(generator, /key: bodyId \\+ ':' \\+ quantized\\.join\\(','\\)/);
  assert.match(source, /dimensions:18/);
  assert.match(source, /while\\(this\\.solidVolumePatchCache\\.size>20\\)/);
  assert.match(source, /profile\\.kind==='gas-giant'\\|\\|profile\\.kind==='ice-giant'/);
});

test('camera-facing solid XYZ leases reach the WebGPU frame and are released after rendering', async () => {
  const [solar, surfaceSystem] = await Promise.all([
    readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8')
  ]);
  assert.match(solar, /createRuntimeSolidVolumePatch\(draw\.surfaceProfile,body\.id,localDirection\)/);
  assert.match(solar, /prepareSolidVolumePatch\(patch\)/);
  assert.match(solar, /solidVolumes\.set\(body\.id,lease\)/);
  assert.match(solar, /solidVolumes:solidVolumes\.size\?solidVolumes:undefined/);
  assert.match(solar, /for\(const lease of solidVolumes\.values\(\)\)lease\.release\(\)/);
  assert.match(surfaceSystem, /solidVolume: this\.activeSolidVolume \?\? undefined/);
});
