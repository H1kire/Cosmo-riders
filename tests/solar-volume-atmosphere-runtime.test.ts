import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Solar3DView forwards optional simulation atmosphere volumes into WebGPU frames', async () => {
  const source = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(source, /export interface Solar3DAtmosphereVolumeSource/);
  assert.match(source, /export type Solar3DAtmosphereVolumeProvider/);
  assert.match(source, /setAtmosphereVolumeProvider\(provider: Solar3DAtmosphereVolumeProvider \| null\)/);
  assert.match(source, /volumeProvider\(body, state, \{ cameraPosition: eye, timeSeconds \}\)/);
  assert.match(source, /createVolumeAtmosphereBindings\(source\.lease, source\.catalog, source\.channels\)/);
  assert.match(source, /volumeAtmosphere:volumeAtmosphere\.size\?volumeAtmosphere:undefined/);
  assert.match(source, /source\?\.lease\.release\(\)/);
  assert.match(source, /try\s*\{\s*this\.webgpuBackend\.render\([\s\S]*?\}\s*finally\s*\{[\s\S]*?for\(const bindings of volumeAtmosphere\.values\(\)\)bindings\.dispose\(\)/);
});

test('Solar3DView keeps procedural atmosphere path when no volume provider is registered', async () => {
  const source = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(source, /private atmosphereVolumeProvider: Solar3DAtmosphereVolumeProvider \| null = null/);
  assert.match(source, /const volumeProvider = this\.atmosphereVolumeProvider/);
  assert.match(source, /volumeProvider && this\.webgpuBackend\.activeMsaaSamples === this\.graphics\.msaaSamples/);
});
