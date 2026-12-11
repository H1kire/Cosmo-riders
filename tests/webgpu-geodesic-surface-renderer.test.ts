import test from 'node:test';
import assert from 'node:assert/strict';
import { WebGPUGeodesicSurfaceRenderer } from '../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts';
import { resolveSurfaceUploadAllowance } from '../src/rendering/webgpu/webgpu-geodesic-surface-system.ts';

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
    createBindGroup: (value: any) => value,
    createTexture: (value: any) => ({ ...value, createView: (descriptor: any) => ({ descriptor }), destroy() {} })
  };
  const views = Array.from({ length: 5 }, () => ({}));
  const pages: any = { ready: true, albedoView: views[0], normalView: views[1], heightView: views[2], roughnessView: views[3], materialView: views[4] };
  const renderer = await WebGPUGeodesicSurfaceRenderer.create(device, pages);
  const entries = bindGroupLayout.entries as Array<{ binding: number; visibility: number }>;
  assert.equal(entries.find(entry => entry.binding === 0)?.visibility, 3, 'uniform is used by vertex and fragment stages');
  assert.equal(entries.find(entry => entry.binding === 3)?.visibility, 1, 'height texture is vertex-only');
  assert.equal(entries.find(entry => entry.binding === 12)?.visibility, 1, 'geological relief is vertex-only');
  assert.equal(entries.find(entry => entry.binding === 13)?.visibility, 2, 'pressure texture is fragment-only');
  assert.equal(entries.find(entry => entry.binding === 13)?.visibility, 2, 'pressure is fragment-only');
  for (const binding of [7, 8, 9, 10, 11]) assert.equal(entries.find(entry => entry.binding === binding)?.visibility, 3, `solid volume binding ${binding} is available to vertex and fragment stages`);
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
  const drawn = renderer.draw(pass, '0:root', { viewProjection: new Float32Array(16), model: new Float32Array(16), radiusM: 10, pageLayer: 0, lightIntensity: 0.25, thermalEmission: { emissive: [1, 0.25, 0.05], emissiveIntensity: 2.5 } });
  assert.equal(drawn, true);
  assert.equal(uniformWrites.at(-1)?.[43], 0.25, 'solar irradiance occupies the previously unused camera.w lane');
  assert.ok(Array.from(uniformWrites.at(-1)!.slice(84, 88)).every((value, index) => Math.abs(value - [1, 0.25, 0.05, 2.5][index]) < 1e-6), 'thermal emission is passed through the per-body float32 uniform');
  assert.equal(buffers.find(buffer => buffer.label?.startsWith('Geodesic tile uniforms'))?.size, 416);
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
  assert.ok(source.includes('let radialOffsetM = (heightM * u.params.z + geologicalReliefM + geologicalOreReliefM) * u.params.w;'));
  assert.ok(source.includes('let local = input.direction * radiusRatio;'));
  assert.ok(source.includes('cross(dpdx(input.worldPosition), dpdy(input.worldPosition))'));
  assert.ok(source.includes('let geometricNormal = select(-candidateNormal, candidateNormal, dot(candidateNormal, radialNormal) >= 0.0);'));
  assert.ok(source.includes('0.28 * clamp(u.params.w, 0.0, 1.0)'), 'mapped normals must add fine detail without overriding displaced XYZ geometry');
  assert.ok(source.includes('out.uv = (pageCoord + vec2<f32>(0.5)) / pageSize;'));
  assert.ok(!source.includes('floor(input.uv * max(resolution - 1.0'));
});

test('initial geodesic cover draws ready page-backed tiles while remaining tiles upload', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  const readyBlock = source.slice(source.indexOf('const readyItems=targetItems.filter'), source.indexOf('return false;', source.indexOf('const readyItems=targetItems.filter')));
  assert.ok(source.includes('const readyItems=targetItems.filter(item=>item.layer!==undefined&&renderer.hasMesh(item.key));'));
  assert.ok(readyBlock.includes('this.drawTileStates(pass,readyItems'));
  assert.ok(readyBlock.includes('return true;'));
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
  assert.ok(source.includes('uniformData: new Float32Array(104)'));
  assert.ok(source.includes('const data = mesh.uniformData'));
  assert.ok(!source.includes('Array.from(draw.model).slice'));
  assert.ok(source.includes('occluderCount==0u||u.sunPosition.w<=0.0'));
  assert.ok(source.includes('i<occluderCount'));
});

test('runtime tile priorities participate in WebGPU surface upload ordering',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 assert.ok(source.includes('const runtimePriorityByKey = new Map(states.map(state => [state.tile.id.key, state.priority] as const));'));
 assert.ok(source.includes('(runtimePriorityByKey.get(tile.id.key) ?? 0)'));
 assert.ok(source.includes('(sourceKeys.has(tile.id.key) ? 1_000_000 : 0) +'));
 assert.ok(source.includes('-\n        tile.id.level * 100'));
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


test('active WebGPU backend culls scene geometry and reserves shared geodesic page capacity',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-backend.ts',import.meta.url),'utf8');
 assert.ok(source.includes('const visibleBodies = orderedBodies.filter(body =>'));
 assert.ok(source.includes('projectedRadiusPixels(body)>=5'));
 assert.ok(source.includes('isRenderSphereVisible(body.position,modelRadius(body.model),frame)'));
 assert.ok(source.includes('bodyRadius * shellScale, frame'));
 assert.ok(source.includes('isRenderSphereVisible(ringCenter, modelRadius(ringDraw.model), frame)'));
 assert.ok(source.includes('function modelRadius(model: ArrayLike<number>)'));
 assert.ok(source.includes('isSpherePotentiallyVisibleInFrustum('));
 assert.ok(source.includes('let remainingSurfaceBodies = surfaceBodies.length'));
 assert.ok(source.includes('remainingSurfaceBodies = Math.max(0, remainingSurfaceBodies - 1)'));
 assert.ok(source.includes('frame.geodesicTargetErrorPx'));
 assert.ok(source.includes('frame.geodesicSettings?.pageResolution'));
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
 for (const [id, response] of [[3,'0.16'],[4,'0.34'],[5,'0.52'],[6,'0.88'],[13,'0.26'],[15,'0.22'],[16,'0.48'],[17,'0.82'],[18,'0.30'],[19,'0.14'],[20,'0.78']] as const) {
  assert.ok(shader.includes(`materialId == ${id}`) && shader.includes(response), `material ${id} must have a dedicated roughness response`);
 }
 assert.ok(shader.includes('if (materialId == 18)'));
  for(const [id,response] of [[21,'roughness = min(roughness, 0.20)'],[22,'roughness = max(roughness, 0.68)'],[23,'roughness = max(roughness, 0.82)'],[24,'roughness = max(roughness, 0.58)'],[25,'roughness = max(roughness, 0.72)'],[26,'roughness = min(roughness, 0.46)']] as const)assert.ok(shader.includes(`materialId == ${id}`)&&shader.includes(response),`hydrothermal material ${id} must have dedicated PBR roughness`);
 assert.ok(shader.includes('let veinA = abs(sin(dot(p, vec3<f32>(17.0, 31.0, 13.0)) * 92.0'));
 assert.ok(shader.includes('let veinB = abs(sin(dot(p, vec3<f32>(29.0, 5.0, 23.0)) * 76.0'));
 assert.ok(shader.includes('let fissure = 1.0 - smoothstep(0.025, 0.095, min(veinA, veinB))'));
 assert.ok(shader.includes('@location(4) bodyLocalNormal: vec3<f32>'));
 assert.ok(shader.includes('out.bodyLocalNormal = normalize(input.normal)'));
 assert.ok(shader.includes('let p = normalize(input.bodyLocalNormal)'));
 assert.ok(!shader.includes('let p = normalize(geometricNormal)'));
 assert.ok(shader.includes('emissive = mix(moltenBase, hotFissure, fissure)'));
 assert.ok(shader.includes('Body-local geometric normals keep the molten fissure field continuous across geodesic tile seams.'));
 assert.ok(shader.includes('direct + ambientDiffuse + ambientSpecular + emissive + thermalRadiance'));
 assert.ok(shader.includes('thermalEmission: vec4<f32>'));
 assert.ok(shader.includes('thermalRadiance = u.thermalEmission.rgb * max(u.thermalEmission.w, 0.0)'));
});




test('geodesic surface forwards its profile baseline temperature into blackbody shading without changing tile generation',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [system,generator]=await Promise.all([
  readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/webgpu/webgpu-surface-runtime.ts',import.meta.url),'utf8')
 ]);
 assert.ok(system.includes('thermalEmissionForSurface(profile.temperatureK)'));
 assert.ok(system.includes('thermalEmission: regionalEmission ?? options.thermalEmission'), 'regional tile emission overrides the profile baseline while preserving it as fallback');
 assert.ok(system.includes('this.drawTileStates(pass,ready,renderer,viewProjection,body.model,profile.meanRadiusM,lightDirection,cameraPosition,{thermalEmission})'));
 assert.ok(generator.includes('requestTileMesh'));
 assert.ok(!system.includes('thermalTemperatureTexture'));
});


test('adaptive geodesic LOD remains reachable and diagnostics report the selected leaf count', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8');
  const drawStart = source.indexOf('  drawBody(');
  const drawEnd = source.indexOf('  private drawCanonicalRootFaces(', drawStart);
  assert.ok(drawStart >= 0 && drawEnd > drawStart, 'drawBody method must be present');
  const drawBody = source.slice(drawStart, drawEnd);
  const rangeGuard = drawBody.indexOf('if (!isSurfaceDetailInRange(cameraDistance))');
  const lodSelection = drawBody.indexOf('selectGeodesicLod({');
  const topologyCommit = drawBody.indexOf('topology.runtime.reconcile(');
  assert.ok(rangeGuard >= 0 && lodSelection > rangeGuard, 'in-range bodies must reach adaptive LOD selection');
  assert.ok(topologyCommit > lodSelection, 'selected LOD must be reconciled into the active topology');
  assert.ok(!drawBody.includes('drawCanonicalRootFaces('), 'drawBody must not unconditionally bypass adaptive LOD');
  assert.ok(drawBody.includes('projectedRadiusPx > 20 ? 560 : 20'), 'visible bodies must be eligible for the full 560-leaf target');
  assert.ok(source.includes('selectedTiles:topology.lastSelection?.tiles.length??states.length'), 'topology diagnostics must report the selected leaf count instead of a constant 20');
});


test('shared surface upload allowance is distributed across remaining visible bodies without starving later planets', () => {
  let remaining = 4;
  const allowances: number[] = [];
  for (const bodiesAfterCurrent of [2, 1, 0]) {
    const allowance = resolveSurfaceUploadAllowance(remaining, bodiesAfterCurrent);
    allowances.push(allowance);
    remaining -= allowance;
  }
  assert.deepEqual(allowances, [2, 1, 1]);
  assert.equal(remaining, 0);
  assert.equal(resolveSurfaceUploadAllowance(4, 3), 1);
  assert.equal(resolveSurfaceUploadAllowance(0, 2), 0);
  assert.equal(resolveSurfaceUploadAllowance(4, 0), 4);
});

test('a planet with no eligible uploads leaves its unused share available to later planets', () => {
  const firstShare = resolveSurfaceUploadAllowance(4, 2);
  const startedByFirstBody = 0;
  const afterFirstBody = 4 - startedByFirstBody;
  const secondShare = resolveSurfaceUploadAllowance(afterFirstBody, 1);
  assert.equal(firstShare, 2);
  assert.equal(secondShare, 2);
});


test('geodesic WGSL compilation failures include shader line and column', async () => {
  const device = {
    createShaderModule: () => ({
      getCompilationInfo: async () => ({
        messages: [{ type: 'error', lineNum: 12, linePos: 4, message: 'unexpected token' }]
      })
    })
  };
  await assert.rejects(
    WebGPUGeodesicSurfaceRenderer.create(device, { ready: true } as any),
    /WGSL compilation failed: geodesic shader:12:4: unexpected token/
  );
});


test('solid XYZ volume channels are bound as eight 3D textures and sampled inside physical brick bounds', async () => {
  const { readFile } = await import('node:fs/promises');
  const [source, system] = await Promise.all([
    readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-renderer.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts', import.meta.url), 'utf8')
  ]);
  for (const [binding, name] of [[7, 'solidDensityTex'], [8, 'solidTemperatureTex'], [9, 'solidPorosityTex'], [10, 'solidCompositionTex'], [11, 'solidFractionTex']] as const) {
    assert.ok(source.includes(`@group(0) @binding(${binding}) var ${name}: texture_3d<f32>;`));
  }
  assert.ok(source.includes('buffer: { type: \'uniform\', minBindingSize: 416 }'));
  assert.ok(source.includes('size: 416, usage: USAGE.UNIFORM'));
  assert.ok(source.includes('new Float32Array(104)'));
  assert.ok(source.includes('(input.bodyLocalPositionM - u.solidOrigin.xyz) / max(u.solidSpacing.xyz'));
  assert.ok(source.includes('all(sampleCoordinate >= vec3<f32>(0.0)) && all(sampleCoordinate <= dimensions - vec3<f32>(1.0))'));
  assert.ok(source.includes('textureLoad(solidDensityTex, samplePoint, 0).r'));
  assert.ok(source.includes('textureLoad(solidTemperatureTex, samplePoint, 0).r'));
  assert.ok(source.includes('textureLoad(solidPorosityTex, samplePoint, 0).r'));
  assert.ok(source.includes('textureLoad(solidCompositionTex, samplePoint, 0).r'));
  assert.ok(source.includes('textureLoad(solidFractionTex, samplePoint, 0).r'));
  assert.ok(source.includes('solidCoordinate >= vec3<f32>(0.0)'));
  assert.ok(source.includes('textureLoad(solidReliefTex, vec3<i32>(p0.x, p0.y, p0.z), 0).r'));
  assert.ok(source.includes('geologicalReliefM = mix(z0, z1, blend.z)'));
  assert.ok(source.includes('let patchEdgeFade = smoothstep(0.0, 2.0, edgeDistance)'));
  assert.ok(source.includes('geologicalReliefM *= patchEdgeFade'));
  assert.ok(source.includes('@group(0) @binding(12) var solidReliefTex: texture_3d<f32>;'));
  assert.ok(source.includes('@group(0) @binding(13) var solidPressureTex: texture_3d<f32>;'));
  assert.ok(source.includes('@group(0) @binding(14) var solidMineralizationTex: texture_3d<f32>;'));
  assert.ok(source.includes('let sampleMineralization = textureLoad(solidMineralizationTex, samplePoint, 0).r;'));
  assert.ok(source.includes('volumeMineralization *= inverseSampleCount'));
  assert.ok(source.includes('let oreExposure = smoothstep(0.12, 0.62, volumeMineralization) * 0.82'));
  assert.ok(source.includes('let samplePressure = textureLoad(solidPressureTex, samplePoint, 0).r;'));
  assert.ok(source.includes('volumePressure *= inverseSampleCount'));
  assert.ok(source.includes('let pressureContent = clamp(log2(max(volumePressure, 1.0)) / 48.0, 0.0, 1.0)'));
  assert.ok(source.includes('pressureTint * poreShade'));
  assert.ok(source.includes('{ binding: 13, visibility: 2, texture: { sampleType: \'unfilterable-float\', viewDimension: \'3d\' } }'));
  assert.ok(source.includes('{ binding: 14, visibility: 3, texture: { sampleType: \'unfilterable-float\', viewDimension: \'3d\' } }'));
  assert.ok(source.includes('{ binding: 12, visibility: 1, texture: { sampleType: \'unfilterable-float\', viewDimension: \'3d\' } }'));
  assert.ok(source.includes('let radialOffsetM = (heightM * u.params.z + geologicalReliefM + geologicalOreReliefM) * u.params.w'));
  assert.ok(source.includes('textureLoad(solidMineralizationTex, vec3<i32>(p0.x, p0.y, p0.z), 0).r'));
  assert.ok(source.includes('let surfaceOreConcentration = mix(mineralZ0, mineralZ1, blend.z)'));
  assert.ok(source.includes('let oreOutcrop = smoothstep(0.28, 0.78, surfaceOreConcentration)'));
  assert.ok(source.includes('geologicalOreReliefM = oreOutcrop * physicalOutcropScaleM * patchEdgeFade'));
  assert.ok(source.includes('let radialOffsetM = (heightM * u.params.z + geologicalReliefM + geologicalOreReliefM) * u.params.w;'), 'height, XYZ relief and ore outcrops must share the body-wide morph to avoid asynchronous tile cracks');
  assert.ok(source.includes('for (var sampleIndex = 0; sampleIndex < 4; sampleIndex += 1)'));
  assert.ok(source.includes('coordinate - normalize(input.bodyLocalNormal) * (f32(sampleIndex) * 0.5)'), 'half-voxel sampling must cover the shallow crust instead of skipping directly into deep material');
  assert.ok(source.includes('volumeTemperature *= inverseSampleCount'));
  assert.ok(source.includes('volumeDensity *= inverseSampleCount'));
  assert.ok(source.includes('volumeMask = clamp(sampleCount / 4.0, 0.0, 1.0)'));
  assert.ok(source.includes('let ironContent = clamp(volumeComposition, 0.0, 1.0)'));
  assert.ok(source.includes('let densityContent = clamp(volumeDensity / 15000.0, 0.0, 1.0)'));
  assert.ok(source.includes('let matrixTint = mix(vec3<f32>(0.76, 0.83, 0.91), vec3<f32>(1.22, 0.94, 0.72), ironContent)'));
  assert.ok(source.includes('baseColor = mix(baseColor, volumeMaterialColor, 0.72 * volumeMask)'));
  assert.ok(source.includes('let volumeRoughness = clamp(0.48 + volumePorosity * 0.44 - densityContent * 0.12, 0.12, 0.95)'));
  assert.ok(source.includes('roughness = mix(roughness, volumeRoughness, 0.42 * volumeMask)'));
  assert.ok(source.includes('emissive += volumeGlow + magmaFissureGlow'));
  assert.ok(source.includes('peakMeltContent = max(peakMeltContent, clamp(1.0 - sampleSolidFraction, 0.0, 1.0))'));
  assert.ok(source.includes('let meltContent = max(clamp(1.0 - volumeSolidFraction, 0.0, 1.0), peakMeltContent)'));
  assert.ok(source.includes('smoothstep(0.035, 0.34, meltContent)'));
  assert.ok(source.includes('volumeFissure = (1.0 - smoothstep(0.035, 0.12, min(fissureA, fissureB))) *'));
  assert.ok(source.includes('let magmaFissureGlow = vec3<f32>(3.2, 0.58, 0.045) * volumeFissure'));
  assert.ok(source.includes('vec3<f32>(1.48, 0.19, 0.018)'));
  assert.ok(system.includes('solidVolume: this.activeSolidVolume ?? undefined'));
});
