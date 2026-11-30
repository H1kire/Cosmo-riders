import test from 'node:test';
import assert from 'node:assert/strict';
import { createSphereGeometry, resolveSurfacePageAllocation, createSurfaceCoverageModel } from '../src/rendering/webgpu/webgpu-backend.ts';
import { surfaceHeightEnvelope } from '../src/rendering/geodesic/surface-tile.ts';
import { resolveMsaaSamples, resolveRenderScale, resolveUploadsPerFrame, createGraphicsSettings } from '../src/rendering/quality/quality-settings.ts';
import { summarizeFrameTimes } from '../src/rendering/webgpu/webgpu-backend.ts';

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
  assert.match(solar, /webgpuBackend\.render\(\{viewProjection:vp,bodies:webgpuBodies,focusedBodyId:this\.focusId,orbits:this\.webgpuOrbits/);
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
  assert.match(solar, /waterFraction:body\.surface\?\.waterFraction/);
  assert.match(backend, /depth24plus/);
  assert.match(backend, /const levels: Array<\[number, number\]> = \[\[10, 14\], \[22, 30\], \[44, 60\], \[128, 192\]\]/);
  assert.match(backend, /const usesGeodesicSurface = Boolean\(body\.surfaceProfile/);
  assert.match(backend, /if \(usesGeodesicSurface\) \{/);
  assert.match(backend, /createSurfaceCoverageModel\(body\.model,body\.surfaceProfile!\)/);
  assert.match(backend, /createSurfaceCoverageModel\(body\.model,body\.surfaceProfile!\)/);
  assert.match(backend, /coverageModel\[index\]\*=coverageScale/);
  assert.match(backend, /drawBodySphere\(createSurfaceCoverageModel\(body\.model,body\.surfaceProfile!\),true\);[\s\S]*?this\.geodesicSystem\?\.drawBody\(/);
  assert.match(backend, /disableProceduralRelief \? -1 : body\.star \? 1 : 0/);
  assert.match(backend, /if \(surfaceDrawn\) \{[\s\S]*?continue;/);
  assert.match(backend, /depthWriteEnabled: true, depthCompare: 'less'/);
  assert.match(backend, /body\.lod/);
  assert.match(solar, /lod:level/);
  assert.match(backend, /device\.lost/);
  assert.match(backend, /pass\.draw\(resources\.count\)/);
});

test('graphics presets provide independent geodesic upload budgets and valid render scales', () => {
  for (const level of ['low', 'medium', 'high', 'ultra'] as const) {
    const settings = createGraphicsSettings(level);
    assert.ok(settings.renderScale >= 0.5 && settings.renderScale <= 1.25);
    assert.ok(settings.geodesic.uploadsPerFrame >= 1 && settings.geodesic.uploadsPerFrame <= 8);
    assert.ok(settings.msaaSamples === 1 || settings.msaaSamples === 4);
    assert.notEqual(settings.geodesic, createGraphicsSettings(level).geodesic);
  }
});

test('runtime graphics controls clamp render scale and per-frame upload work', () => {
  assert.equal(resolveRenderScale(0.72), 0.72);
  assert.equal(resolveRenderScale(0), 0.5);
  assert.equal(resolveRenderScale(4), 1.25);
  assert.equal(resolveRenderScale(Number.NaN), 1);
  assert.equal(resolveUploadsPerFrame(3.8), 3);
  assert.equal(resolveUploadsPerFrame(0), 1);
  assert.equal(resolveUploadsPerFrame(99), 8);
  assert.equal(resolveUploadsPerFrame(undefined), 1);
});

test('active WebGPU backend allocates scaled scene and depth targets while presenting at canvas size', async () => {
  const { readFile } = await import('node:fs/promises');
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(solar, /renderScale:this\.graphics\.renderScale/);
  assert.match(backend, /this\.sceneWidth = Math\.max\(1, Math\.round\(width \* this\.renderScale\)\)/);
  assert.match(backend, /createPostTargets\(this\.sceneWidth, this\.sceneHeight\)/);
  assert.match(backend, /requestedScale !== this\.renderScale/);
  assert.match(backend, /settingsKey !== this\.geodesicSettingsKey/);
  assert.match(backend, /activeSceneSize/);
});

test('geodesic upload work is bounded by the selected uploads-per-frame profile', async () => {
  const { readFile } = await import('node:fs/promises');
  const system = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.match(system, /readonly uploadsPerFrame: number/);
  assert.match(system, /this\.settings\.uploadsPerFrame/);
  assert.match(solar, /geodesicSettings:this\.graphics\.geodesic/);
});

test('MSAA sample count resolves only to WebGPU-supported 1x or 4x modes', () => {
  assert.equal(resolveMsaaSamples(undefined), 1);
  assert.equal(resolveMsaaSamples(0), 1);
  assert.equal(resolveMsaaSamples(2), 1);
  assert.equal(resolveMsaaSamples(4), 4);
  assert.equal(resolveMsaaSamples(8), 4);
});

test('all scene and geodesic pipelines use the active MSAA sample count', async () => {
  const { readFile } = await import('node:fs/promises');
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  const geodesic = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts', import.meta.url), 'utf8');
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.equal((backend.match(/multisample: \{ count: this\.msaaSamples \}/g) ?? []).length, 4);
  assert.equal((geodesic.match(/multisample: \{ count: sampleCount \}/g) ?? []).length, 4);
  assert.match(backend, /resolveTarget = this\.sceneTexture\.createView\(\)/);
  assert.match(backend, /sampleCount: this\.msaaSamples/);
  assert.match(backend, /reconfigureMsaa\(requestedMsaa\)/);
  assert.match(solar, /msaaSamples:this\.graphics\.msaaSamples/);
});

test('GPU cache diagnostics flow from the shared page cache into the graphics panel', async () => {
  const { readFile } = await import('node:fs/promises');
  const cache = await readFile(new URL('../src/rendering/webgpu/webgpu-surface-page-cache.ts', import.meta.url), 'utf8');
  const system = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  const backend = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  const solar = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  const panel = await readFile(new URL('../lab/graphics-settings.ts', import.meta.url), 'utf8');
  assert.match(cache, /get diagnostics\(\)/);
  assert.match(cache, /get evictionCount\(/);
  assert.match(cache, /get cacheHitCount\(/);
  assert.match(cache, /get residentBytes\(/);
  assert.match(system, /getCacheDiagnostics\(\)/);
  assert.match(system, /cpuCacheBytes: this\.manager\.memoryBytes/);
  assert.match(backend, /get surfaceCacheDiagnostics\(\)/);
  assert.match(solar, /\.\.\.\(backend\?\.surfaceCacheDiagnostics/);
  assert.match(panel, /LRU evictions/);
  assert.match(panel, /cacheHitCount/);
  assert.match(panel, /unpinnedResidentPages/);
});

test('frame-time summary reports average, percentiles, peak and FPS',()=>{
 const stats=summarizeFrameTimes([16,20,12,40,Number.NaN,-1]);
 assert.equal(stats.sampleCount,4);assert.equal(stats.averageMs,22);assert.equal(stats.medianMs,18);
 assert.equal(stats.p95Ms,40);assert.equal(stats.peakMs,40);assert.ok(Math.abs(stats.fps-1000/22)<1e-9);
 assert.deepEqual(summarizeFrameTimes([]),{sampleCount:0,averageMs:0,medianMs:0,p95Ms:0,peakMs:0,fps:0});
});
test('performance diagnostics use real pass timestamps and active renderer work counters',async()=>{
 const {readFile}=await import('node:fs/promises');
 const backend=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 const geo=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 const panel=await readFile(new URL('../lab/graphics-settings.ts',import.meta.url),'utf8');
 assert.match(backend,/timestamp-query/);assert.match(backend,/resolveQuerySet/);
 assert.match(backend,/gpuTimingSupported:Boolean\(this\.timestampQuerySet\)/);
 assert.match(backend,/metrics\.drawCalls\+\+/);assert.match(backend,/metrics\.renderPasses\+=postPasses/);
 assert.match(geo,/getFrameDiagnostics\(\)/);assert.match(geo,/frameDrawCalls\+\+/);
 assert.match(panel,/timestamp-query не поддерживается/);assert.match(panel,/GPU utilization: API не предоставляет/);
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

test('shared geodesic page allocation reserves root faces for every solid body before LOD detail',()=>{
 const allocation=resolveSurfacePageAllocation(128,20,512,32*1024*1024);
 assert.equal(allocation.requiredRootPages,400);
 assert.equal(allocation.maxPages,480);
 assert.equal(allocation.gpuBudgetBytes,allocation.pageBytes*480);
 const capped=resolveSurfacePageAllocation(160,30,512,48*1024*1024);
 assert.equal(capped.maxPages,512);
 assert.ok(capped.gpuBudgetBytes>=capped.pageBytes*512);
 const expanded=resolveSurfacePageAllocation(160,45,1024,48*1024*1024);
 assert.equal(expanded.requiredRootPages,900);
 assert.equal(expanded.maxPages,1024);
 assert.ok(expanded.gpuBudgetBytes>=expanded.pageBytes*1024);
});
test('WebGPU requests an expanded texture-array layer limit when the adapter supports it',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [source,system]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(source.includes('const requestedArrayLayers=Math.min(1024,adapterArrayLayers)'));
 assert.ok(system.includes('const MAX_PAGE_LAYERS = 1024'));
 assert.ok(source.includes('const requiredLimits=requestedArrayLayers>256?{maxTextureArrayLayers:requestedArrayLayers}:undefined;'));
 assert.ok(source.includes('Number(this.device.limits?.maxTextureArrayLayers??256)'));
});
test('visible bodies prewarm all geodesic root faces without repeatedly regenerating completed pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [runtime,system]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-surface-runtime.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(runtime.includes('prefetchRootTiles(maxNewRequests = 1)'));
 assert.ok(runtime.includes('this.manager.getCached(pageKey)'));
 assert.ok(runtime.includes('historical completion marker as residency'));
 assert.ok(!runtime.includes('this.rootPrefetchCompletedKeys.has(pageKey)'),'an old completion marker must not block restoration after RAM eviction');
 assert.ok(runtime.includes('this.rootPrefetchCompletedKeys.add(pageKey)'));
 assert.ok(system.includes('runtime.prefetchRootTiles(1)'));
});
test('surface upload scheduling preserves projected-size priority and scales per-body quota fairly',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [backend,system]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(backend.includes('Keep projected-size order deterministic: the camera-focused body gets the first surface-page allocation.'));
 assert.ok(!backend.includes('surfaceSchedulingCursor'));
 assert.ok(!backend.includes('const rotated='));
 assert.ok(system.includes('Math.ceil(this.uploadsRemainingThisFrame/(remainingSurfaceBodies+1))'));
});


test('coverage shell stays behind the generated relief envelope for large planets and small moons',()=>{
 const base={seed:1,kind:'rocky' as const,massKg:1,meanRadiusM:6371000,gravityMS2:9.81,temperatureK:200,pressurePa:0,waterFraction:0,iceFraction:0,ironFraction:.3,silicateFraction:.6,volatileFraction:0,sulfurFraction:0,tectonicActivity:.5,volcanicActivity:.2,erosion:.5,age:.5,lifeEnabled:false,rotationPeriodSeconds:null,algorithmVersion:3};
 const earth=surfaceHeightEnvelope({...base,bodyId:'earth'});
 const phobos=surfaceHeightEnvelope({...base,bodyId:'phobos',meanRadiusM:11266});
 const earthScale=1+earth.minHeightM/base.meanRadiusM-.0001;
 const model=new Float32Array([2,0,0,0,0,2,0,0,0,0,2,0,1,2,3,1]);
 const coverage=createSurfaceCoverageModel(model,{...base,bodyId:'earth'});
 assert.ok(coverage[0]<model[0]&&coverage[5]<model[5]&&coverage[10]<model[10]);
 assert.deepEqual(Array.from(coverage.slice(12,16)),[1,2,3,1]);
 const phobosScale=1+phobos.minHeightM/11266-.0001;
 assert.ok(earthScale<1&&earthScale>0.99);
 assert.ok(phobosScale<0.56&&phobosScale>0.5);
 assert.ok(earthScale*base.meanRadiusM<base.meanRadiusM+earth.minHeightM);
 assert.ok(phobosScale*11266<11266+phobos.minHeightM);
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
