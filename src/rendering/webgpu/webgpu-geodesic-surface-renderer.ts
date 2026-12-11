import type { GeodesicTileMesh } from '../geodesic/tile-mesh.ts';
import type { WebGPUSurfacePageCache } from './webgpu-surface-page-cache.ts';
import type { ThermalEmission } from '../materials/thermal-emission.ts';
import type { SolidVolumeGpuLease } from './solid-volume-gpu-bridge.ts';

const USAGE = { COPY_DST: 0x0008, INDEX: 0x0010, VERTEX: 0x0020, UNIFORM: 0x0040 };
interface GpuMesh { positions: any; normals: any; uv: any; indices: any; uniform: any; uniformData: Float32Array; bindGroup: any; indexCount: number; }
export interface WebGPUGeodesicDraw {
  readonly viewProjection: ArrayLike<number>;
  readonly model: ArrayLike<number>;
  readonly radiusM: number;
  readonly pageLayer: number;
  readonly heightScale?: number;
  readonly albedoTint?: readonly [number, number, number];
  readonly lightDirection?: readonly [number, number, number];
  readonly lightIntensity?: number;
  readonly cameraPosition?: readonly [number, number, number];
  readonly pageResolution?: number;
  readonly gutter?: number;
  readonly sunPosition?: readonly [number, number, number];
  readonly sunRadius?: number;
  readonly shadowOccluders?: Float32Array;
  readonly shadowsEnabled?: boolean;
  /** Optional body-wide baseline emission; omitted values preserve the normal surface. */
  readonly thermalEmission?: ThermalEmission;
  readonly morph?: number;
  /** Частка дочірнього кольору під час піксельного переходу LOD. */
  readonly transitionAlpha?: number;
  /** Роль проходу під час переходу між рівнями деталізації. */
  readonly transitionRole?: 'source' | 'blend' | 'depth';
  /** Camera-local XYZ solid fields, sampled only inside their physical brick bounds. */
  readonly solidVolume?: SolidVolumeGpuLease;
}

/** WebGPU-only indexed geodesic tile pipeline using all five generated surface channels. */
export class WebGPUGeodesicSurfaceRenderer {
  private readonly pipeline: any;
  private readonly sourcePipeline: any;
  private readonly crossfadePipeline: any;
  private readonly depthPipeline: any;
  private readonly layout: any;
  private readonly sampler: any;
  private readonly emptySolidTexture: any;
  private readonly emptySolidView: any;
  private readonly meshes = new Map<string, GpuMesh>();
  private readonly retiredMeshes: GpuMesh[] = [];
  private disposed = false;

  private constructor(private readonly device: any, private readonly pages: WebGPUSurfacePageCache, pipeline: any, sourcePipeline: any, crossfadePipeline: any, depthPipeline: any, layout: any, sampler: any, emptySolidTexture: any, emptySolidView: any) {
    this.pipeline = pipeline;
    this.sourcePipeline = sourcePipeline;
    this.crossfadePipeline = crossfadePipeline;
    this.depthPipeline = depthPipeline;
    this.layout = layout;
    this.sampler = sampler;
    this.emptySolidTexture = emptySolidTexture;
    this.emptySolidView = emptySolidView;
  }

  static async create(device: any, pages: WebGPUSurfacePageCache, sampleCount: 1 | 4 = 1): Promise<WebGPUGeodesicSurfaceRenderer> {
    const shader = device.createShaderModule({ code: WGSL });
    const info = await shader.getCompilationInfo();
    const errors = info.messages.filter((item: any) => item.type === 'error');
    if (errors.length) {
      const details = errors.map((item: any) => {
        const location = Number.isInteger(item.lineNum)
          ? ':' + item.lineNum + ':' + (item.linePos ?? 1)
          : '';
        return 'geodesic shader' + location + ': ' + item.message;
      });
      throw new Error('WGSL compilation failed: ' + details.join('; '));
    }
    const layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: 3, buffer: { type: 'uniform', minBindingSize: 416 } },
      { binding: 1, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 2, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 3, visibility: 1, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 4, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 5, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 6, visibility: 2, sampler: { type: 'filtering' } },
      ...[7, 8, 9, 10, 11].map(binding => ({ binding, visibility: 3, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } })),
      { binding: 12, visibility: 1, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
      { binding: 13, visibility: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
      { binding: 14, visibility: 3, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } }
    ] });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const vertex = { module: shader, entryPoint: 'vs', buffers: [
      { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
      { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] },
      { arrayStride: 8, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }] }
    ] };
    const pipeline = await device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex,
      fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: sampleCount },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less-equal' }
    });
    // Батьківський шар задає колір, але не блокує дочірній рельєф за глибиною.
    const sourcePipeline = await device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex,
      fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: sampleCount },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' }
    });
    // Дочірній шар змішується з батьківським, перевіряючи глибину лише відносно інших об'єктів сцени.
    const crossfadePipeline = await device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex,
      fragment: { module: shader, entryPoint: 'fs', targets: [{
        format: 'rgba16float',
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
        }
      }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: sampleCount },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' }
    });
    // Після змішування окремо записуємо глибину цільової поверхні без повторного малювання кольору.
    const depthPipeline = await device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex,
      fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba16float', writeMask: 0 }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: sampleCount },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less-equal' }
    });
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    const emptySolidTexture = device.createTexture({ size: { width: 1, height: 1, depthOrArrayLayers: 1 }, dimension: '3d', format: 'r32float', usage: 0x0004 | 0x0002 });
    device.queue.writeTexture?.({ texture: emptySolidTexture }, new Float32Array([0]), { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1, depthOrArrayLayers: 1 });
    const emptySolidView = emptySolidTexture.createView({ dimension: '3d' });
    return new WebGPUGeodesicSurfaceRenderer(device, pages, pipeline, sourcePipeline, crossfadePipeline, depthPipeline, layout, sampler, emptySolidTexture, emptySolidView);
  }

  uploadMesh(mesh: GeodesicTileMesh, meshKey = mesh.tileKey): void {
    if (this.disposed) throw new Error('Geodesic renderer is disposed.');
    const previous = this.meshes.get(meshKey);
    if (previous) return;
    const make = (data: ArrayBufferView, usage: number) => {
      const buffer = this.device.createBuffer({ label: 'Geodesic tile ' + meshKey, size: Math.max(4, (data.byteLength + 3) & ~3), usage: usage | USAGE.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    };
    const uniform = this.device.createBuffer({ label: 'Geodesic tile uniforms ' + meshKey, size: 416, usage: USAGE.UNIFORM | USAGE.COPY_DST });
    const bindGroup = this.device.createBindGroup({ layout: this.layout, entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: this.pages.albedoView },
      { binding: 2, resource: this.pages.normalView },
      { binding: 3, resource: this.pages.heightView },
      { binding: 4, resource: this.pages.roughnessView },
      { binding: 5, resource: this.pages.materialView },
      { binding: 6, resource: this.sampler },
      ...[7, 8, 9, 10, 11, 12, 13, 14].map(binding => ({ binding, resource: this.emptySolidView }))
    ] });
    this.meshes.set(meshKey, {
      positions: make(mesh.directions, USAGE.VERTEX),
      normals: make(mesh.normals, USAGE.VERTEX),
      uv: make(mesh.textureCoordinates, USAGE.VERTEX),
      indices: make(mesh.indices, USAGE.INDEX),
      uniform, uniformData: new Float32Array(104), bindGroup, indexCount: mesh.indices.length
    });
  }

  hasMesh(tileKey: string): boolean { return this.meshes.has(tileKey); }

  meshKeysForBody(bodyId: string): string[] {
    const prefix = bodyId + '|';
    return [...this.meshes.keys()].filter(key => key.startsWith(prefix));
  }

  meshKeys(): string[] { return [...this.meshes.keys()]; }

  releaseMesh(tileKey: string): void {
    const mesh = this.meshes.get(tileKey);
    if (!mesh) return;
    // Буфери можуть бути вже записані в поточний command encoder; звільняємо їх лише після submit.
    this.retiredMeshes.push(mesh);
    this.meshes.delete(tileKey);
  }

  /** Викликається після queue.submit; GPU-ресурси звільняються після завершення всіх поданих команд. */
  afterSubmit(): void {
    if (this.retiredMeshes.length === 0) return;
    const retired = this.retiredMeshes.splice(0);
    const destroy = () => {
      for (const mesh of retired) {
        mesh.positions.destroy?.(); mesh.normals.destroy?.(); mesh.uv.destroy?.();
        mesh.indices.destroy?.(); mesh.uniform.destroy?.();
      }
    };
    const completion = this.device.queue.onSubmittedWorkDone;
    if (typeof completion !== 'function') { destroy(); return; }
    void completion.call(this.device.queue).then(destroy, destroy);
  }

  getMeshIndexCount(tileKey: string): number { return this.meshes.get(tileKey)?.indexCount ?? 0; }

  draw(pass: any, tileKey: string, draw: WebGPUGeodesicDraw): boolean {
    if (this.disposed) throw new Error('Geodesic renderer is disposed.');
    const mesh = this.meshes.get(tileKey);
    if (!mesh || !this.pages.ready || !Number.isInteger(draw.pageLayer) || draw.pageLayer < 0) return false;
    this.uniformFor(mesh, draw);
    const solidViews = draw.solidVolume?.views ?? [];
    const solidEntries = [7, 8, 9, 10, 11, 12, 13, 14].map((binding, index) => ({ binding, resource: solidViews[index]?.view ?? this.emptySolidView }));
    const bindGroup = draw.solidVolume ? this.device.createBindGroup({ layout: this.layout, entries: [
      { binding: 0, resource: { buffer: mesh.uniform } },
      { binding: 1, resource: this.pages.albedoView }, { binding: 2, resource: this.pages.normalView },
      { binding: 3, resource: this.pages.heightView }, { binding: 4, resource: this.pages.roughnessView },
      { binding: 5, resource: this.pages.materialView }, { binding: 6, resource: this.sampler }, ...solidEntries
    ] }) : mesh.bindGroup;
    const transitionAlpha = Math.max(0, Math.min(1, draw.transitionAlpha ?? 1));
    const role = draw.transitionRole;
    pass.setPipeline(role === 'source' ? this.sourcePipeline : role === 'depth' ? this.depthPipeline : role === 'blend' || transitionAlpha < 1 ? this.crossfadePipeline : this.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setVertexBuffer(0, mesh.positions);
    pass.setVertexBuffer(1, mesh.normals);
    pass.setVertexBuffer(2, mesh.uv);
    pass.setIndexBuffer(mesh.indices, 'uint32');
    pass.drawIndexed(mesh.indexCount, 1, 0, 0, 0);
    return true;
  }

  private uniformFor(mesh: GpuMesh, draw: WebGPUGeodesicDraw): any {
    const data = mesh.uniformData;
    for (let index = 0; index < 16; index++) {
      data[index] = Number(draw.model[index] ?? 0);
      data[16 + index] = Number(draw.viewProjection[index] ?? 0);
    }
    data.set([draw.radiusM, draw.pageLayer, draw.heightScale ?? 1, Math.max(0, Math.min(1, draw.morph ?? 1))], 32);
    const light = draw.lightDirection ?? [0.42, 0.76, 0.38];
    data.set([light[0], light[1], light[2], Math.max(0, Math.min(1, draw.transitionAlpha ?? 1))], 36);
    const camera = draw.cameraPosition ?? [0, 0, 0];
    data.set([camera[0], camera[1], camera[2], Math.max(0, draw.lightIntensity ?? 1)], 40);
    const resolution = draw.pageResolution ?? 1, gutter = draw.gutter ?? 0;
    const occluders = draw.shadowOccluders;
    let occluderCount = 0;
    if (occluders) for (let index = 3; index < 32; index += 4) if (occluders[index] > 0) occluderCount++;
    data.set([resolution, resolution + gutter * 2, occluderCount, 0], 44);
    const sun = draw.sunPosition ?? [0, 0, 0];
    data.set([sun[0], sun[1], sun[2], draw.shadowsEnabled === false ? 0 : (draw.sunRadius ?? 0)], 48);
    if (occluders) data.set(occluders.subarray(0, 32), 52);
    else data.fill(0, 52, 84);
    const volumeViews = draw.solidVolume?.views ?? [];
    const densityView = volumeViews[0];
    if (densityView) {
      data.set([densityView.originM[0], densityView.originM[1], densityView.originM[2], 1], 88);
      data.set([densityView.spacingM[0], densityView.spacingM[1], densityView.spacingM[2], 0], 92);
      data.set([densityView.dimensions[0], densityView.dimensions[1], densityView.dimensions[2], 0], 96);
      data.set([1, 0, 0, 0], 100);
    } else data.fill(0, 88, 104);
    const emission = draw.thermalEmission;
    data[84] = emission && Number.isFinite(emission.emissive[0]) ? Math.max(0, emission.emissive[0]) : 0;
    data[85] = emission && Number.isFinite(emission.emissive[1]) ? Math.max(0, emission.emissive[1]) : 0;
    data[86] = emission && Number.isFinite(emission.emissive[2]) ? Math.max(0, emission.emissive[2]) : 0;
    data[87] = emission && Number.isFinite(emission.emissiveIntensity) ? Math.max(0, emission.emissiveIntensity) : 0;
    this.device.queue.writeBuffer(mesh.uniform, 0, data);
    return mesh.uniform;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const mesh of this.meshes.values()) this.retiredMeshes.push(mesh);
    this.meshes.clear();
    this.afterSubmit();
    this.emptySolidTexture.destroy?.();
  }
}

const WGSL = `
struct U { model: mat4x4<f32>, vp: mat4x4<f32>, params: vec4<f32>, lightDirection: vec4<f32>, cameraPosition: vec4<f32>, pageInfo: vec4<f32>, sunPosition: vec4<f32>, shadowOccluders: array<vec4<f32>, 8>, thermalEmission: vec4<f32>, solidOrigin: vec4<f32>, solidSpacing: vec4<f32>, solidDimensions: vec4<f32>, solidInfo: vec4<f32>, };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var albedoTex: texture_2d_array<f32>;
@group(0) @binding(2) var normalTex: texture_2d_array<f32>;
@group(0) @binding(3) var heightTex: texture_2d_array<f32>;
@group(0) @binding(4) var roughTex: texture_2d_array<f32>;
@group(0) @binding(5) var materialTex: texture_2d_array<f32>;
@group(0) @binding(6) var surfaceSampler: sampler;
@group(0) @binding(7) var solidDensityTex: texture_3d<f32>;
@group(0) @binding(8) var solidTemperatureTex: texture_3d<f32>;
@group(0) @binding(9) var solidPorosityTex: texture_3d<f32>;
@group(0) @binding(10) var solidCompositionTex: texture_3d<f32>;
@group(0) @binding(11) var solidFractionTex: texture_3d<f32>;
@group(0) @binding(12) var solidReliefTex: texture_3d<f32>;
@group(0) @binding(13) var solidPressureTex: texture_3d<f32>;
@group(0) @binding(14) var solidMineralizationTex: texture_3d<f32>;

const PI: f32 = 3.141592653589793;
struct VIn { @location(0) direction: vec3<f32>, @location(1) normal: vec3<f32>, @location(2) uv: vec2<f32>, };
struct VOut {
  @builtin(position) clip: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) worldNormal: vec3<f32>,
  @location(2) @interpolate(flat) layer: i32,
  @location(3) worldPosition: vec3<f32>,
  @location(4) bodyLocalNormal: vec3<f32>,
  @location(5) bodyLocalPositionM: vec3<f32>,
};

@vertex fn vs(input: VIn) -> VOut {
  var out: VOut;
  let layer = i32(u.params.y);
  let resolution = max(u.pageInfo.x, 1.0);
  let pageSize = max(u.pageInfo.y, 1.0);
  let gutter = floor(max(pageSize - resolution, 0.0) * 0.5);
  // Keep the page coordinate continuous. Nearest-texel height loads made adjacent
  // geodesic patches choose different edge samples when page and mesh resolutions differ.
  let pageCoord = input.uv * max(resolution - 1.0, 0.0) + vec2<f32>(gutter);
  let pageSizeI = i32(pageSize);
  let sampleCoord = clamp(pageCoord, vec2<f32>(0.0), vec2<f32>(pageSize - 1.0));
  let p0 = vec2<i32>(floor(sampleCoord));
  let p1 = min(p0 + vec2<i32>(1), vec2<i32>(pageSizeI - 1));
  let blend = fract(sampleCoord);
  let h00 = textureLoad(heightTex, p0, layer, 0).r;
  let h10 = textureLoad(heightTex, vec2<i32>(p1.x, p0.y), layer, 0).r;
  let h01 = textureLoad(heightTex, vec2<i32>(p0.x, p1.y), layer, 0).r;
  let h11 = textureLoad(heightTex, p1, layer, 0).r;
  let heightM = mix(mix(h00, h10, blend.x), mix(h01, h11, blend.x), blend.y);
  // Smoothly interpolate the precomputed geological displacement field in XYZ.
  // Eight scalar loads avoid nearest-voxel steps without sampling five material channels.
  var geologicalReliefM = 0.0;
  var geologicalOreReliefM = 0.0;
  if (u.solidInfo.x > 0.5) {
    let solidCoordinate = (input.direction * u.params.x - u.solidOrigin.xyz) /
      max(u.solidSpacing.xyz, vec3<f32>(0.000001)) - normalize(input.normal) * 2.0;
    let solidDimensions = vec3<f32>(u.solidDimensions.xyz);
    if (all(solidCoordinate >= vec3<f32>(0.0)) &&
        all(solidCoordinate <= solidDimensions - vec3<f32>(1.0))) {
      let p0 = vec3<i32>(floor(solidCoordinate));
      let p1 = min(p0 + vec3<i32>(1), vec3<i32>(solidDimensions) - vec3<i32>(1));
      let blend = fract(solidCoordinate);
      let c000 = textureLoad(solidReliefTex, vec3<i32>(p0.x, p0.y, p0.z), 0).r;
      let c100 = textureLoad(solidReliefTex, vec3<i32>(p1.x, p0.y, p0.z), 0).r;
      let c010 = textureLoad(solidReliefTex, vec3<i32>(p0.x, p1.y, p0.z), 0).r;
      let c110 = textureLoad(solidReliefTex, vec3<i32>(p1.x, p1.y, p0.z), 0).r;
      let c001 = textureLoad(solidReliefTex, vec3<i32>(p0.x, p0.y, p1.z), 0).r;
      let c101 = textureLoad(solidReliefTex, vec3<i32>(p1.x, p0.y, p1.z), 0).r;
      let c011 = textureLoad(solidReliefTex, vec3<i32>(p0.x, p1.y, p1.z), 0).r;
      let c111 = textureLoad(solidReliefTex, vec3<i32>(p1.x, p1.y, p1.z), 0).r;
      let z0 = mix(mix(c000, c100, blend.x), mix(c010, c110, blend.x), blend.y);
      let z1 = mix(mix(c001, c101, blend.x), mix(c011, c111, blend.x), blend.y);
      geologicalReliefM = mix(z0, z1, blend.z);
      // Fade the camera-facing brick boundary over two voxels to avoid a
      // visible radial cliff where the sparse volume patch ends.
      let edgeDistance = min(
        min(min(solidCoordinate.x, solidCoordinate.y), solidCoordinate.z),
        min(min(solidDimensions.x - 1.0 - solidCoordinate.x,
               solidDimensions.y - 1.0 - solidCoordinate.y),
            solidDimensions.z - 1.0 - solidCoordinate.z)
      );
      let patchEdgeFade = smoothstep(0.0, 2.0, edgeDistance);
      geologicalReliefM *= patchEdgeFade;

      // Mineralization is a true geometry input as well as a fragment material.
      // Trilinear sampling keeps ore outcrops continuous across voxel boundaries.
      let m000 = textureLoad(solidMineralizationTex, vec3<i32>(p0.x, p0.y, p0.z), 0).r;
      let m100 = textureLoad(solidMineralizationTex, vec3<i32>(p1.x, p0.y, p0.z), 0).r;
      let m010 = textureLoad(solidMineralizationTex, vec3<i32>(p0.x, p1.y, p0.z), 0).r;
      let m110 = textureLoad(solidMineralizationTex, vec3<i32>(p1.x, p1.y, p0.z), 0).r;
      let m001 = textureLoad(solidMineralizationTex, vec3<i32>(p0.x, p0.y, p1.z), 0).r;
      let m101 = textureLoad(solidMineralizationTex, vec3<i32>(p1.x, p0.y, p1.z), 0).r;
      let m011 = textureLoad(solidMineralizationTex, vec3<i32>(p0.x, p1.y, p1.z), 0).r;
      let m111 = textureLoad(solidMineralizationTex, vec3<i32>(p1.x, p1.y, p1.z), 0).r;
      let mineralZ0 = mix(
        mix(m000, m100, blend.x),
        mix(m010, m110, blend.x), blend.y
      );
      let mineralZ1 = mix(
        mix(m001, m101, blend.x),
        mix(m011, m111, blend.x), blend.y
      );
      let surfaceOreConcentration = mix(mineralZ0, mineralZ1, blend.z);
      let oreOutcrop = smoothstep(0.28, 0.78, surfaceOreConcentration);
      let physicalOutcropScaleM = clamp(u.params.x * 0.0000025, 8.0, 32.0);
      geologicalOreReliefM = oreOutcrop * physicalOutcropScaleM * patchEdgeFade;
    }
  }
  // The height channel and XYZ geology both displace the actual radial mesh.
  let radialOffsetM = (heightM * u.params.z + geologicalReliefM + geologicalOreReliefM) * u.params.w;
  let radiusRatio = 1.0 + radialOffsetM / max(u.params.x, 1.0);
  let local = input.direction * radiusRatio;
  let world = u.model * vec4<f32>(local, 1.0);
  out.clip = u.vp * world;
  out.uv = (pageCoord + vec2<f32>(0.5)) / pageSize;
  out.worldNormal = normalize((u.model * vec4<f32>(input.normal, 0.0)).xyz);
  out.bodyLocalNormal = normalize(input.normal);
  out.bodyLocalPositionM = local * u.params.x;
  out.worldPosition = world.xyz;
  out.layer = layer;
  return out;
}

fn fresnelSchlick(cosTheta: f32, f0: vec3<f32>) -> vec3<f32> {
  return f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - clamp(cosTheta, 0.0, 1.0), 5.0);
}
fn distributionGGX(nDotH: f32, roughness: f32) -> f32 {
  let alpha = roughness * roughness;
  let alpha2 = alpha * alpha;
  let denominator = nDotH * nDotH * (alpha2 - 1.0) + 1.0;
  return alpha2 / max(PI * denominator * denominator, 0.000001);
}
fn geometrySchlickGGX(nDotV: f32, roughness: f32) -> f32 {
  let r = roughness + 1.0;
  let k = (r * r) * 0.125;
  return nDotV / max(nDotV * (1.0 - k) + k, 0.000001);
}
fn geometrySmith(nDotV: f32, nDotL: f32, roughness: f32) -> f32 {
  return geometrySchlickGGX(nDotV, roughness) * geometrySchlickGGX(nDotL, roughness);
}

fn angularDiskOverlap(sourceRadius:f32,occluderRadius:f32,separation:f32)->f32 {
 let r=max(sourceRadius,0.0000001);let q=max(occluderRadius,0.0000001);let d=max(0.0,separation);
 if(d>=r+q){return 0.0;} if(d<=abs(r-q)){if(q>=r){return 1.0;}return clamp(q*q/(r*r),0.0,1.0);}
 let x=clamp((d*d+r*r-q*q)/(2.0*d*r),-1.0,1.0);let y=clamp((d*d+q*q-r*r)/(2.0*d*q),-1.0,1.0);
 let area=r*r*acos(x)+q*q*acos(y)-0.5*sqrt(max(0.0,(-d+r+q)*(d+r-q)*(d-r+q)*(d+r+q)));
 return clamp(area/(PI*r*r),0.0,1.0);
}
fn shadowVisibility(worldPosition:vec3<f32>)->f32 {
 let occluderCount=u32(clamp(u.pageInfo.z,0.0,8.0));
 if(occluderCount==0u||u.sunPosition.w<=0.0){return 1.0;}
 let toSun=u.sunPosition.xyz-worldPosition;let sunDistance=length(toSun);
 if(sunDistance<=0.000001){return 1.0;}
 let sunDirection=toSun/sunDistance;let sunAngular=asin(clamp(u.sunPosition.w/sunDistance,0.0,0.999));var visibility=1.0;
 for(var i=0u;i<occluderCount;i=i+1u){
  let caster=u.shadowOccluders[i];if(caster.w<=0.0){continue;}
  let toCaster=caster.xyz-worldPosition;let distance=length(toCaster);
  if(distance<=0.000001||distance>=sunDistance){continue;}
  let angular=asin(clamp(caster.w/distance,0.0,0.999));let separation=acos(clamp(dot(sunDirection,toCaster/distance),-1.0,1.0));
  visibility*=1.0-angularDiskOverlap(sunAngular,angular,separation);if(visibility<0.001){return 0.0;}
 }
 return clamp(visibility,0.0,1.0);
}

@fragment fn fs(input: VOut) -> @location(0) vec4<f32> {
  let layer = input.layer;
  var baseColor = textureSample(albedoTex, surfaceSampler, input.uv, layer).rgb;
  var volumeTemperature = 0.0;
  var volumeDensity = 0.0;
  var volumePressure = 0.0;
  var volumePorosity = 0.0;
  var volumeComposition = 0.0;
  var volumeSolidFraction = 0.0;
  var volumeMineralization = 0.0;
  var peakMeltContent = 0.0;
  var peakTemperatureK = 0.0;
  var volumeFissure = 0.0;
  var volumeMask = 0.0;
  if (u.solidInfo.x > 0.5) {
    let coordinate = (input.bodyLocalPositionM - u.solidOrigin.xyz) / max(u.solidSpacing.xyz, vec3<f32>(0.000001));
    let dimensions = vec3<f32>(u.solidDimensions.xyz);
    var sampleCount = 0.0;
    // Integrate the upper crust at half-voxel intervals. The previous two-voxel
    // stride skipped most of the shallow material and sampled as deep as 57 km.
    for (var sampleIndex = 0; sampleIndex < 4; sampleIndex += 1) {
      let sampleCoordinate = coordinate - normalize(input.bodyLocalNormal) * (f32(sampleIndex) * 0.5);
      if (all(sampleCoordinate >= vec3<f32>(0.0)) && all(sampleCoordinate <= dimensions - vec3<f32>(1.0))) {
        let samplePoint = vec3<i32>(round(sampleCoordinate));
        let sampleDensity = textureLoad(solidDensityTex, samplePoint, 0).r;
        let samplePressure = textureLoad(solidPressureTex, samplePoint, 0).r;
        let sampleTemperature = textureLoad(solidTemperatureTex, samplePoint, 0).r;
        let samplePorosity = textureLoad(solidPorosityTex, samplePoint, 0).r;
        let sampleComposition = textureLoad(solidCompositionTex, samplePoint, 0).r;
        let sampleSolidFraction = textureLoad(solidFractionTex, samplePoint, 0).r;
        let sampleMineralization = textureLoad(solidMineralizationTex, samplePoint, 0).r;
        volumeDensity += sampleDensity;
        volumePressure += samplePressure;
        volumeTemperature += sampleTemperature;
        volumePorosity += samplePorosity;
        volumeComposition += sampleComposition;
        volumeSolidFraction += sampleSolidFraction;
        volumeMineralization += sampleMineralization;
        peakTemperatureK = max(peakTemperatureK, sampleTemperature);
        peakMeltContent = max(peakMeltContent, clamp(1.0 - sampleSolidFraction, 0.0, 1.0));
        sampleCount += 1.0;
      }
    }
    if (sampleCount > 0.0) {
      let inverseSampleCount = 1.0 / sampleCount;
      volumeDensity *= inverseSampleCount;
      volumePressure *= inverseSampleCount;
      volumeTemperature *= inverseSampleCount;
      volumePorosity *= inverseSampleCount;
      volumeComposition *= inverseSampleCount;
      volumeSolidFraction *= inverseSampleCount;
       volumeMineralization *= inverseSampleCount;
      volumeMask = clamp(sampleCount / 4.0, 0.0, 1.0);
      let ironContent = clamp(volumeComposition, 0.0, 1.0);
      let poreContent = clamp(volumePorosity, 0.0, 1.0);
      let densityContent = clamp(volumeDensity / 15000.0, 0.0, 1.0);
      let pressureContent = clamp(log2(max(volumePressure, 1.0)) / 48.0, 0.0, 1.0);
      let thermalContent = clamp((volumeTemperature - 500.0) / 5000.0, 0.0, 1.0);
      let matrixTint = mix(vec3<f32>(0.76, 0.83, 0.91), vec3<f32>(1.22, 0.94, 0.72), ironContent);
      let compactionTint = mix(vec3<f32>(0.82, 0.86, 0.90), vec3<f32>(1.04, 1.00, 0.94), densityContent);
      let pressureTint = mix(vec3<f32>(1.0), vec3<f32>(0.88, 0.92, 0.98), pressureContent * 0.18);
      let poreShade = 1.0 - poreContent * 0.32;
      let thermalTint = vec3<f32>(0.10, 0.025, 0.008) * thermalContent;
      let crustMaterialColor = baseColor * matrixTint * compactionTint * pressureTint * poreShade + thermalTint;
      let meltContent = max(clamp(1.0 - volumeSolidFraction, 0.0, 1.0), peakMeltContent);
      let magmaTint = smoothstep(0.035, 0.34, meltContent) * 0.96;
      let oreExposure = smoothstep(0.12, 0.62, volumeMineralization) * 0.82;
       let oreTint = mix(vec3<f32>(0.24, 0.16, 0.075), vec3<f32>(0.92, 0.62, 0.24), smoothstep(0.35, 0.82, volumeComposition));
       let mineralizedRock = mix(crustMaterialColor, oreTint, oreExposure);
       let volumeMaterialColor = mix(mineralizedRock, vec3<f32>(1.48, 0.19, 0.018), magmaTint);
      baseColor = mix(baseColor, volumeMaterialColor, 0.72 * volumeMask);
      // A body-local fissure pattern reveals only the regions backed by sampled molten XYZ material.
      let fissureA = abs(sin(dot(normalize(input.bodyLocalNormal), vec3<f32>(19.0, 7.0, 31.0)) * 118.0));
      let fissureB = abs(sin(dot(normalize(input.bodyLocalNormal), vec3<f32>(5.0, 29.0, 13.0)) * 83.0));
      volumeFissure = (1.0 - smoothstep(0.035, 0.12, min(fissureA, fissureB))) *
        smoothstep(0.16, 0.48, peakMeltContent) * volumeMask;
      baseColor = mix(baseColor, vec3<f32>(1.55, 0.24, 0.025), volumeFissure * 0.88);
    }
  }
  let encodedNormal = textureSample(normalTex, surfaceSampler, input.uv, layer).xyz * 2.0 - vec3<f32>(1.0);
  let mapNormal = normalize((u.model * vec4<f32>(encodedNormal, 0.0)).xyz);
  // Screen-space derivatives follow the actually displaced triangle surface.
  // Orient the derivative normal outward using the undeformed radial normal as a stable reference.
  let derivative = cross(dpdx(input.worldPosition), dpdy(input.worldPosition));
  let derivativeLength = length(derivative);
  let radialNormal = normalize(input.worldNormal);
  let candidateNormal = select(radialNormal, derivative / max(derivativeLength, 0.00000001), derivativeLength > 0.00000001);
  let geometricNormal = select(-candidateNormal, candidateNormal, dot(candidateNormal, radialNormal) >= 0.0);
  // Let the physically displaced triangle geometry drive the large-scale lighting;
  // retain the generated map normal only for fine surface detail.
  let normal = normalize(mix(geometricNormal, mapNormal, 0.28 * clamp(u.params.w, 0.0, 1.0)));
  let materialId = i32(round(textureSample(materialTex, surfaceSampler, input.uv, layer).r * 255.0));
  var roughness = clamp(textureSample(roughTex, surfaceSampler, input.uv, layer).r, 0.045, 1.0);
  // Porous, low-density crust scatters highlights differently from compact rock.
  if (volumeMask > 0.0) {
    let densityContent = clamp(volumeDensity / 15000.0, 0.0, 1.0);
    let volumeRoughness = clamp(0.48 + volumePorosity * 0.44 - densityContent * 0.12, 0.12, 0.95);
    roughness = mix(roughness, volumeRoughness, 0.42 * volumeMask);
  }
  // Geological materials receive distinct PBR responses without extra texture reads.
  if (materialId == 3) { roughness = min(roughness, 0.16); } // liquid water
  if (materialId == 4) { roughness = min(roughness, 0.34); } // exposed ice
  if (materialId == 5) { roughness = max(roughness, 0.52); } // cooled volcanic crust
  if (materialId == 6) { roughness = max(roughness, 0.88); } // loose desert sand
  if (materialId == 10) { roughness = max(roughness, 0.48); }
  if (materialId == 11) { roughness = max(roughness, 0.66); }
  if (materialId == 12) { roughness = min(roughness, 0.38); }
  if (materialId == 13) { roughness = min(roughness, 0.26); } // frost deposits
  if (materialId == 15) { roughness = min(roughness, 0.22); } // volatile frost
  if (materialId == 16) { roughness = max(roughness, 0.48); } // fractured terrain
  if (materialId == 17) { roughness = max(roughness, 0.82); } // vegetation canopy
  if (materialId == 18) { roughness = min(roughness, 0.30); } // exposed molten material
  if (materialId == 19) { roughness = min(roughness, 0.14); } // glassy cooled obsidian
  if (materialId == 20) { roughness = max(roughness, 0.78); } // fractured cooled basalt
   if (materialId == 21) { roughness = min(roughness, 0.20); } // hydrothermal quartz
   if (materialId == 22) { roughness = max(roughness, 0.68); } // hydrothermal iron oxide
   if (materialId == 23) { roughness = max(roughness, 0.82); } // hydrothermal sulfide
  if (materialId == 24) { roughness = max(roughness, 0.58); } // weathered carbonate
  if (materialId == 25) { roughness = max(roughness, 0.72); } // sulfate evaporite
  if (materialId == 26) { roughness = min(roughness, 0.46); } // compact salt crust
  var metallic = 0.0;
  if (materialId == 2) { metallic = 0.12; }
  if (materialId == 14) { metallic = 0.42; }
   if (materialId == 21) { metallic = 0.08; }
   if (materialId == 22) { metallic = 0.18; }
   if (materialId == 23) { metallic = 0.24; }
  let light = normalize(u.lightDirection.xyz);
  let view = normalize(u.cameraPosition.xyz - input.worldPosition);
  let halfVector = normalize(light + view);
  let nDotL = max(dot(normal, light), 0.0);
  let nDotV = max(dot(normal, view), 0.0001);
  let nDotH = max(dot(normal, halfVector), 0.0);
  let hDotV = max(dot(halfVector, view), 0.0);
  let f0 = mix(vec3<f32>(0.04), baseColor, metallic);
  let fresnel = fresnelSchlick(hDotV, f0);
  let distribution = distributionGGX(nDotH, roughness);
  let geometry = geometrySmith(nDotV, nDotL, roughness);
  let specular = (distribution * geometry * fresnel) / max(4.0 * nDotV * max(nDotL, 0.0001), 0.0001);
  let diffuseWeight = (vec3<f32>(1.0) - fresnel) * (1.0 - metallic);
  var materialColor = baseColor;
  if (materialId == 10) { materialColor *= vec3<f32>(0.96, 1.0, 1.04); }
  if (materialId == 11) { materialColor *= vec3<f32>(1.04, 1.0, 0.94); }
  if (materialId == 12) { materialColor *= vec3<f32>(1.10, 1.03, 0.90); }
   if (materialId == 21) { materialColor *= vec3<f32>(1.12, 1.14, 1.18); }
   if (materialId == 22) { materialColor *= vec3<f32>(1.12, 0.92, 0.72); }
   if (materialId == 23) { materialColor *= vec3<f32>(1.12, 1.02, 0.82); }
  if (materialId == 24) { materialColor *= vec3<f32>(1.08, 1.05, 0.94); }
  if (materialId == 25) { materialColor *= vec3<f32>(1.08, 1.04, 0.94); }
  if (materialId == 26) { materialColor *= vec3<f32>(1.08, 1.10, 1.16); }
  let diffuse = diffuseWeight * materialColor / PI;
  let direct = (diffuse + specular) * nDotL * shadowVisibility(input.worldPosition) * max(u.cameraPosition.w, 0.0);

  // Небесне заповнення зберігає читабельність нічного боку без фальшивого другого джерела світла.
  let hemisphere = mix(0.018, 0.075, clamp(normal.y * 0.5 + 0.5, 0.0, 1.0));
  let ambientDiffuse = baseColor * diffuseWeight * hemisphere * (1.0 - roughness * 0.22);
  let ambientSpecular = fresnel * (0.012 + (1.0 - roughness) * 0.018);
  var emissive = vec3<f32>(0.0);
  // Only explicit exposed magma emits light; ordinary volcanic rock and lava crust remain lit by stars.
  if (materialId == 18) {
    // Body-local geometric normals keep the molten fissure field continuous across geodesic tile seams.
    let p = normalize(input.bodyLocalNormal);
    let veinA = abs(sin(dot(p, vec3<f32>(17.0, 31.0, 13.0)) * 92.0
      + sin(dot(p, vec3<f32>(7.0, 11.0, 19.0)) * 37.0)));
    let veinB = abs(sin(dot(p, vec3<f32>(29.0, 5.0, 23.0)) * 76.0
      + sin(dot(p, vec3<f32>(13.0, 17.0, 3.0)) * 31.0)));
    let fissure = 1.0 - smoothstep(0.025, 0.095, min(veinA, veinB));
    let moltenBase = baseColor * vec3<f32>(1.35, 0.34, 0.055);
    let hotFissure = vec3<f32>(4.0, 1.12, 0.16) * (0.82 + 0.18 * clamp(baseColor.r, 0.0, 1.0));
    emissive = mix(moltenBase, hotFissure, fissure);
  }
  // The XYZ crust field contributes a restrained subsurface heat signal where its brick overlaps the visible surface.
  let volumeHeat = clamp((max(volumeTemperature, peakTemperatureK) - 700.0) / 2600.0, 0.0, 1.0) * volumeMask;
  let volumeGlow = vec3<f32>(1.0, 0.19, 0.025) * volumeHeat *
    (0.12 + clamp(volumeDensity / 15000.0, 0.0, 1.0) * 0.18) *
    (1.0 - clamp(volumeSolidFraction, 0.0, 1.0) * 0.35);
  let magmaFissureGlow = vec3<f32>(3.2, 0.58, 0.045) * volumeFissure;
  emissive += volumeGlow + magmaFissureGlow;
  // Thermal emission is independent of stellar illumination and remains visible on the night side.
  let thermalRadiance = u.thermalEmission.rgb * max(u.thermalEmission.w, 0.0);
  let radiance = direct + ambientDiffuse + ambientSpecular + emissive + thermalRadiance;
  return vec4<f32>(radiance, clamp(u.lightDirection.w, 0.0, 1.0));
}
`;
