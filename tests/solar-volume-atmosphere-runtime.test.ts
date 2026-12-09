import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Solar3DView forwards optional simulation atmosphere volumes into WebGPU frames', async () => {
  const source = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(source, /export interface Solar3DAtmosphereVolumeSource/);
  assert.match(source, /export type Solar3DAtmosphereVolumeProvider/);
  assert.match(source, /setAtmosphereVolumeProvider\(provider: Solar3DAtmosphereVolumeProvider \| null\)/);
  assert.match(source, /source=volumeProvider\(body,state,\{cameraPosition:eye,timeSeconds\}\)/);
  assert.match(source, /createVolumeAtmosphereBindings\(source\.lease, source\.catalog, source\.channels\)/);
  assert.match(source, /volumeAtmosphere:volumeAtmosphere\.size\?volumeAtmosphere:undefined/);
  assert.match(source, /source\?\.lease\.release\(\)/);
  assert.match(source, /try\s*\{\s*this\.webgpuBackend\.render\([\s\S]*?\}\s*finally\s*\{[\s\S]*?for\(const bindings of volumeAtmosphere\.values\(\)\)bindings\.dispose\(\)/);
});

test('Solar3DView keeps procedural atmosphere path when no volume provider is registered', async () => {
  const source = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(source, /private atmosphereVolumeProvider: Solar3DAtmosphereVolumeProvider \| null = null/);
  assert.match(source, /const volumeProvider = this\.atmosphereVolumeProvider/);
  assert.match(source, /if\(this\.webgpuBackend\.activeMsaaSamples === this\.graphics\.msaaSamples\)/);
  assert.doesNotMatch(source, /if\(volumeProvider && this\.webgpuBackend\.activeMsaaSamples/);
});

test('Solar3DView builds cached body-local atmosphere patches when no external provider is registered', async () => {
  const source = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(source, /createRuntimeAtmosphereVolumeSource\(body:any,radialDirection:readonly number\[\],cameraDistanceM:number,viewportHeightPx:number\)/);
  assert.match(source, /createAtmosphereVolumePatch\(\{profile,clouds,surfacePositionM,revision:1\}\)/);
  assert.match(source, /atmosphereVolumePatchCache\.set\(cacheKey,patch\)/);
  assert.match(source, /while\(this\.atmosphereVolumePatchCache\.size>24\)/);
  assert.match(source, /const localDirection=\[dot\(worldDirection,axis0\),dot\(worldDirection,axis1\),dot\(worldDirection,axis2\)\]/);
  assert.match(source, /this\.createRuntimeAtmosphereVolumeSource\(body,localDirection,Math\.hypot\(\.\.\.worldDirection\)\*AU,h\/dpr\)/);
  assert.match(source, /prepareAtmosphereVolumeColumn\(patch\.catalog,patch\.bricks/);
});

test('WebGPU backend owns bounded GPU residency for runtime atmosphere bricks', async () => {
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  assert.match(source, /new WebGPUVolumeBrickCache\(this\.device, 16 \* 1024 \* 1024\)/);
  assert.match(source, /prepareAtmosphereVolumeGpuColumn\(catalog, bricks, request, this\.volumeBrickCache, lodRequest\)/);
  assert.match(source, /this\.volumeBrickCache\?\.dispose\(\)/);
});
