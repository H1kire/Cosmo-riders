test('WGSL compilation diagnostics preserve shader identity and source locations', async () => {
  const source = await import('node:fs/promises');
  const backend = await source.readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  assert.match(backend, /async function assertWgslCompiled/);
  for (const shader of ['main shader', 'volume atmosphere shader', 'orbit shader', 'ring shader', 'post-processing shader']) {
    assert.ok(backend.includes(`assertWgslCompiled(`) && backend.includes(shader));
  }
  assert.match(backend, /message\.lineNum/);
  assert.match(backend, /message\.linePos/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSphereGeometry, summarizeFrameTimes, isSolidSurfaceBody } from '../src/rendering/webgpu/webgpu-backend.ts';
import { resolveMsaaSamples, resolveRenderScale, createGraphicsSettings } from '../src/rendering/quality/quality-settings.ts';

test('WebGPU sphere source creates indexed unit-sphere geometry', () => {
  const geometry = createSphereGeometry(10, 14);
  assert.equal(geometry.positions.length, (10 + 1) * (14 + 1) * 3);
  assert.equal(geometry.normals.length, geometry.positions.length);
  assert.equal(geometry.indices.length, 10 * 14 * 6);
  assert.ok(geometry.indices.every(index => index < (10 + 1) * (14 + 1)));
  for (let offset = 0; offset < geometry.positions.length; offset += 3) {
    const length = Math.hypot(
      geometry.positions[offset],
      geometry.positions[offset + 1],
      geometry.positions[offset + 2]
    );
    assert.ok(Math.abs(length - 1) < 1e-6);
  }
});

test('WebGPU sphere topology supports the current highest CPU mesh size', () => {
  const geometry = createSphereGeometry(128, 192);
  assert.equal(geometry.indices.length, 128 * 192 * 6);
  assert.ok(geometry.indices.length > 0);
  assert.ok(geometry.indices.every(index => index <= 65535));
});

test('Solar3DView submits real body transforms and orbit paths to the native WebGPU backend', async () => {
  const { readFile } = await import('node:fs/promises');
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  assert.match(solar, /new WebGPUBackend\(canvas\)/);
  assert.match(solar, /canvas\.classList\.add\('solar-webgpu-canvas'\)/);
  assert.match(solar, /pointerEvents:'auto'/);
  assert.doesNotMatch(solar, /getContext\('webgl2'\)/);
  assert.doesNotMatch(solar, /this\.canvas\.style\.opacity='0'/);
  assert.doesNotMatch(solar, /GeodesicPlanetRenderer/);
  assert.doesNotMatch(solar, /g\.drawElements|g\.useProgram/);
  assert.match(solar, /webgpuBodies\.push\(\{id:body\.id,model/);
  assert.match(solar, /webgpuOrbits\.push\(\{id:body\.id,points:ribbon/);
  assert.match(solar, /webgpuBackend\.render\(\{viewProjection:vp,bodies:webgpuBodies,solidVolumes:solidVolumes\.size\?solidVolumes:undefined,volumeAtmosphere:volumeAtmosphere\.size\?volumeAtmosphere:undefined,focusedBodyId:this\.focusId,orbits:this\.webgpuOrbits/);
  assert.match(backend, /requestAdapter/);
  assert.match(backend, /requestDevice/);
  assert.match(backend, /getContext\('webgpu'\)/);
  assert.match(backend, /createRenderPipelineAsync/);
  assert.match(backend, /fn noise3\(/);
  assert.match(backend, /fn fbm3\(/);
  assert.match(backend, /baseField \* 0\.7 \+ ridges \* 0\.3/);
  assert.doesNotMatch(backend, /, field \* 0\.7 \+ ridges \* 0\.3/);
  assert.match(backend, /const RING_SHADER/);
  assert.match(backend, /ringPipeline/);
  assert.match(solar, /this\.webgpuRings\.push/);
  assert.match(backend, /smoothstep\(0\.455, 0\.545, field\)/);
  // Distant fallback spheres must retain readable continent-scale albedo while VT pages stream.
  assert.match(backend, /let detailScale = max\(0\.85, body\.lighting\.w\);/);
  assert.match(solar, /waterFraction:surfaceProfile\.waterFraction/);
  assert.match(backend, /depth24plus/);
  assert.match(backend, /const levels: Array<\[number, number\]> = \[\[10, 14\], \[22, 30\], \[44, 60\], \[128, 192\]\]/);
  assert.match(backend, /drawBodySphere\(createSurfaceCoverageModel\(body\.model,body\.surfaceProfile!\),!body\.star\)/);
  assert.match(backend, /this\.geodesicSystem\?\.drawBody\(/);
  assert.match(backend, /drawBodySphere\(body\.model\);\s*metrics\.proceduralSurfaceBodies\+\+;/);
  assert.match(solar, /geodesicSettings:this\.graphics\.geodesic/);
  assert.match(solar, /geodesicTargetErrorPx:/);
  assert.match(solar, /geodesicTargetErrorPx:/);
  assert.match(backend, /WebGPUGeodesicSurfaceSystem/);
  assert.match(backend, /depthWriteEnabled: true, depthCompare: 'less'/);
  assert.match(backend, /body\.lod/);
  assert.match(solar, /lod:level/);
  assert.match(backend, /device\.lost/);
  assert.match(backend, /pass\.draw\(resources\.count\)/);
});

test('graphics presets provide bounded render and quality defaults', () => {
  for (const level of ['low', 'medium', 'high', 'ultra'] as const) {
    const settings = createGraphicsSettings(level);
    assert.ok(settings.renderScale >= 0.5 && settings.renderScale <= 1.25);
    assert.ok(settings.msaaSamples === 1 || settings.msaaSamples === 4);
  }
});

test('runtime graphics controls clamp render scale', () => {
  assert.equal(resolveRenderScale(0.72), 0.72);
  assert.equal(resolveRenderScale(0), 0.5);
  assert.equal(resolveRenderScale(4), 1.25);
  assert.equal(resolveRenderScale(Number.NaN), 1);
});

test('active WebGPU backend allocates scaled scene and depth targets while presenting at canvas size', async () => {
  const { readFile } = await import('node:fs/promises');
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(solar, /renderScale:this\.graphics\.renderScale/);
  assert.match(backend, /this\.sceneWidth = Math\.max\(1, Math\.round\(width \* this\.renderScale\)\)/);
  assert.match(backend, /createPostTargets\(this\.sceneWidth, this\.sceneHeight\)/);
  assert.match(backend, /requestedScale !== this\.renderScale/);
  assert.match(backend, /activeSceneSize/);
});

test('MSAA sample count resolves only to WebGPU-supported 1x or 4x modes', () => {
  assert.equal(resolveMsaaSamples(undefined), 1);
  assert.equal(resolveMsaaSamples(0), 1);
  assert.equal(resolveMsaaSamples(2), 1);
  assert.equal(resolveMsaaSamples(4), 4);
  assert.equal(resolveMsaaSamples(8), 4);
});

test('active WebGPU sphere pipeline uses the selected MSAA sample count', async () => {
 const { readFile } = await import('node:fs/promises');
 const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
 const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
 assert.ok((backend.match(/multisample: \{ count: this\.msaaSamples \}/g) ?? []).length >= 1);
 assert.match(backend, /sampleCount: this\.msaaSamples/);
 assert.match(backend, /reconfigureMsaa\(requestedMsaa\)/);
 assert.match(solar, /msaaSamples:this\.graphics\.msaaSamples/);
 assert.match(backend, /geodesicSystem\?\.reconfigureSampleCount/);
});

test('frame-time summary reports average, percentiles, peak and FPS',()=>{
 const stats=summarizeFrameTimes([16,20,12,40,Number.NaN,-1]);
 assert.equal(stats.sampleCount,4);assert.equal(stats.averageMs,22);assert.equal(stats.medianMs,18);
 assert.equal(stats.p95Ms,40);assert.equal(stats.peakMs,40);assert.ok(Math.abs(stats.fps-1000/22)<1e-9);
 assert.deepEqual(summarizeFrameTimes([]),{sampleCount:0,averageMs:0,medianMs:0,p95Ms:0,peakMs:0,fps:0});
});
test('performance diagnostics expose texture rendering without readiness counters',async()=>{
 const {readFile}=await import('node:fs/promises');
 const backend=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 const panel=await readFile(new URL('../lab/graphics-settings.ts',import.meta.url),'utf8');
 assert.match(backend,/timestamp-query/);assert.match(backend,/resolveQuerySet/);
 assert.match(backend,/gpuTimingSupported:Boolean\(this\.timestampQuerySet\)/);
 assert.match(backend,/metrics\.drawCalls\+\+/);assert.match(backend,/metrics\.renderPasses\+=postPasses/);
 assert.ok(backend.includes('geodesicSystem'));
 assert.ok(panel.includes('visibleGeodesicTiles'));
 assert.ok(!panel.includes('targetReadyTiles'));
 assert.ok(!panel.includes('drawnTiles'));
 assert.ok(!panel.includes('surfaceUploadsPerFrame'));
});

test('WebGPU lifecycle guards stale initialization and allows bounded device recovery',async()=>{
 const {readFile}=await import('node:fs/promises');
 const backend=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 assert.match(backend,/lifecycleGeneration\+\+/);
 assert.match(backend,/generation !== this\.lifecycleGeneration/);
 assert.match(backend,/this\.device !== initializedDevice/);
 assert.match(backend,/maxRecoveryAttempts = 3/);
 assert.match(backend,/if \(this\.recoveryPromise\) return this\.recoveryPromise/);
 assert.match(backend,/previousDevice\?\.destroy\?\.\(\)/);
 assert.match(backend,/timestampGeneration\+\+/);
});


test('resized WebGPU render targets retire only after submitted queue work completes', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  const retire = source.slice(source.indexOf('private retireTextures'), source.indexOf('private createPostTargets'));
  const targets = source.slice(source.indexOf('private createPostTargets'), source.indexOf('private async createPostPipelines'));
  const configure = source.slice(source.indexOf('private configure('), source.indexOf('private async createPipeline'));
  assert.ok(retire.includes('onSubmittedWorkDone'));
  assert.ok(retire.includes('Promise.resolve(completion).catch'));
  assert.ok(retire.includes('texture.destroy?.()'));
  assert.ok(configure.includes('this.retireTextures([this.depthTexture])'));
  assert.ok(configure.includes('this.retireTextures([this.msaaColorTexture])'));
  assert.ok(targets.includes('this.retireTextures([this.sceneTexture,this.brightTexture,this.pingTexture,this.pongTexture])'));
  assert.ok(!targets.includes('texture?.destroy?.()'));
});

test('WebGPU star shader renders seeded photosphere granulation and spots',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 assert.ok(source.includes('Stellar photosphere: coherent granulation'));
 assert.ok(source.includes('let spotMask = smoothstep'));
 assert.ok(source.includes('let faculaMask = smoothstep'));
 assert.ok(source.includes('let limbDarkening ='));
 assert.ok(source.includes('let saturation = 1.16 + turbulence * 0.08'));
});


test('empty atmosphere bind group allocates the full 32-brick transform uniform', async () => {
  const { readFile } = await import('node:fs/promises');
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  const bindings = await readFile(new URL('../src/rendering/webgpu/volume-atmosphere-bindings.ts', import.meta.url), 'utf8');
  assert.match(bindings, /minBindingSize: 1536/);
  assert.match(backend, /emptyVolumeAtmosphereBuffer = this\.device\.createBuffer\(\{ size: 1536/);
  assert.match(backend, /new ArrayBuffer\(1536\)/);
  assert.match(backend, /buffer: this\.emptyVolumeAtmosphereBuffer, offset: 0, size: 1536/);
});

test('surface page allocation excludes stars and gas or ice giants', () => {
  const solid = { star: false, surfaceProfile: { kind: 'rocky' } } as any;
  const ocean = { star: false, surfaceProfile: { kind: 'oceanic' } } as any;
  const gasGiant = { star: false, surfaceProfile: { kind: 'gas-giant' } } as any;
  const iceGiant = { star: false, surfaceProfile: { kind: 'ice-giant' } } as any;
  const star = { star: true, surfaceProfile: { kind: 'gas-giant' } } as any;
  const unprofiled = { star: false } as any;
  assert.equal([solid, ocean, gasGiant, iceGiant, star, unprofiled].filter(isSolidSurfaceBody).length, 2);
  assert.equal(isSolidSurfaceBody(solid), true);
  assert.equal(isSolidSurfaceBody(gasGiant), false);
  assert.equal(isSolidSurfaceBody(iceGiant), false);
  assert.equal(isSolidSurfaceBody(star), false);
});
