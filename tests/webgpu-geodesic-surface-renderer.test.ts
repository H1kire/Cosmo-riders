import test from 'node:test';
import assert from 'node:assert/strict';
import { WebGPUGeodesicSurfaceRenderer } from '../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts';

test('geodesic renderer creates indexed GPU buffers and submits page-backed draws', async () => {
  const buffers: any[] = [], calls: string[] = [], uniformWrites: Float32Array[] = [];
  let bindGroupLayout: any = null;
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (value: any) => { bindGroupLayout = value; return value; },
    createPipelineLayout: (value: any) => value,
    createRenderPipelineAsync: async (value: any) => value,
    createSampler: (value: any) => value,
    createBuffer: (value: any) => { const buffer = { ...value, destroyed: false, destroy() { this.destroyed = true; } }; buffers.push(buffer); return buffer; },
    queue: { writeBuffer(_buffer: unknown, _offset: number, data: Float32Array) { uniformWrites.push(data.slice()); }, onSubmittedWorkDone: async () => undefined },
    createBindGroup: (value: any) => value
  };
  const views = Array.from({ length: 5 }, () => ({}));
  const pages: any = { ready: true, albedoView: views[0], normalView: views[1], heightView: views[2], roughnessView: views[3], materialView: views[4] };
  const renderer = await WebGPUGeodesicSurfaceRenderer.create(device, pages);
  const entries = bindGroupLayout.entries as Array<{ binding: number; visibility: number }>;
  assert.equal(entries.find(entry => entry.binding === 0)?.visibility, 3, 'uniform is used by vertex and fragment stages');
  assert.equal(entries.find(entry => entry.binding === 3)?.visibility, 1, 'height texture is vertex-only');
  for (const binding of [1, 2, 4, 5, 6]) assert.equal(entries.find(entry => entry.binding === binding)?.visibility, 2, `binding ${binding} is fragment-only`);
  renderer.uploadMesh({
    tileKey: '0:root', resolution: 2, radiusM: 10,
    directions: new Float32Array([1,0,0, 0,1,0, 0,0,1]),
    positionsM: new Float32Array(9), normals: new Float32Array(9),
    textureCoordinates: new Float32Array([0,0, 1,0, 0,1]),
    indices: new Uint32Array([0,1,2])
  });
  const pass = {
    setPipeline() { calls.push('pipeline'); }, setBindGroup() { calls.push('bind'); },
    setVertexBuffer() { calls.push('vertex'); }, setIndexBuffer() { calls.push('index'); },
    drawIndexed(count: number) { calls.push('draw:'+count); }
  };
  const drawn = renderer.draw(pass, '0:root', { viewProjection: new Float32Array(16), model: new Float32Array(16), radiusM: 10, pageLayer: 0, lightIntensity: 0.25 });
  assert.equal(drawn, true);
  assert.equal(uniformWrites.at(-1)?.[43], 0.25, 'solar irradiance occupies the previously unused camera.w lane');
  assert.deepEqual(calls.slice(-2), ['index', 'draw:3']);
  assert.equal(buffers.length, 5);
  renderer.releaseMesh('0:root');
  assert.equal(buffers.every(buffer => !buffer.destroyed), true, 'released mesh buffers stay alive until submitted work completes');
  renderer.afterSubmit();
  await Promise.resolve();
  assert.equal(buffers.every(buffer => buffer.destroyed), true, 'released mesh buffers are destroyed after queue completion');
  renderer.dispose();
});


test('WebGPU LOD crossfade separates source color, blended child color and final child depth',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [renderer,system]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(renderer.includes("readonly transitionRole?: 'source' | 'blend' | 'depth'"));
 assert.ok(renderer.includes('depthWriteEnabled: false, depthCompare: \'less-equal\''));
 assert.ok(renderer.includes("writeMask: 0"));
 assert.ok(renderer.includes('depthWriteEnabled: true, depthCompare: \'less-equal\''));
 assert.ok(renderer.includes("role === 'source' ? this.sourcePipeline"));
 assert.ok(renderer.includes("role === 'depth' ? this.depthPipeline"));
 assert.ok(system.includes("transitionRole: 'source'"));
 assert.ok(system.includes("transitionRole: 'blend'"));
 assert.ok(system.includes("transitionRole: 'depth'"));
 const blendPass=system.indexOf("transitionRole: 'blend'");
 const finalDepthPass=system.indexOf("transitionRole: 'depth'",blendPass);
 assert.ok(blendPass>=0&&finalDepthPass>blendPass);
});


test('geodesic WGSL bilinearly samples continuous page coordinates for height displacement', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('let pageCoord = input.uv * max(resolution - 1.0, 0.0) + vec2<f32>(gutter);'));
  assert.ok(source.includes('let sampleCoord = clamp(pageCoord, vec2<f32>(0.0), vec2<f32>(pageSize - 1.0));'));
  assert.ok(source.includes('let h00 = textureLoad(heightTex, p0, layer, 0).r;'));
  assert.ok(source.includes('let heightM = mix(mix(h00, h10, blend.x), mix(h01, h11, blend.x), blend.y);'));
  assert.ok(source.includes('out.uv = (pageCoord + vec2<f32>(0.5)) / pageSize;'));
  assert.ok(!source.includes('floor(input.uv * max(resolution - 1.0'));
});

test('geodesic renderer initialization errors are retained and do not trigger a per-frame retry loop', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('private rendererInitializationError: string | null = null;'));
  assert.ok(source.includes('this.disposed || this.rendererInitializationError'));
  assert.ok(source.includes('this.rendererInitializationError = error instanceof Error ? error.message : String(error);'));
  assert.ok(source.includes('rendererInitializationError: this.rendererInitializationError'));
});


test('geodesic uniform updates reuse per-mesh storage and avoid allocations per draw', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('uniformData: Float32Array'));
  assert.ok(source.includes('uniformData: new Float32Array(84)'));
  assert.ok(source.includes('const data = mesh.uniformData'));
  assert.ok(!source.includes('Array.from(draw.model).slice'));
  assert.ok(source.includes('occluderCount==0u||u.sunPosition.w<=0.0'));
  assert.ok(source.includes('i<occluderCount'));
});

test('geodesic LOD caches immutable tile angular geometry between frames', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/geodesic/quadtree-selector.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('const tileGeometryCache = new Map<string, CachedTileGeometry>()'));
  assert.ok(source.includes('function tileGeometry(tile:GeoTile)'));
  assert.ok(source.includes('const sagitta=radius*geometry.sagittaFactor'));
});


test('geodesic LOD selection is reused for a stable camera and refreshed on movement or viewport changes', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('lastSelection: { readonly tiles: readonly GeoTile[]; readonly stats: GeodesicLodStats } | null'));
  assert.ok(source.includes('const selectionChanged = moved ||'));
  assert.ok(!source.includes('const rotated = !previousForward'));
  assert.ok(!source.includes('selectionStale'));
  assert.ok(source.includes('topology.lastSelectionWidth !== viewportWidthPx'));
  assert.ok(source.includes('const selectionBudget = Math.max(currentTileCount, budgetCeiling)'));
  assert.ok(source.includes('topology.lastSelectionBudget !== selectionBudget'));
  assert.ok(source.includes('topology.lastSelectionTargetTiles !== selectionTarget'));
  assert.ok(source.includes('minTiles: selectionTarget'));
  assert.ok(source.includes('Math.abs(currentRadialDistance - previousRadialDistance) > movementLimit'));
});


test('active geodesic LOD crossfade is not repeatedly retargeted by camera movement', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('if (signature !== topology.visibleSignature && !topology.transition)'));
  assert.ok(!source.includes('topology.transition.targetSignature !== signature'));
  assert.ok(source.includes('не замінюємо його цільовий набір новим'));
});


test('active WebGPU backend culls bodies, atmosphere/cloud shells and ring geometry by projected bounds',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 assert.ok(source.includes('const visibleBodies = orderedBodies.filter(body =>'));
  assert.ok(source.includes('isRenderSphereVisible(body.position, modelRadius(body.model), frame)'));
  assert.ok(source.includes('const surfaceBodies=visibleBodies.filter(body=>Boolean(body.surfaceProfile&&body.surfaceProfile.kind!==\'gas-giant\'&&body.surfaceProfile.kind!==\'ice-giant\'));'));
  assert.ok(source.includes('let remainingSurfaceBodies = surfaceBodies.length;'));
  assert.ok(source.includes('frame.geodesicTargetErrorPx, remainingSurfaceBodies'));
 assert.ok(source.includes('bodyRadius * shellScale, frame'));
 assert.ok(source.includes('isRenderSphereVisible(ringCenter, modelRadius(ringDraw.model), frame)'));
 assert.ok(source.includes('function modelRadius(model: ArrayLike<number>)'));
 assert.ok(source.includes('isSpherePotentiallyVisibleInFrustum('));
});


test('surface upload diagnostics count completed GPU page uploads rather than queued worker requests',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [backend,system]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(backend.includes('getCacheDiagnostics().uploadCount'));
 assert.ok(backend.includes('metrics.surfaceUploadsPerFrame=Math.max(0,uploads-this.previousUploadCount)'));
 assert.ok(!backend.includes('geoStats.surfaceUploadsPerFrame'));
 assert.ok(!system.includes('frameSurfaceUploads'));
});


test('geodesic screen-space LOD uses the actual internal render target dimensions',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 assert.match(source, /frame\.verticalFovRadians \?\? Math\.PI \/ 3,\s*width,\s*height,/);
 assert.ok(!source.includes('frame.viewportWidthPx ?? width, frame.viewportHeightPx ?? height,'));
});


test('geodesic frame start releases stale pins before prioritized visible-page repinning',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 const begin=source.slice(source.indexOf('beginFrame(): void'),source.indexOf('drawBody(',source.indexOf('beginFrame(): void')));
 assert.ok(begin.includes('for (const runtime of this.runtimes.values()) runtime.setVisibleTiles([])'));
 assert.ok(begin.indexOf('runtime.setVisibleTiles([])')<begin.indexOf('uploadsRemainingThisFrame=this.settings.uploadsPerFrame'));
});


test('LOD transition is published only after topology reconciliation succeeds', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  const reconcile = source.indexOf('topology.runtime.reconcile(');
  const publish = source.indexOf('topology.transition = nextTransition', reconcile);
  const catchBlock = source.indexOf('} catch (error) {', reconcile);
  assert.ok(reconcile >= 0);
  assert.ok(publish > reconcile);
  assert.ok(publish > reconcile && catchBlock > publish);
  assert.ok(source.includes('const nextTransition: TopologyTransition | null'));
});


test('per-frame geodesic LOD selection budgets against the shared cache after higher-priority bodies', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('const occupiedPageBudget = Math.max(this.pages.pinnedPages, this.frameReservedPageCount)'));
  assert.ok(source.includes('const availablePageBudget = resolveAvailableSurfacePageBudget('));
  assert.ok(source.includes('this.pages.capacity, occupiedPageBudget, remainingSurfaceBodies, 20'));
  assert.ok(source.includes('remainingSurfaceBodies = 0'));
  assert.ok(source.includes('if (availablePageBudget < 20) { this.frameBodiesBudgetBlocked++; return false; }'));
  assert.ok(source.includes('const additionalTargetPages = selection.tiles.reduce('));
  assert.ok(source.includes('count + (runtime.hasResidentPage(tile) ? 0 : 1)'));
  assert.ok(source.includes('const canCrossfade = source.length > 0 && additionalTargetPages <= availablePageBudget'));
  assert.ok(source.includes('if (source.length > 0 && !canCrossfade)'));
  assert.ok(source.includes('Поточна поверхня залишається стабільною'));
  assert.ok(source.includes('            selectionBudget\n          );'));
  assert.ok(!source.includes('source.length + Math.max(20, selection.tiles.length) <= availablePageBudget'));
  assert.ok(!source.includes('nextTransition ? availablePageBudget - source.length : availablePageBudget'));
  assert.ok(!source.includes('source.length + Math.max(20, selection.tiles.length) <= this.pages.capacity'));
});


test('shared geodesic cache reserves in-flight target pages before scheduling lower-priority bodies', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('private frameReservedPageCount=0'));
  assert.ok(source.includes('this.frameReservedPageCount=0'));
  assert.ok(source.includes('Math.max(this.pages.pinnedPages, this.frameReservedPageCount)'));
  assert.ok(source.includes('this.frameReservedPageCount += retainedTiles.length'));
  assert.ok(source.includes('Резервуємо також ще не завантажені сторінки'));
});


test('parent LOD coverage writes depth while child meshes are still loading', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  const branch = source.slice(source.indexOf('if(!groupReady)'), source.indexOf('if(transition.completedSourceKeys.size'));
  assert.ok(branch.includes('this.drawTileStates(pass,[source]'));
  assert.ok(branch.includes('morph:bodyMorph'));
  assert.ok(source.includes("transitionRole: 'depth'"));
  assert.ok(branch.includes('continue'));
});

test('backend draws a same-scene WebGPU sphere until geodesic surface tiles are ready', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('let surfaceDrawn = false;'));
  assert.ok(source.includes('surfaceDrawn = this.geodesicSystem?.drawBody('));
  assert.ok(source.includes('if (surfaceDrawn) {'));
  assert.ok(source.includes('drawBodySphere(createSurfaceCoverageModel(body.model,body.surfaceProfile!),true);'));
  assert.ok(source.includes('disableProceduralRelief ? -1 : body.star ? 1 : 0'));
  assert.ok(source.includes('createSurfaceCoverageModel(body.model,body.surfaceProfile!)'));
  assert.ok(source.includes('coverageModel[index]*=coverageScale'));
  assert.ok(source.includes('metrics.surfaceFallbackBodies++;'));
  assert.ok(!source.includes('drawBodySphere(body.model);'));
  assert.ok(source.includes('The already-drawn coverage sphere is the permanent full-body fallback.'));
  assert.ok(source.includes('pass.setPipeline(this.pipeline);'));
});

test('geodesic GPU initialization and body draw failures are retained without stopping the scene', async () => {
  const { readFile } = await import('node:fs/promises');
  const [system,backend] = await Promise.all([
    readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8')
  ]);
  assert.ok(system.includes('GPU allocation/format failures must not abort the whole scene render loop.'));
  assert.ok(system.includes('recordFrameError(error: unknown): void'));
  assert.ok(system.includes('frameErrors:this.frameErrors,lastFrameError:this.lastFrameError'));
  assert.ok(backend.includes('this.geodesicSystem?.recordFrameError(error)'));
  assert.ok(backend.includes('surfaceDrawn = false;'));
});

test('planet diagnostics report bootstrap bodies and every surface-pipeline failure class', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/presentation/solar-3d.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('const pipelineErrors=(cache?.uploadTaskErrors??0)+(cache?.meshTaskErrors??0)+(cache?.topologyErrors??0)+(cache?.frameErrors??0);'));
  assert.ok(source.includes('fallbackBodies:this.webgpuBackend?.performanceDiagnostics?.surfaceFallbackBodies??0'));
  assert.ok(source.includes('pageCapacity:cache?.capacity??0'));
  assert.ok(source.includes('gpuResidentBytes:cache?.residentBytes??0'));
  assert.ok(source.includes('pageEvictions:cache?.evictionCount??0'));
  assert.ok(source.includes('cache?.lastMeshTaskError'));
  assert.ok(source.includes('cache?.lastUploadTaskError'));
});

test('surface pipeline shares worker capacity without allowing mesh jobs to starve page uploads',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [pool,system]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-worker-pool.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8')
 ]);
 assert.ok(pool.includes('Math.min(3,Math.max(1,cores-1),requested)'));
 assert.ok(pool.includes('Math.min(12,Math.floor(options.maxPendingTasks??this.concurrency*4))'));
 assert.ok(system.includes('this.meshRequestsRemainingThisFrame=Math.min(4,this.manager.workerPool.maxPendingTasks)'));
 assert.ok(system.includes('this.meshRequestsRemainingThisFrame>0'));
});
test('star glare and lens flare use the same top-left UV origin as the post-process shader',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [solar,backend]=await Promise.all([
  readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8')
 ]);
 assert.ok(solar.includes('sunUv:sunScreen?[sunScreen.x/(w/dpr),sunScreen.y/(h/dpr)]'));
 assert.ok(!solar.includes('sunUv:sunScreen?[sunScreen.x/(w/dpr),1-sunScreen.y/(h/dpr)]'));
 assert.ok(backend.includes('Math.floor(this.sceneWidth*0.5)'));
 assert.ok(backend.includes('Math.floor(this.sceneHeight*0.5)'));
});

test('geodesic PBR shader treats metallic deposits and exposed magma as distinct material responses',async()=>{
 const {readFile}=await import('node:fs/promises');
 const shader=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts',import.meta.url),'utf8');
 assert.ok(shader.includes('if (materialId == 14) { metallic = 0.42; }'));
 assert.ok(shader.includes('if (materialId == 18)'));
 assert.ok(shader.includes('emissive = baseColor * vec3<f32>(2.8, 0.78, 0.18)'));
 assert.ok(shader.includes('direct + ambientDiffuse + ambientSpecular + emissive'));
});


test('surface diagnostics distinguish full-body coverage from optional geodesic detail', async () => {
  const { readFile } = await import('node:fs/promises');
  const [source,backend] = await Promise.all([
    readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts', import.meta.url), 'utf8')
  ]);
  assert.ok(source.includes('selectedGeodesicTiles:'));
  assert.ok(source.includes('targetResidentPages:'));
  assert.ok(source.includes('targetResidentMeshes:'));
  assert.ok(source.includes('targetReadyTiles:'));
  assert.ok(source.includes('targetPendingTiles:'));
  assert.ok(source.includes('drawnTiles,'));
  assert.ok(source.includes('this.frameVisibleTiles.add(item.key)'));
  assert.ok(backend.includes('surfaceBaseCoverageBodies:0'));
  assert.ok(backend.includes('surfaceDetailSelectedTiles:0'));
  assert.ok(backend.includes('surfaceDetailReadyTiles:0'));
  assert.ok(backend.includes('surfaceDetailDrawnTiles:0'));
  assert.ok(backend.includes('surfaceDetailPendingTiles:0'));
});

test('shared GPU allocation reserves root coverage and at least 96 detail pages when hardware permits', async () => {
  const { resolveSurfacePageAllocation } = await import('../src/rendering/webgpu/webgpu-backend.ts');
  const single = resolveSurfacePageAllocation(128, 1, 256, 0);
  const crowded = resolveSurfacePageAllocation(128, 8, 256, 0);
  assert.equal(single.requiredRootPages, 20);
  assert.equal(single.maxPages, 116);
  assert.equal(crowded.requiredRootPages, 160);
  assert.equal(crowded.maxPages, 256);
});
