import { surfaceHeightEnvelope, type SurfaceProfile } from '../geodesic/surface-tile.ts';
import { resolveBloomIterations } from './post-processing.ts';
import { resolveMsaaSamples, resolveRenderScale } from '../quality/quality-settings.ts';
import { WebGPUGeodesicSurfaceSystem, type WebGPUGeodesicSurfaceSettings } from './webgpu-geodesic-surface-system.ts';
import type { VirtualSurfaceManager } from '../geodesic/virtual-surface-manager.ts';
import { isSpherePotentiallyVisibleInFrustum } from '../geodesic/quadtree-selector.ts';
import { WEBGPU_ATMOSPHERE_WGSL } from './atmosphere-scattering.ts';
import { solarIrradianceForDisplay } from '../lighting/lighting-system.ts';
import { createVolumeAtmosphereBindGroupLayout, createVolumeAtmosphereEffectShader, createVolumeAtmosphereBindGroup, type VolumeAtmosphereGpuBindings } from './volume-atmosphere-bindings.ts';
import { prepareAtmosphereVolumeGpuColumn, type AtmosphereVolumeColumnRequest, type GpuAtmosphereColumnLease } from '../atmosphere/volume-atmosphere-bridge.ts';
import type { VolumeFieldBrick } from '../../planetary-simulation/contracts/volume-field.ts';
import type { VolumeFieldLodRequest } from '../../planetary-simulation/volume-field-residency.ts';
import { WebGPUVolumeBrickCache } from './webgpu-volume-brick-cache.ts';
import type { VolumeMaterialCatalog } from '../../planetary-simulation/volume-materials.ts';
import type { SolidVolumePatch } from '../../planetary-simulation/solid-volume-generator.ts';
import { prepareSolidVolumeGpuPatch as uploadSolidVolumeGpuPatch, type SolidVolumeGpuLease } from './solid-volume-gpu-bridge.ts';

/**
 * First native WebGPU sphere renderer.
 *
 * This module owns only WebGPU resources. Scene state, camera matrices and
 * body transforms are supplied by Solar3DView so physics remains single-source.
 * It intentionally does not wrap or call WebGL.
 */
/** Computes a shared VT allocation that can hold all visible solid-body root faces plus a bounded LOD reserve. */
export function resolveSurfacePageAllocation(pageResolution:number,solidBodyCount:number,maxArrayLayers:number,minimumBudgetBytes=0){
 const resolution=Number.isFinite(pageResolution)?Math.max(8,Math.floor(pageResolution)):128;
 const bodies=Number.isFinite(solidBodyCount)?Math.max(0,Math.floor(solidBodyCount)):0;
 const layers=Number.isFinite(maxArrayLayers)?Math.max(1,Math.min(1024,Math.floor(maxArrayLayers))):256;
 const pageSize=resolution+4;
 // Exactly twenty texture pages are budgeted per body; no Quadtree detail reserve.
 const maxPages=Math.min(layers,Math.max(20,bodies*20));
 const gpuBudgetBytes=Math.max(Number.isFinite(minimumBudgetBytes)?Math.max(0,minimumBudgetBytes):0,pageSize*pageSize*14*maxPages);
 return{maxPages,gpuBudgetBytes,requiredRootPages:bodies*20,pageBytes:pageSize*pageSize*14};
}

/** Підсумовує обмежене ковзне вікно часу кадру. */
export function summarizeFrameTimes(samples: readonly number[]) {
  const valid=samples.filter(value=>Number.isFinite(value)&&value>=0).slice().sort((a,b)=>a-b);
  if(!valid.length)return{sampleCount:0,averageMs:0,medianMs:0,p95Ms:0,peakMs:0,fps:0};
  const averageMs=valid.reduce((sum,value)=>sum+value,0)/valid.length;
  const medianMs=valid.length%2?valid[Math.floor(valid.length/2)]:(valid[valid.length/2-1]+valid[valid.length/2])/2;
  const percentile=(fraction:number)=>valid[Math.min(valid.length-1,Math.max(0,Math.ceil(valid.length*fraction)-1))];
  return{sampleCount:valid.length,averageMs,medianMs,p95Ms:percentile(.95),peakMs:valid[valid.length-1],fps:averageMs>0?1000/averageMs:0};
}

async function assertWgslCompiled(module: any, label: string): Promise<void> {
  const compilation = await module.getCompilationInfo();
  const errors = compilation.messages.filter((message: any) => message.type === 'error');
  if (!errors.length) return;
  const details = errors.map((message: any) => {
    const location = Number.isInteger(message.lineNum)
      ? `:${message.lineNum}:${message.linePos ?? 1}`
      : '';
    return label + location + ': ' + message.message;
  });
  throw new Error('WGSL compilation failed: ' + details.join('; '));
}

export interface SphereGeometryData {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint16Array;
}

export interface WebGPUBodyDraw {
  id: string;
  parentId?: string | null;
  model: ArrayLike<number>;
  position: readonly [number, number, number];
  color: readonly [number, number, number];
  star: boolean;
  kind: number;
  seed: number;
  waterFraction: number;
  iceFraction: number;
  ironFraction?: number;
  tectonicActivity?: number;
  volcanicActivity?: number;
  erosion?: number;
  gasGiant?: { type: number; bandStrength: number; stormStrength: number; jetCount: number; };
  detail?: number;
  lod: number;
  eclipseVisibility?: number;
  shadowOccluders?: Float32Array;
  shadowsEnabled?: boolean;
  ringShadow?: { innerRadiusAU: number; outerRadiusAU: number; opacity: number; };
  surfaceProfile?: SurfaceProfile;
  atmosphere?: { color: readonly [number, number, number]; intensity: number; thicknessRatio: number; mie: number; anisotropy: number; rayleighScaleHeightRatio: number; mieScaleHeightRatio: number; aerosols?: readonly { baseAltitudeRatio: number; topAltitudeRatio: number; scaleHeightRatio: number; extinctionTimesRadius: number; singleScatteringAlbedo: number; anisotropy: number; tint: readonly [number, number, number]; latitudeContrast?: number; longitudeContrast?: number; longitudePhase?: number; }[]; };
  clouds?: readonly { altitudeRatio: number; thicknessRatio: number; coverage: number; opacity: number; scale: number; wind: readonly [number, number]; erosion: number; banding: number; detail: number; tint: readonly [number, number, number]; singleScatteringAlbedo: number; anisotropy: number; verticalProfileExponent: number; verticalPeakOffset?: number; verticalWindShear?: number; latitudeContrast?: number; longitudeContrast?: number; longitudePhase?: number; edgeSoftness?: number; clearingStrength?: number; }[];
}

export interface WebGPUOrbitDraw { id: string; model: ArrayLike<number>; points: Float32Array; color: readonly [number, number, number]; opacity: number; }
export interface WebGPURingDraw { id: string; model: ArrayLike<number>; shadowOccluders?: Float32Array; sunPosition?: readonly [number, number, number]; sunRadius?: number; shadowsEnabled?: boolean; }

export interface WebGPUFrame {
  viewProjection: ArrayLike<number>;
  cameraPosition: ArrayLike<number>;
  cameraForward?: ArrayLike<number>;
  verticalFovRadians?: number;
  viewportWidthPx?: number;
  viewportHeightPx?: number;
  renderScale?: number;
  msaaSamples?: number;
  timeSeconds: number;
  atmosphereSamples?: number;
  cloudDetail?: number;
  bodies: readonly WebGPUBodyDraw[];
  /** Per-body sparse volume bindings; released after the frame is submitted. */
  volumeAtmosphere?: ReadonlyMap<string, VolumeAtmosphereGpuBindings>;
  /** Per-body solid XYZ GPU residency leases, held through this frame's submission. */
  solidVolumes?: ReadonlyMap<string, SolidVolumeGpuLease>;
  focusedBodyId?: string | null;
  orbits: readonly WebGPUOrbitDraw[];
  rings: readonly WebGPURingDraw[];
  sunPosition: readonly [number, number, number];
  sunRadius?: number;
  sunUv?: readonly [number, number];
  sunVisible?: boolean;
  geodesicSettings?: WebGPUGeodesicSurfaceSettings;
  geodesicTargetErrorPx?: number;
  postProcessing?: { bloom?: boolean; bloomThreshold?: number; bloomStrength?: number; bloomIterations?: number; exposure?: number; hdr?: boolean; toneMapping?: 'reinhard' | 'aces'; glare?: boolean; glareStrength?: number; lensFlare?: boolean; lensFlareStrength?: number; };
}

interface BodyGpuResources { uniform: any; bindGroup: any; }
interface MeshGpuResources { positions: any; normals: any; indices: any; indexCount: number; }
interface OrbitGpuResources { vertex: any; uniform: any; bindGroup: any; capacity: number; points: Float32Array | null; count: number; }
interface RingGpuResources { uniform: any; bindGroup: any; }

function rootPlanetSystemId(bodyId:string|undefined|null,bodies:ReadonlyMap<string,WebGPUBodyDraw>):string|null{
 if(!bodyId)return null;
 let body=bodies.get(bodyId);
 if(!body)return null;
 const visited=new Set<string>();
 while(body.parentId&&body.parentId!=='sun'){
  if(visited.has(body.id))return null;
  visited.add(body.id);
  const parent=bodies.get(body.parentId);
  if(!parent)return null;
  body=parent;
 }
 return body.parentId==='sun'?body.id:null;
}

/** Counts only bodies that can own solid geodesic terrain pages. Stars and giants use atmospheric/full-sphere rendering. */
export function isSolidSurfaceBody(body: Pick<WebGPUBodyDraw, 'surfaceProfile' | 'star'>): boolean {
  const profile = body.surfaceProfile;
  return !body.star && Boolean(profile && profile.kind !== 'gas-giant' && profile.kind !== 'ice-giant');
}

function modelRadius(model: ArrayLike<number>): number {
  return Math.hypot(Number(model[0]), Number(model[1]), Number(model[2]));
}

/** Консервативно відсікає тіла та оболонки поза камерою до створення GPU draw data. */
function isRenderSphereVisible(
  center: readonly [number, number, number],
  radius: number,
  frame: WebGPUFrame
): boolean {
  if (!Number.isFinite(radius) || radius <= 0) return true;
  const camera = [
    Number(frame.cameraPosition[0]) - center[0],
    Number(frame.cameraPosition[1]) - center[1],
    Number(frame.cameraPosition[2]) - center[2]
  ] as const;
  const forward=frame.cameraForward?[frame.cameraForward[0],frame.cameraForward[1],frame.cameraForward[2]] as const:[0,0,-1] as const;
  return isSpherePotentiallyVisibleInFrustum(
    camera,
    forward,
    radius,
    frame.verticalFovRadians ?? Math.PI / 3,
    frame.viewportWidthPx ?? 1,
    frame.viewportHeightPx ?? 1
  );
}

/** Builds the persistent base-colour sphere just below the lowest allowed generated relief. */
export function createSurfaceCoverageModel(model:ArrayLike<number>,profile:SurfaceProfile):Float32Array{
 const coverageModel=Float32Array.from(Array.from(model).slice(0,16));
 const envelope=surfaceHeightEnvelope(profile),radiusM=Math.max(1,profile.meanRadiusM);
 const coverageScale=Math.max(0.1,Math.min(0.99,1+envelope.minHeightM/radiusM-0.0001));
 for(const index of [0,1,2,4,5,6,8,9,10])coverageModel[index]*=coverageScale;
 return coverageModel;
}

const ZERO_SHADOW_OCCLUDERS = new Float32Array(32);
const BUFFER_USAGE = { COPY_DST: 0x0008, INDEX: 0x0010, VERTEX: 0x0020, UNIFORM: 0x0040 };
const TEXTURE_USAGE = { TEXTURE_BINDING: 0x0004, RENDER_ATTACHMENT: 0x0010 };
const POST_SHADER = `
struct U { params: vec4<f32>, optical: vec4<f32>, controls: vec4<f32>, };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> u: U;
@group(0) @binding(3) var bloom: texture_2d<f32>;
struct V { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32>, };
@vertex fn vs(@builtin(vertex_index) i:u32)->V {
 var p=array<vec2<f32>,3>(vec2<f32>(-1.0,-1.0),vec2<f32>(3.0,-1.0),vec2<f32>(-1.0,3.0));
 var o:V; let q=p[i]; o.pos=vec4<f32>(q,0.0,1.0); o.uv=vec2<f32>((q.x+1.0)*0.5,1.0-(q.y+1.0)*0.5); return o;
}
@fragment fn bright(v:V)->@location(0) vec4<f32>{
 let c=max(textureSample(src,samp,v.uv).rgb,vec3<f32>(0.0));
 let l=dot(c,vec3<f32>(0.2126,0.7152,0.0722));
 let threshold=max(u.params.x,0.0);let knee=max(threshold*0.5,0.0001);
 let soft=clamp((l-threshold+knee)/(2.0*knee),0.0,1.0);
 let contribution=max(l-threshold,0.0)+soft*soft*knee;
 return vec4<f32>(c*(contribution/max(l,0.0001)),1.0);
}
@fragment fn blur(v:V)->@location(0) vec4<f32>{
 let d=u.params.yz; var c=textureSample(src,samp,v.uv).rgb*0.227027;
 c+=textureSample(src,samp,v.uv+d*1.384615).rgb*0.316216;
 c+=textureSample(src,samp,v.uv-d*1.384615).rgb*0.316216;
 c+=textureSample(src,samp,v.uv+d*3.230769).rgb*0.070270;
 c+=textureSample(src,samp,v.uv-d*3.230769).rgb*0.070270;
 return vec4<f32>(c,1.0);
}
fn aces(x:vec3<f32>)->vec3<f32>{return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14),vec3<f32>(0.0),vec3<f32>(1.0));}
fn halo(p:vec2<f32>,c:vec2<f32>,k:f32)->f32{let d=p-c;return exp(-dot(d,d)*k);}
@fragment fn composite(v:V)->@location(0) vec4<f32>{
 var h=textureSample(src,samp,v.uv).rgb+textureSample(bloom,samp,v.uv).rgb*u.optical.x;
 let sun=u.optical.yz; let visible=u.optical.w; let d=v.uv-sun; let r=length(d);
 if(visible>0.0 && u.controls.z>0.0){
  let a=atan2(d.y,d.x); let rays=pow(abs(cos(a*4.0)),32.0)*exp(-r*48.0);
  let streak=(exp(-abs(d.x)*900.0)+exp(-abs(d.y)*900.0))*exp(-r*34.0);
  h+=vec3<f32>(1.0,0.79,0.53)*(rays*0.16+streak*0.035+halo(v.uv,sun,10500.0)*0.18)*u.controls.z*visible;
 }
 if(visible>0.0 && u.controls.w>0.0){
  let axis=vec2<f32>(0.5)-sun;
  let ghosts=halo(v.uv,sun+axis*0.48,2600.0)*0.18+halo(v.uv,sun+axis*0.92,4200.0)*0.12+halo(v.uv,sun-axis*0.32,6500.0)*0.08;
  let streak2=exp(-abs(v.uv.y-sun.y)*1800.0)*exp(-abs(v.uv.x-sun.x)*28.0);
  h+=vec3<f32>(0.48,0.68,1.0)*(ghosts+streak2*0.035)*u.controls.w*visible;
 }
 h*=max(0.0,u.params.w);
 var mapped=h;
 if(u.controls.x<0.5){mapped=clamp(h,vec3<f32>(0.0),vec3<f32>(1.0));}
 else if(u.controls.y>0.5){mapped=aces(h);}
 else{mapped=h/(vec3<f32>(1.0)+h);}
 return vec4<f32>(pow(max(mapped,vec3<f32>(0.0)),vec3<f32>(1.0/2.2)),1.0);
}
`;

export function createSphereGeometry(latitudeSegments: number, longitudeSegments: number): SphereGeometryData {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (let y = 0; y <= latitudeSegments; y++) {
    const phi = y / latitudeSegments * Math.PI;
    for (let x = 0; x <= longitudeSegments; x++) {
      const theta = x / longitudeSegments * Math.PI * 2;
      const p: [number, number, number] = [
        -Math.cos(theta) * Math.sin(phi),
        Math.cos(phi),
        Math.sin(theta) * Math.sin(phi)
      ];
      positions.push(...p);
      normals.push(...p);
    }
  }
  for (let y = 0; y < latitudeSegments; y++) {
    for (let x = 0; x < longitudeSegments; x++) {
      const a = y * (longitudeSegments + 1) + x;
      const b = a + longitudeSegments + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint16Array(indices)
  };
}

const RING_SHADER = `
struct RingUniforms { viewProjection: mat4x4<f32>, model: mat4x4<f32>, color: vec4<f32>, params: vec4<f32>, sunPosition: vec4<f32>, shadowOccluders: array<vec4<f32>, 8>, };
@group(0) @binding(0) var<uniform> ring: RingUniforms;
struct VertexInput { @location(0) position: vec3<f32>, };
struct VertexOutput { @builtin(position) clipPosition: vec4<f32>, @location(0) localPosition: vec3<f32>, @location(1) worldPosition: vec3<f32>, };
@vertex fn vertexMain(input: VertexInput) -> VertexOutput { var output: VertexOutput; output.localPosition=input.position; let world=ring.model*vec4<f32>(input.position,1.0); output.worldPosition=world.xyz; output.clipPosition=ring.viewProjection*world; return output; }
fn diskOverlap(sourceRadius:f32,occluderRadius:f32,separation:f32)->f32 {
 let r=max(sourceRadius,0.0000001);let q=max(occluderRadius,0.0000001);let d=max(0.0,separation);
 if(d>=r+q){return 0.0;} if(d<=abs(r-q)){if(q>=r){return 1.0;}return clamp(q*q/(r*r),0.0,1.0);}
 let x=clamp((d*d+r*r-q*q)/(2.0*d*r),-1.0,1.0);let y=clamp((d*d+q*q-r*r)/(2.0*d*q),-1.0,1.0);
 let area=r*r*acos(x)+q*q*acos(y)-0.5*sqrt(max(0.0,(-d+r+q)*(d+r-q)*(d-r+q)*(d+r+q)));
 return clamp(area/(3.14159265*r*r),0.0,1.0);
}
fn ringLightVisibility(worldPosition:vec3<f32>,sunDirection:vec3<f32>,sunDistance:f32)->f32 {
 if(ring.params.w<0.5||ring.sunPosition.w<=0.0){return 1.0;}
 let sunAngular=asin(clamp(ring.sunPosition.w/sunDistance,0.0,0.999));let center=ring.model[3].xyz;
 let planetRadius=length(ring.model[0].xyz)*ring.params.z;let toPlanet=center-worldPosition;let planetDistance=length(toPlanet);var visibility=1.0;
 if(planetDistance>0.000001&&planetDistance<sunDistance){let angular=asin(clamp(planetRadius/planetDistance,0.0,0.999));let separation=acos(clamp(dot(sunDirection,toPlanet/planetDistance),-1.0,1.0));visibility*=1.0-diskOverlap(sunAngular,angular,separation);}
 for(var i=0u;i<8u;i=i+1u){let caster=ring.shadowOccluders[i];if(caster.w<=0.0){continue;}let toCaster=caster.xyz-worldPosition;let distance=length(toCaster);if(distance<=0.000001||distance>=sunDistance){continue;}let angular=asin(clamp(caster.w/distance,0.0,0.999));let separation=acos(clamp(dot(sunDirection,toCaster/distance),-1.0,1.0));visibility*=1.0-diskOverlap(sunAngular,angular,separation);}
 return clamp(visibility,0.0,1.0);
}
@fragment fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
 let radius=length(input.localPosition.xz);let edge=smoothstep(ring.params.x,ring.params.x+0.012,radius)*(1.0-smoothstep(0.985,1.0,radius));
 let bands=0.72+0.16*sin(radius*410.0)+0.08*sin(radius*1270.0)+0.04*sin(radius*2830.0);let division=1.0-0.82*smoothstep(0.003,0.012,abs(radius-0.78));
 let alpha=ring.params.y*edge*bands*division;if(alpha<0.012){discard;}
 let toSun=ring.sunPosition.xyz-input.worldPosition;let sunDistance=length(toSun);let sunDirection=toSun/max(sunDistance,0.000001);
 let normal=normalize(ring.model[1].xyz);let incidence=abs(dot(normal,sunDirection));let shadow=ringLightVisibility(input.worldPosition,sunDirection,sunDistance);
 return vec4<f32>(ring.color.rgb*(0.62+0.38*bands)*(0.045+incidence*shadow*0.955)*max(ring.color.w,0.0),alpha);
}
`;

const ORBIT_SHADER = `
struct OrbitUniforms { viewProjection: mat4x4<f32>, model: mat4x4<f32>, color: vec4<f32>, };
@group(0) @binding(0) var<uniform> orbit: OrbitUniforms;
struct VertexInput { @location(0) position: vec3<f32>, };
@vertex fn vertexMain(input: VertexInput) -> @builtin(position) vec4<f32> { return orbit.viewProjection * orbit.model * vec4<f32>(input.position, 1.0); }
@fragment fn fragmentMain() -> @location(0) vec4<f32> { return orbit.color; }
`;

const SHADER = `
struct BodyUniforms {
  model: mat4x4<f32>,
  viewProjection: mat4x4<f32>,
  color: vec4<f32>,
  lightAndEmission: vec4<f32>,
  material: vec4<f32>,
  surfaceParams: vec4<f32>,
  cameraPosition: vec4<f32>,
  lighting: vec4<f32>,
  sunPosition: vec4<f32>,
  shadowOccluders: array<vec4<f32>, 8>,
  ringParams: vec4<f32>,
  effectParams: array<vec4<f32>, 12>,
};

@group(0) @binding(0) var<uniform> body: BodyUniforms;

struct VertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
};

struct VertexOutput {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) worldNormal: vec3<f32>,
  @location(1) lightDirection: vec3<f32>,
  @location(2) localDirection: vec3<f32>,
  @location(3) worldPosition: vec3<f32>,
};

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  var displacedPosition = input.position;
  let kind = body.material.x;
  if (body.lightAndEmission.w >= -0.5 && body.lightAndEmission.w < 0.5 && !(kind > 2.5 && kind < 4.5)) {
    let detailScale = max(0.35, body.lighting.w);
    let broadRelief = noise3(input.position * (8.0 * detailScale));
    let fineRelief = noise3(input.position * (27.0 * detailScale));
    let surfaceAge = select(clamp(body.ringParams.x, 0.0, 1.0), 0.0, body.ringParams.w > 0.5);
    let resurfacing = clamp(body.surfaceParams.y * 0.62 + body.surfaceParams.z * 0.9 + body.surfaceParams.w * 0.18, 0.0, 1.0);
    var impactRelief = 0.0;
    // Preserve the known-good lunar relief only. A second displacement field on
    // every other fallback sphere produced needle-like silhouettes.
    if (body.ringParams.z > 0.5 && surfaceAge > 0.001) {
      let impactField = fbm3(input.position * (18.0 + surfaceAge * 30.0));
      let impactBasin = 1.0 - smoothstep(0.30, 0.56, impactField);
      let impactRim = smoothstep(0.44, 0.64, impactField) * (1.0 - smoothstep(0.72, 0.90, impactField));
      impactRelief = (impactRim * 0.75 - impactBasin * 0.55) * surfaceAge * (1.0 - resurfacing * 0.72);
    }
    var reliefScale = 0.0016;
    if (kind > 7.5 && kind < 8.5) { reliefScale = 0.0040; }
    else if (kind > 6.5 && kind < 7.5) { reliefScale = 0.0024; }
    else if (kind > 4.5 && kind < 5.5) { reliefScale = 0.00055; }
    reliefScale *= 0.55 + clamp(body.surfaceParams.y, 0.0, 1.0) * 0.45;
    let elevation = (broadRelief - 0.5) * 0.7 + (fineRelief - 0.5) * 0.3 + impactRelief * 0.55;
    displacedPosition = input.position * (1.0 + elevation * reliefScale);
  }
  let world = body.model * vec4<f32>(displacedPosition, 1.0);
  output.clipPosition = body.viewProjection * world;
  output.worldNormal = normalize((body.model * vec4<f32>(input.normal, 0.0)).xyz);
  output.lightDirection = normalize(body.lightAndEmission.xyz);
  output.localDirection = input.normal;
  output.worldPosition = world.xyz;
  return output;
}

fn hash3(p: vec3<f32>) -> f32 {
  return fract(sin(dot(p, vec3<f32>(127.1, 311.7, 74.7)) + body.material.y * 19.19) * 43758.5453);
}
fn noise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec3<f32>(3.0) - 2.0 * f);
  let a = mix(hash3(i), hash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x);
  let b = mix(hash3(i + vec3<f32>(0.0, 1.0, 0.0)), hash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x);
  let c = mix(hash3(i + vec3<f32>(0.0, 0.0, 1.0)), hash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x);
  let d = mix(hash3(i + vec3<f32>(0.0, 1.0, 1.0)), hash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x);
  return mix(mix(a, b, u.y), mix(c, d, u.y), u.z);
}
fn fbm3(p: vec3<f32>) -> f32 {
  var q = p;
  var amplitude = 0.5;
  var value = 0.0;
  for (var octave = 0; octave < 5; octave = octave + 1) {
    value += amplitude * noise3(q);
    q = q * 2.03 + vec3<f32>(13.1, 7.7, 19.3);
    amplitude *= 0.5;
  }
  return value;
}

fn angularDiskOverlap(sourceRadius: f32, occluderRadius: f32, separation: f32) -> f32 {
  let r = max(sourceRadius, 0.0000001); let q = max(occluderRadius, 0.0000001); let d = max(0.0, separation);
  if (d >= r + q) { return 0.0; }
  if (d <= abs(r - q)) { if (q >= r) { return 1.0; } return clamp((q * q) / (r * r), 0.0, 1.0); }
  let x = clamp((d * d + r * r - q * q) / (2.0 * d * r), -1.0, 1.0);
  let y = clamp((d * d + q * q - r * r) / (2.0 * d * q), -1.0, 1.0);
  let area = r * r * acos(x) + q * q * acos(y) - 0.5 * sqrt(max(0.0, (-d + r + q) * (d + r - q) * (d - r + q) * (d + r + q)));
  return clamp(area / (3.14159265 * r * r), 0.0, 1.0);
}
fn planetaryHorizonVisibility(samplePosition: vec3<f32>, sunDirection: vec3<f32>, sunDistance: f32, planetCenter: vec3<f32>, planetRadius: f32) -> f32 {
  let sampleOffset = samplePosition - planetCenter;
  let sampleRadius = max(length(sampleOffset), planetRadius + 0.000001);
  let toPlanetDirection = -sampleOffset / sampleRadius;
  let planetAngularRadius = asin(clamp(planetRadius / sampleRadius, 0.0, 0.999999));
  let sunAngularRadius = asin(clamp(body.lighting.z / max(sunDistance, 0.000001), 0.0, 0.999999));
  let separation = acos(clamp(dot(normalize(sunDirection), toPlanetDirection), -1.0, 1.0));
  return 1.0 - angularDiskOverlap(sunAngularRadius, planetAngularRadius, separation);
}
fn surfaceShadowVisibility(worldPosition: vec3<f32>) -> f32 {
  if (body.sunPosition.w < 0.5) { return 1.0; }
  let toSun = body.sunPosition.xyz - worldPosition;
  let sunDistance = length(toSun);
  if (sunDistance <= 0.000001) { return 1.0; }
  let lightDirection = toSun / sunDistance;
  let sunAngularRadius = asin(clamp(body.lighting.z / sunDistance, 0.0, 0.999));
  var visibility = 1.0;
  for (var index = 0u; index < 8u; index = index + 1u) {
    let occluder = body.shadowOccluders[index];
    if (occluder.w <= 0.0) { continue; }
    let toOccluder = occluder.xyz - worldPosition;
    let distance = length(toOccluder);
    if (distance <= 0.000001 || distance >= sunDistance) { continue; }
    let direction = toOccluder / distance;
    let angularRadius = asin(clamp(occluder.w / distance, 0.0, 0.999));
    let separation = acos(clamp(dot(lightDirection, direction), -1.0, 1.0));
    visibility *= 1.0 - angularDiskOverlap(sunAngularRadius, angularRadius, separation);
    if (visibility < 0.001) { return 0.0; }
  }
  if (body.ringParams.w > 0.5) {
    let center = body.model[3].xyz;
    let normal = normalize(body.model[1].xyz);
    let denominator = dot(lightDirection, normal);
    if (abs(denominator) > 0.000001) {
      let distance = dot(center - worldPosition, normal) / denominator;
      if (distance > 0.000001 && distance < sunDistance) {
        let radial = length(worldPosition + lightDirection * distance - center);
        if (radial > body.ringParams.x && radial < body.ringParams.y) {
          let t = (radial - body.ringParams.x) / max(body.ringParams.y - body.ringParams.x, 0.000001);
          visibility *= 1.0 - clamp(body.ringParams.z * (0.65 + 0.35 * sin(t * 800.0)), 0.0, 0.98);
        }
      }
    }
  }
  return clamp(visibility, 0.0, 1.0);
}
${WEBGPU_ATMOSPHERE_WGSL}

fn cloudVortexWarp(direction: vec3<f32>) -> vec3<f32> {
  let centerA = normalize(vec3<f32>(0.31, 0.62, -0.72));
  let centerB = normalize(vec3<f32>(-0.78, -0.24, 0.57));
  let tangentA = direction - centerA * dot(direction, centerA);
  let tangentB = direction - centerB * dot(direction, centerB);
  let tangentDirA = tangentA / max(length(tangentA), 0.0001);
  let tangentDirB = tangentB / max(length(tangentB), 0.0001);
  let distanceA = acos(clamp(dot(direction, centerA), -1.0, 1.0));
  let distanceB = acos(clamp(dot(direction, centerB), -1.0, 1.0));
  let influenceA = exp(-distanceA * distanceA / 0.1152);
  let influenceB = exp(-distanceB * distanceB / 0.1764);
  let swirlA = cross(centerA, tangentDirA) * sin(distanceA * 23.0) * influenceA;
  let swirlB = cross(centerB, tangentDirB) * sin(distanceB * 17.0 + 1.2) * influenceB;
  return swirlA * 0.72 + swirlB * 0.58;
}

fn cloudVerticalEnvelope(verticalCoordinate: f32, peakOffset: f32, profileExponent: f32) -> f32 {
  let verticalPeak = clamp(0.5 + peakOffset * 0.45, 0.08, 0.92);
  let shapedVerticalCoordinate = select(
    0.5 * verticalCoordinate / verticalPeak,
    0.5 + 0.5 * (verticalCoordinate - verticalPeak) / max(1.0 - verticalPeak, 0.0001),
    verticalCoordinate >= verticalPeak
  );
  return pow(max(sin(shapedVerticalCoordinate * 3.14159265), 0.0), profileExponent);
}

fn cloudField(direction: vec3<f32>, drift: vec3<f32>, verticalCoordinate: f32, scale: f32, coverage: f32, erosion: f32, banding: f32, distribution: vec4<f32>, transition: vec4<f32>) -> f32 {
  let shearOffset = (clamp(verticalCoordinate, 0.0, 1.0) - 0.5) * distribution.w;
  let p = direction * scale + drift + vec3<f32>(shearOffset, 0.0, -shearOffset * 0.62);
  let warp = vec3<f32>(
    fbm3(p * 0.41 + vec3<f32>(17.0, 3.0, 11.0)),
    fbm3(p * 0.41 + vec3<f32>(5.0, 23.0, 7.0)),
    fbm3(p * 0.41 + vec3<f32>(13.0, 9.0, 29.0))
  ) - vec3<f32>(0.5);
  let vortexWarp = cloudVortexWarp(direction) * scale * 0.22;
  let warped = p + warp * 1.65 + vortexWarp;
  let macroShape = fbm3(warped);
  let mesoShape = fbm3(warped * 2.8 + vec3<f32>(4.7, 12.1, 8.3));
  let fineShape = fbm3(warped * 6.4 + vec3<f32>(19.2, 2.4, 15.6));
  let billow = macroShape * 0.57 + mesoShape * 0.30 + fineShape * 0.13;
  let broadClearings = fbm3(direction * (scale * 0.31) + vec3<f32>(31.0, 7.0, 19.0));
  let mesoscaleClearings = fbm3(direction * (scale * 0.18) + vec3<f32>(13.0, 37.0, 5.0)) * 0.68
    + fbm3(direction * (scale * 0.47) + vec3<f32>(41.0, 3.0, 23.0)) * 0.32;
  let clearingMask = smoothstep(0.24, 0.76, mesoscaleClearings);
  let clearingStrength = clamp(transition.y, 0.0, 0.8);
  let eroded = billow - (1.0 - fineShape) * erosion * 0.19
    - max(0.0, 0.48 - broadClearings) * 0.16
    - (1.0 - clearingMask) * clearingStrength * 0.22;
  let latitude = direction.y;
  let zonalWave = sin(latitude * 54.0 + macroShape * 3.4) * 0.58 + sin(latitude * 112.0 + mesoShape * 2.1) * 0.27 + sin(latitude * 21.0 + fineShape * 1.7) * 0.15;
  let jetEdges = smoothstep(-0.7, 0.7, zonalWave);
  let latitudeBands = mix(0.52 + 0.48 * cos(latitude * 42.0 + macroShape * 5.0), jetEdges, 0.72);
  let bandModulation = mix(1.0, 0.34 + latitudeBands * 1.12, banding);
  let latitudeShape = sqrt(max(0.0, 1.0 - latitude * latitude));
  let latitudeBias = 1.0 + distribution.x * (2.0 * latitudeShape * latitudeShape - 1.0);
  let longitude = atan2(direction.z, direction.x);
  let longitudePhase = distribution.z + (drift.x + drift.z) * 2.0;
  let longitudeWave = sin(longitude * 3.0 + longitudePhase) * 0.68 + sin(longitude * 7.0 - longitudePhase * 0.6) * 0.32;
  let longitudeBias = 1.0 + distribution.y * longitudeWave;
  let spatialBias = clamp(latitudeBias * longitudeBias, 0.2, 1.8);
  let threshold = 0.42 + (0.5 - clamp(coverage, 0.02, 0.98)) * 0.34;
  let edgeSoftness = clamp(transition.x, 0.025, 0.35);
  return smoothstep(threshold - edgeSoftness, threshold + edgeSoftness, eroded) * bandModulation * spatialBias;
}


fn angularStorm(direction: vec3<f32>, center: vec3<f32>, radius: f32) -> f32 {
  let distance = acos(clamp(dot(normalize(direction), normalize(center)), -1.0, 1.0));
  return 1.0 - smoothstep(radius * 0.62, radius, distance);
}

fn gasStormField(direction: vec3<f32>, gasType: f32, strength: f32) -> f32 {
  let jupiterCenter = vec3<f32>(cos(-0.34) * cos(-0.62), sin(-0.34), cos(-0.34) * sin(-0.62));
  let neptuneCenter = vec3<f32>(cos(-0.28) * cos(0.92), sin(-0.28), cos(-0.28) * sin(0.92));
  let saturnCenter = vec3<f32>(cos(0.12) * cos(2.2), sin(0.12), cos(0.12) * sin(2.2));
  let uranusCenter = vec3<f32>(cos(-0.18) * cos(-1.8), sin(-0.18), cos(-0.18) * sin(-1.8));
  let jupiterStorm = angularStorm(direction, jupiterCenter, 0.31);
  let neptuneStorm = angularStorm(direction, neptuneCenter, 0.24);
  let saturnStorm = angularStorm(direction, saturnCenter, 0.16);
  let uranusStorm = angularStorm(direction, uranusCenter, 0.19);
  let storm = jupiterStorm * select(0.0, 1.0, gasType > 0.5 && gasType < 1.5)
    + saturnStorm * select(0.0, 1.0, gasType > 1.5 && gasType < 2.5)
    + uranusStorm * select(0.0, 1.0, gasType > 2.5 && gasType < 3.5)
    + neptuneStorm * select(0.0, 1.0, gasType > 3.5);
  let longitude = atan2(direction.z, direction.x);
  let latitude = asin(clamp(direction.y, -1.0, 1.0));
  let vortex = 0.5 + 0.5 * sin(longitude * 18.0 + latitude * 31.0 + fbm3(direction * 34.0) * 8.0);
  return clamp(storm * (0.62 + vortex * 0.38) * strength, 0.0, 1.0);
}

fn gasGiantPalette(direction: vec3<f32>, gasType: f32, seed: f32) -> vec3<f32> {
  let latitude = direction.y;
  let longitude = atan2(direction.z, direction.x);
  let turbulence = fbm3(direction * 17.0 + vec3<f32>(seed * 0.013, 3.7, 8.1));
  let bands = 0.5 + 0.5 * sin(latitude * 48.0 + fbm3(direction * 7.0) * 5.2 + sin(latitude * 13.0) * 1.4);
  let fineBands = 0.5 + 0.5 * sin(latitude * 116.0 + turbulence * 8.0);
  let zonal = clamp(bands * 0.72 + fineBands * 0.28, 0.0, 1.0);
  var dark = vec3<f32>(0.30, 0.16, 0.095);
  var light = vec3<f32>(0.82, 0.61, 0.42);
  if (gasType > 1.5 && gasType < 2.5) {
    dark = vec3<f32>(0.39, 0.31, 0.22); light = vec3<f32>(0.86, 0.78, 0.62);
  } else if (gasType > 2.5 && gasType < 3.5) {
    dark = vec3<f32>(0.12, 0.38, 0.43); light = vec3<f32>(0.39, 0.76, 0.78);
  } else if (gasType > 3.5) {
    dark = vec3<f32>(0.045, 0.12, 0.39); light = vec3<f32>(0.16, 0.39, 0.82);
  }
  var color = mix(dark, light, smoothstep(0.22, 0.78, zonal));
  let storm = gasStormField(direction, gasType, 1.0);
  if (gasType < 1.5) {
    let redOval = vec3<f32>(0.72, 0.19, 0.085);
    color = mix(color, redOval * (0.82 + turbulence * 0.35), storm * 0.92);
  } else if (gasType > 3.5) {
    color = mix(color, vec3<f32>(0.025, 0.045, 0.16), storm * 0.86);
  } else {
    color = mix(color, mix(light, dark, 0.45 + turbulence * 0.2), storm * 0.58);
  }
  let polar = smoothstep(0.82, 0.98, abs(latitude));
  if (gasType > 1.5 && gasType < 2.5) {
    let hexagon = 0.5 + 0.5 * cos(longitude * 6.0 + turbulence * 0.8);
    let polarEdge = smoothstep(0.88, 0.94, latitude) * (1.0 - smoothstep(0.96, 0.985, latitude));
    color = mix(color, vec3<f32>(0.78, 0.73, 0.57), polarEdge * (0.35 + hexagon * 0.35));
  }
  let luminance = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
  let paletteVariation = (fbm3(direction * 3.1 + vec3<f32>(seed * 0.019, 5.3, 2.1)) - 0.5) * 0.11;
  let saturation = 1.16 + turbulence * 0.08;
  color = vec3<f32>(luminance) + (color - vec3<f32>(luminance)) * saturation;
  color += vec3<f32>(paletteVariation * 0.8, paletteVariation * 0.22, -paletteVariation * 0.18);
  return clamp(color, vec3<f32>(0.0), vec3<f32>(1.0)) * mix(1.0, 0.78 + turbulence * 0.42, 0.34) * (1.0 - polar * 0.12);
}

fn cloudVolume(worldPosition: vec3<f32>) -> vec4<f32> {
  let center = body.model[3].xyz;
  let shellRadius = max(length(body.model[0].xyz), 0.0000001);
  let altitudeRatio = clamp(body.surfaceParams.z, 0.000001, 0.08);
  let groundRadius = shellRadius / (1.0 + altitudeRatio);
  let outerRadius = groundRadius * (1.0 + altitudeRatio);
  let thickness = groundRadius * clamp(body.surfaceParams.w, 0.000001, 0.04);
  let innerRadius = max(groundRadius, outerRadius - thickness);
  let cameraOffset = body.cameraPosition.xyz - center;
  let viewRay = normalize(worldPosition - body.cameraPosition.xyz);
  let outerInterval = raySphereInterval(cameraOffset, viewRay, outerRadius);
  if (outerInterval.y <= 0.0) { return vec4<f32>(0.0); }
  let startDistance = max(0.0, outerInterval.x);
  let innerInterval = raySphereInterval(cameraOffset, viewRay, innerRadius);
  let groundInterval = raySphereInterval(cameraOffset, viewRay, groundRadius);
  var endDistance = outerInterval.y;
  if (innerInterval.x > startDistance) { endDistance = min(endDistance, innerInterval.x); }
  if (groundInterval.x > startDistance) { endDistance = min(endDistance, groundInterval.x); }
  let pathLength = max(0.0, endDistance - startDistance);
  if (pathLength <= 0.0000001) { return vec4<f32>(0.0); }
  let fragmentDistance = dot(worldPosition - body.cameraPosition.xyz, viewRay);
  if (fragmentDistance > startDistance + max(thickness * 0.025, outerRadius * 0.00002)) {
    return vec4<f32>(0.0);
  }

  let detailLevel = clamp(body.lighting.w, 1.0, 6.0);
  let sampleCount = u32(clamp(3.0 + detailLevel * 1.5, 4.0, 12.0));
  let stepLength = pathLength / f32(sampleCount);
  let drift = vec3<f32>(body.cameraPosition.w * body.surfaceParams.x, 0.0, body.cameraPosition.w * body.surfaceParams.y);
  let scale = max(1.0, body.material.w);
  let coverage = clamp(body.material.y, 0.02, 0.98);
  let opacity = clamp(body.material.z, 0.0, 1.0);
  let erosion = clamp(body.color.a, 0.0, 1.0);
  let banding = clamp(body.lightAndEmission.w, 0.0, 1.0);
  let cloudDistribution = body.effectParams[1];
  let upperCloud = body.effectParams[2];
  let secondUpperCloud = body.effectParams[3];
  let thirdUpperCloud = body.effectParams[4];
  let upperCloudDistribution = body.effectParams[5];
  let secondUpperCloudDistribution = body.effectParams[6];
  let thirdUpperCloudDistribution = body.effectParams[7];
  let cloudTransition = body.effectParams[8];
  let upperCloudTransition = body.effectParams[9];
  let secondUpperCloudTransition = body.effectParams[10];
  let thirdUpperCloudTransition = body.effectParams[11];
  let lightDirection = normalize(body.sunPosition.xyz - center);
  let cosine = clamp(dot(-viewRay, lightDirection), -1.0, 1.0);
  let cloudOptics = body.effectParams[0];
  let cloudAlbedo = clamp(cloudOptics.x, 0.0, 1.0);
  let cloudAnisotropy = clamp(cloudOptics.y, -0.95, 0.95);
  let verticalExponent = clamp(cloudOptics.z, 0.25, 4.0);
  let forwardPhase = miePhase(cosine, cloudAnisotropy);
  var opticalDepth = 0.0;
  var cloudRadiance = vec3<f32>(0.0);
  for (var index = 0u; index < 12u; index = index + 1u) {
    if (index >= sampleCount) { break; }
    let distanceAlong = startDistance + (f32(index) + 0.5) * stepLength;
    let samplePosition = body.cameraPosition.xyz + viewRay * distanceAlong;
    let radialDirection = normalize(samplePosition - center);
    let radialAltitude = length(samplePosition - center);
    let verticalCoordinate = clamp((radialAltitude - innerRadius) / max(thickness, 0.000001), 0.0, 1.0);
    var density = cloudField(radialDirection, drift, verticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition);
    density *= cloudVerticalEnvelope(verticalCoordinate, cloudOptics.w, verticalExponent);
    let gasType = body.lightAndEmission.x;
    let stormActivity = gasStormField(radialDirection, gasType, body.lightAndEmission.z);
    density = clamp(density * (1.0 + stormActivity * 0.48), 0.0, 1.0);
    if (density <= 0.001) { continue; }
    let sunDirection = normalize(body.sunPosition.xyz - samplePosition);
    let sunSamplePosition = samplePosition + sunDirection * thickness * 1.4;
    let sunDensityPosition = normalize(sunSamplePosition - center);
    let sunVerticalCoordinate = clamp((length(sunSamplePosition - center) - innerRadius) / max(thickness, 0.000001), 0.0, 1.0);
    let sunDensity = cloudField(sunDensityPosition, drift, sunVerticalCoordinate, scale, coverage, erosion, banding, cloudDistribution, cloudTransition);
    let selfShadow = exp(-sunDensity * 1.65);
    var interLayerShadow = 1.0;
    let sunwardCosine = max(dot(radialDirection, sunDirection), 0.25);
    if (upperCloud.w > 0.001) {
      let upperBaseRadius = groundRadius * (1.0 + upperCloud.x);
      let upperThickness = max(groundRadius * upperCloud.y, 0.000001);
      let layerSeparation = max(0.0, upperBaseRadius - radialAltitude);
      let upperSamplePosition = samplePosition + sunDirection * (layerSeparation / sunwardCosine);
      let upperRadialDirection = normalize(upperSamplePosition - center);
      let upperAltitude = length(upperSamplePosition - center);
      let upperVerticalCoordinate = clamp((upperAltitude - upperBaseRadius) / upperThickness, 0.0, 1.0);
      let upperVerticalEnvelope = cloudVerticalEnvelope(upperVerticalCoordinate, upperCloudTransition.w, upperCloudTransition.z);
      let upperDensity = cloudField(upperRadialDirection, drift, upperVerticalCoordinate, scale, upperCloud.z, erosion, banding, upperCloudDistribution, upperCloudTransition) * upperVerticalEnvelope;
      let upperOpticalDepth = upperDensity * upperCloud.w * 1.85 / sunwardCosine;
      interLayerShadow *= exp(-upperOpticalDepth);
    }
    if (secondUpperCloud.w > 0.001) {
      let secondBaseRadius = groundRadius * (1.0 + secondUpperCloud.x);
      let secondThickness = max(groundRadius * secondUpperCloud.y, 0.000001);
      let secondSeparation = max(0.0, secondBaseRadius - radialAltitude);
      let secondSamplePosition = samplePosition + sunDirection * (secondSeparation / sunwardCosine);
      let secondRadialDirection = normalize(secondSamplePosition - center);
      let secondAltitude = length(secondSamplePosition - center);
      let secondVerticalCoordinate = clamp((secondAltitude - secondBaseRadius) / secondThickness, 0.0, 1.0);
      let secondVerticalEnvelope = cloudVerticalEnvelope(secondVerticalCoordinate, secondUpperCloudTransition.w, secondUpperCloudTransition.z);
      let secondDensity = cloudField(secondRadialDirection, drift, secondVerticalCoordinate, scale, secondUpperCloud.z, erosion, banding, secondUpperCloudDistribution, secondUpperCloudTransition) * secondVerticalEnvelope;
      let secondOpticalDepth = secondDensity * secondUpperCloud.w * 1.85 / sunwardCosine;
      interLayerShadow *= exp(-secondOpticalDepth);
    }
    if (thirdUpperCloud.w > 0.001) {
      let thirdBaseRadius = groundRadius * (1.0 + thirdUpperCloud.x);
      let thirdThickness = max(groundRadius * thirdUpperCloud.y, 0.000001);
      let thirdSeparation = max(0.0, thirdBaseRadius - radialAltitude);
      let thirdSamplePosition = samplePosition + sunDirection * (thirdSeparation / sunwardCosine);
      let thirdRadialDirection = normalize(thirdSamplePosition - center);
      let thirdAltitude = length(thirdSamplePosition - center);
      let thirdVerticalCoordinate = clamp((thirdAltitude - thirdBaseRadius) / thirdThickness, 0.0, 1.0);
      let thirdVerticalEnvelope = cloudVerticalEnvelope(thirdVerticalCoordinate, thirdUpperCloudTransition.w, thirdUpperCloudTransition.z);
      let thirdDensity = cloudField(thirdRadialDirection, drift, thirdVerticalCoordinate, scale, thirdUpperCloud.z, erosion, banding, thirdUpperCloudDistribution, thirdUpperCloudTransition) * thirdVerticalEnvelope;
      let thirdOpticalDepth = thirdDensity * thirdUpperCloud.w * 1.85 / sunwardCosine;
      interLayerShadow *= exp(-thirdOpticalDepth);
    }
    let planetShadow = surfaceShadowVisibility(samplePosition);
    // Clouds use the same finite stellar disc and planetary horizon as the atmospheric shell.
    let horizonVisibility = planetaryHorizonVisibility(samplePosition, sunDirection, length(body.sunPosition.xyz - samplePosition), center, groundRadius);
    // A volume cloud has no Lambertian surface normal: its direct beam follows visible solar-disc fraction.
    let directLight = horizonVisibility;
    let solarIrradiance = max(body.lighting.x, 0.0);
    let illumination = solarIrradiance * (0.24 + 0.76 * directLight * selfShadow * interLayerShadow * planetShadow);
    let stepOptical = density * opacity * stepLength / max(thickness, 0.000001) * 1.85;
    let transmittance = exp(-opticalDepth);
    let silverLining = 0.24 + forwardPhase * 1.9;
    let gasTint = gasGiantPalette(radialDirection, gasType, body.lightAndEmission.y);
    let cloudTint = mix(body.color.rgb, gasTint, select(0.0, 0.72, gasType > 0.5));
    cloudRadiance += cloudTint * cloudAlbedo * density * transmittance * illumination * silverLining * stepLength / max(thickness, 0.000001);
    opticalDepth += stepOptical;
  }
  let alpha = clamp(1.0 - exp(-opticalDepth), 0.0, 0.94);
  let color = cloudRadiance / max(alpha, 0.0001);
  return vec4<f32>(clamp(color, vec3<f32>(0.0), vec3<f32>(3.0)), alpha);
}
@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let direction = normalize(input.localDirection);
  if (body.material.x > 8.5) {
    let normal = normalize(input.worldNormal);
    if (body.material.x < 9.5) { return atmosphereScattering(input.worldPosition, normal); }
    let viewDirection = normalize(body.cameraPosition.xyz - input.worldPosition);
    let rim = pow(clamp(1.0 - abs(dot(normal, viewDirection)), 0.0, 1.0), 2.35);
    let shadowVisibility = mix(1.0, surfaceShadowVisibility(input.worldPosition), clamp(body.lighting.y, 0.0, 1.0));
    let shadowFactor = max(body.lighting.x, 0.0) * shadowVisibility;
    let daylight = 0.18 + 0.82 * max(dot(normal, normalize(input.lightDirection)), 0.0) * shadowFactor;
    if (body.material.x < 9.5) {
      let scattering = rim * body.material.y * daylight * (0.65 + body.material.z * 8.0);
      return vec4<f32>(body.color.rgb * (0.35 + scattering * 1.8), clamp(scattering, 0.0, 0.82));
    }
    return cloudVolume(input.worldPosition);
  }
  if (body.lightAndEmission.w > 0.5) {
    // Stellar photosphere: coherent granulation, convective cells, faculae and starspots.
    // The body seed remains stable; the sphere's physical rotation moves the pattern naturally.
    let seed = body.material.y;
    let granulation = fbm3(direction * 118.0 + vec3<f32>(seed * 0.011, 2.7, 7.1));
    let fineCells = fbm3(direction * 247.0 + vec3<f32>(4.1, seed * 0.017, 1.9));
    let convection = clamp(granulation * 0.72 + fineCells * 0.28, 0.0, 1.0);
    let activeRegions = fbm3(direction * 13.0 + vec3<f32>(seed * 0.031, 11.0, 3.0));
    let spotMask = smoothstep(0.69, 0.84, activeRegions);
    let faculaMask = smoothstep(0.58, 0.78, fbm3(direction * 29.0 + vec3<f32>(7.0, seed * 0.023, 5.0)));
    let viewDirection = normalize(body.cameraPosition.xyz - input.worldPosition);
    let mu = clamp(dot(normalize(input.worldNormal), viewDirection), 0.0, 1.0);
    let limbDarkening = 0.58 + 0.42 * pow(mu, 0.48);
    let granuleContrast = 0.78 + convection * 0.42;
    var photosphere = body.color.rgb * granuleContrast;
    photosphere = mix(photosphere, body.color.rgb * vec3<f32>(0.34, 0.25, 0.19), spotMask * 0.72);
    photosphere *= 1.0 + faculaMask * (1.0 - spotMask) * 0.16;
    let limbTint = mix(vec3<f32>(0.92, 0.72, 0.56), vec3<f32>(1.0), mu);
    return vec4<f32>(max(photosphere * limbTint * limbDarkening * 1.85, vec3<f32>(0.0)), 1.0);
  }
  let tectonic = clamp(body.surfaceParams.y, 0.0, 1.0);
  let volcanic = clamp(body.surfaceParams.z, 0.0, 1.0);
  let iron = clamp(body.surfaceParams.x, 0.0, 1.0);
  let erosion = clamp(body.surfaceParams.w, 0.0, 1.0);
  // Preserve continent-scale albedo at every camera distance. Only fine appearance detail
  // may become sub-pixel; shrinking the entire colour field made distant planets look blank.
  let detailScale = max(0.85, body.lighting.w);
  let baseField = fbm3(direction * (4.2 * detailScale)) * 0.66 + fbm3(direction * (12.7 * detailScale)) * 0.34;
  let detail = mix(fbm3(direction * (31.0 * detailScale)), fbm3(direction * (13.0 * detailScale)), erosion * 0.58);
  let kind = body.material.x;
  var albedo = body.color.rgb;
  if (kind > 0.5 && kind < 1.5) {
    let ridgeNoise = 1.0 - abs(noise3(direction * ((18.0 + tectonic * 54.0) * detailScale)) * 2.0 - 1.0);
    let field = mix(baseField, max(baseField, ridgeNoise * 0.72), tectonic * 0.58);
    let land = smoothstep(0.455, 0.545, field);
    let ocean = vec3<f32>(0.012, 0.075, 0.22);
    let soilBase = mix(vec3<f32>(0.12, 0.19, 0.075), vec3<f32>(0.42, 0.32, 0.17), detail);
    let ironTint = vec3<f32>(0.18, 0.055, 0.018) * iron;
    let soil = clamp(soilBase + ironTint, vec3<f32>(0.0), vec3<f32>(1.0));
    albedo = mix(ocean, soil, land);
    let volcanicField = fbm3(direction * ((34.0 + volcanic * 76.0) * detailScale));
    let volcanicRock = smoothstep(0.76, 0.94, volcanicField) * volcanic;
    albedo = mix(albedo, vec3<f32>(0.16, 0.045, 0.025), volcanicRock * 0.62);
    let polar = smoothstep(0.78, 0.96, abs(direction.y)) * clamp(body.material.w * 4.0, 0.0, 1.0);
    albedo = mix(albedo, vec3<f32>(0.78, 0.86, 0.94), polar);
  } else if (kind > 6.5 && kind < 7.5) {
    let ridges = fbm3(direction * 22.0);
    albedo = mix(vec3<f32>(0.24, 0.065, 0.035), vec3<f32>(0.66, 0.25, 0.11), baseField * 0.7 + ridges * 0.3);
    let frost = smoothstep(0.84, 0.98, abs(direction.y));
    albedo = mix(albedo, vec3<f32>(0.72, 0.61, 0.49), frost * 0.55);
  } else if (kind > 7.5 && kind < 8.5) {
    let crater = smoothstep(0.43, 0.72, fbm3(direction * 38.0));
    albedo = body.color.rgb * (0.62 + detail * 0.32 - crater * 0.16);
  } else if (kind > 2.5 && kind < 4.5) {
    let gasType = clamp(body.surfaceParams.x, 1.0, 4.0);
    let gasColor = gasGiantPalette(direction, gasType, body.material.y);
    let storm = gasStormField(direction, gasType, body.surfaceParams.z);
    albedo = mix(gasColor, gasColor * (0.58 + fbm3(direction * 42.0) * 0.62), storm * 0.32);
    let zonalDetail = fbm3(direction * vec3<f32>(92.0, 18.0, 92.0));
    albedo *= 0.92 + zonalDetail * 0.16;
  } else if (kind > 4.5 && kind < 5.5) {
    let haze = fbm3(direction * 18.0);
    albedo = mix(body.color.rgb * 0.72, body.color.rgb * 1.22, haze);
  } else {
    albedo *= 0.78 + detail * 0.42;
  }
  // The immediate full-sphere coverage shader uses the same age/resurfacing
  // controls as the geodesic generator, so it remains visually coherent while
  // detailed GPU pages are still being generated or restored from IndexedDB.
  let surfaceAge = select(clamp(body.ringParams.x, 0.0, 1.0), 0.0, body.ringParams.w > 0.5);
  if (surfaceAge > 0.001 && !(kind > 2.5 && kind < 4.5)) {
    if (body.ringParams.z > 0.5) {
      // Preserve the current Moon appearance exactly.
      let impactScale = 18.0 + surfaceAge * 30.0;
      let impactField = fbm3(direction * impactScale);
      let basin = 1.0 - smoothstep(0.30, 0.56, impactField);
      let rim = smoothstep(0.44, 0.64, impactField) * (1.0 - smoothstep(0.72, 0.90, impactField));
      let ejecta = clamp((fbm3(direction * (impactScale * 2.3)) - 0.43) * 2.1, 0.0, 1.0);
      let fracture = 1.0 - abs(fbm3(direction * (impactScale * 1.65)) - 0.5) * 2.0;
      let fractureMask = smoothstep(0.70, 0.91, fracture);
      let resurfacing = clamp(tectonic * 0.62 + volcanic * 0.9 + erosion * 0.18, 0.0, 1.0);
      let impactStrength = surfaceAge * (1.0 - resurfacing * 0.72);
      let basinShade = basin * impactStrength * 0.20;
      let rimLift = rim * impactStrength * 0.12;
      let ejectaTint = ejecta * impactStrength * 0.065;
      albedo = albedo * (1.0 - basinShade) + vec3<f32>(rimLift + ejectaTint * 0.9, rimLift + ejectaTint * 0.82, rimLift + ejectaTint * 0.72);
      let fractureStrength = impactStrength * (body.material.w * 0.48 + tectonic * 0.52);
      albedo += vec3<f32>(0.012, 0.025, 0.04) * fractureMask * fractureStrength;
    } else {
      // A subdued colour-only patina reuses the existing detail field.
      let patina = clamp(surfaceAge * detail * 0.10, 0.0, 0.10);
      let tone = select(vec3<f32>(0.035, 0.024, 0.016), vec3<f32>(0.035, 0.045, 0.06), kind > 7.5 && kind < 8.5);
      albedo = mix(albedo, albedo * 0.92 + tone, patina);
    }
    albedo = clamp(albedo, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let diffuse = max(dot(normalize(input.worldNormal), normalize(input.lightDirection)), 0.0);
  let shadowVisibility = mix(1.0, surfaceShadowVisibility(input.worldPosition), clamp(body.lighting.y, 0.0, 1.0));
  let shadowFactor = max(body.lighting.x, 0.0) * shadowVisibility;
  let illumination = 0.035 + diffuse * 0.965 * shadowFactor;
  return vec4<f32>(albedo * illumination, 1.0);
}
`;

export class WebGPUBackend {
  readonly name = 'WebGPU';
  readonly canvas: HTMLCanvasElement;
  readonly ready: Promise<void>;
  adapter: any = null;
  device: any = null;
  context: any = null;
  format = '';
  state: 'initializing' | 'ready' | 'lost' | 'failed' | 'disposed' = 'initializing';
  error: string | null = null;
  initializationMs = 0;
  private pipeline: any = null;
  private effectPipeline: any = null;
  private volumeAtmosphereBindGroupLayout: any = null;
  private volumeBrickCache: WebGPUVolumeBrickCache | null = null;
  private volumeBrickCacheDevice: any = null;
  private emptyVolumeAtmosphereTexture: any = null;
  private emptyVolumeAtmosphereBuffer: any = null;
  private emptyVolumeAtmosphereBindGroup: any = null;
  private depthTexture: any = null;
  private sceneTexture: any = null;
  private brightTexture: any = null;
  private pingTexture: any = null;
  private pongTexture: any = null;
  private postSampler: any = null;
  private postLayout: any = null;
  private postPipelines: any = {};
  private postUniforms: any[] = [];
  private postGroups: any[] = [];
  private readonly meshResources = new Map<number, MeshGpuResources>();
  private readonly bodyResources = new Map<string, BodyGpuResources>();
  private readonly orbitResources = new Map<string, OrbitGpuResources>();
  private readonly ringResources = new Map<string, RingGpuResources>();
  private ringPipeline: any = null;
  private ringBindGroupLayout: any = null;
  private ringVertexBuffer: any = null;
  private ringVertexCount = 0;
  private orbitPipeline: any = null;
  private orbitBindGroupLayout: any = null;
  private disposed = false;
  private lifecycleGeneration = 0;
  private recoveryAttempts = 0;
  private recoveryPromise: Promise<boolean> | null = null;
  private readonly maxRecoveryAttempts = 3;
  private timestampGeneration = 0;
  private geodesicSystem: WebGPUGeodesicSurfaceSystem | null = null;
  private retainedSurfaceManager: VirtualSurfaceManager | null = null;
  private renderScale = 1;
  private sceneWidth = 1;
  private sceneHeight = 1;
  private geodesicSettingsKey = '';
  private msaaSamples: 1 | 4 = 1;
  private msaaColorTexture: any = null;
  private timestampQuerySet: any = null;
  private timestampReadbacks: Array<{ resolve:any; readback:any; busy:boolean }> = [];
  private activeTimestampSlot: { resolve:any; readback:any; busy:boolean } | null = null;
  private timestampQueryCursor = 0;
  private readonly timestampQueryCapacity = 40;
  private gpuFrameMs: number | null = null;
  private gpuTimingError: string | null = null;
  private frameMetrics: Record<string, number | boolean | null> = {};
  private previousUploadCount = 0;
  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ready = this.initialize();
  }

  private async initialize(): Promise<void> {
    const generation = ++this.lifecycleGeneration;
    const started = performance.now();
    let generationDevice: any = null;
    const assertCurrent = () => { if (this.disposed || generation !== this.lifecycleGeneration) throw new DOMException('WebGPU initialization was superseded.', 'AbortError'); };
    try {
      const gpu = (navigator as any).gpu;
      if (!gpu) throw new Error('navigator.gpu недоступен в этом браузере или origin.');
      // Chromium on Windows may ignore powerPreference; omit it to avoid a noisy no-op option.
      // A single default adapter request is deterministic and avoids retry loops.
      this.adapter = await gpu.requestAdapter();
      assertCurrent();
      if (!this.adapter) throw new Error('WebGPU adapter недоступен.');
      const limits = this.adapter.limits ?? {};
      const maxBuffer = Number(limits.maxBufferSize ?? 0);
      if (maxBuffer > 0 && maxBuffer < 1024 * 1024) throw new Error('WebGPU adapter сообщает слишком малый maxBufferSize.');
      const timestampFeature=this.adapter.features?.has?.('timestamp-query')===true;
      const adapterArrayLayers=Math.max(1,Math.floor(Number(limits.maxTextureArrayLayers??256)));
      const requestedArrayLayers=Math.min(1024,adapterArrayLayers);
      const requiredLimits=requestedArrayLayers>256?{maxTextureArrayLayers:requestedArrayLayers}:undefined;
      const deviceDescriptor:any={};
      if(timestampFeature)deviceDescriptor.requiredFeatures=['timestamp-query'];
      if(requiredLimits)deviceDescriptor.requiredLimits=requiredLimits;
      try { generationDevice=await this.adapter.requestDevice(Object.keys(deviceDescriptor).length?deviceDescriptor:undefined); }
      catch(error) {
        // An adapter may advertise a higher limit but reject the requested device descriptor.
        // Keep WebGPU available with its default limits rather than failing the complete renderer.
        if(timestampFeature){
          try { generationDevice=await this.adapter.requestDevice({requiredFeatures:['timestamp-query']}); }
          catch { generationDevice=await this.adapter.requestDevice(); }
        }else generationDevice=await this.adapter.requestDevice();
      }
      if (this.disposed || generation !== this.lifecycleGeneration) { generationDevice?.destroy?.(); throw new DOMException('WebGPU initialization was superseded.','AbortError'); }
      this.device=generationDevice;
      this.initializeTimestampQueries();
      const initializedDevice = this.device;
      this.device.addEventListener?.('uncapturederror', (event: any) => {
        if (this.disposed || this.device !== initializedDevice) return;
        const message = event?.error?.message || 'Uncaptured WebGPU validation error.';
        this.error = 'WebGPU validation error: ' + message;
        console.error('[Cosmo-riders][WebGPU]', this.error);
      });
      this.device.lost.then((info: any) => {
        if (this.disposed || this.device !== initializedDevice || generation !== this.lifecycleGeneration) return;
        this.state = 'lost';
        this.error = 'WebGPU device lost: ' + (info?.message || info?.reason || 'unknown reason');
        window.dispatchEvent(new CustomEvent('graphics-backend-lost', { detail: { backend: 'WebGPU', error: this.error } }));
      });
      this.context = this.canvas.getContext('webgpu') as any;
      assertCurrent();
      if (!this.context) throw new Error('Не удалось получить GPUCanvasContext.');
      this.format = gpu.getPreferredCanvasFormat();
      this.configure();
      await this.createPipeline();
      assertCurrent();
      this.createGeometryBuffers();
      assertCurrent();
      this.state = 'ready';
      this.error = null;
    } catch (error) {
      if (!this.disposed && generation === this.lifecycleGeneration) {
        this.state = 'failed';
        this.error = error instanceof Error ? error.message : String(error);
        this.disposeTimestampResources();
        this.disposeGpuResources();
        this.device?.destroy?.();
        this.device = null;
      } else if (generationDevice && this.device === generationDevice) {
        generationDevice.destroy?.();
        this.device = null;
      }
      throw error;
    } finally {
      if (generation === this.lifecycleGeneration) this.initializationMs = performance.now() - started;
    }
  }

  private initializeTimestampQueries():void {
    if(!this.device?.features?.has?.('timestamp-query'))return;
    try{
      this.timestampQuerySet=this.device.createQuerySet({type:'timestamp',count:this.timestampQueryCapacity});
      for(let i=0;i<2;i++)this.timestampReadbacks.push({
        resolve:this.device.createBuffer({size:this.timestampQueryCapacity*8,usage:0x0200|0x0004}),
        readback:this.device.createBuffer({size:this.timestampQueryCapacity*8,usage:0x0001|0x0008}),busy:false
      });
    }catch(error){this.disposeTimestampResources();this.gpuTimingError=error instanceof Error?error.message:String(error);}
  }
  private timestampWrites():any|undefined {
    if(!this.timestampQuerySet||!this.activeTimestampSlot||this.timestampQueryCursor+2>this.timestampQueryCapacity)return undefined;
    const beginningOfPassWriteIndex=this.timestampQueryCursor;this.timestampQueryCursor+=2;
    return{querySet:this.timestampQuerySet,beginningOfPassWriteIndex,endOfPassWriteIndex:beginningOfPassWriteIndex+1};
  }
  private readTimestampResults(slot:{resolve:any;readback:any;busy:boolean},count:number):void {
    const generation=this.timestampGeneration;
    void slot.readback.mapAsync(1).then(()=>{
      if(generation!==this.timestampGeneration||this.disposed)return;
      const values=new BigUint64Array(slot.readback.getMappedRange());let total=0;
      for(let i=0;i+1<count;i+=2)if(values[i+1]>=values[i])total+=Number(values[i+1]-values[i]);
      this.gpuFrameMs=total/1_000_000;slot.readback.unmap();
    }).catch(error=>{if(generation===this.timestampGeneration&&!this.disposed)this.gpuTimingError=error instanceof Error?error.message:String(error);}).finally(()=>{if(generation===this.timestampGeneration)slot.busy=false;});
  }
  private disposeTimestampResources():void {
    this.timestampGeneration++;
    this.gpuFrameMs=null;
    this.timestampQuerySet?.destroy?.();this.timestampQuerySet=null;
    for(const slot of this.timestampReadbacks){slot.resolve.destroy?.();slot.readback.destroy?.();}
    this.timestampReadbacks=[];this.activeTimestampSlot=null;
  }
  get performanceDiagnostics(){
    return{...this.frameMetrics,gpuFrameMs:this.gpuFrameMs,gpuTimingSupported:Boolean(this.timestampQuerySet),gpuTimingError:this.gpuTimingError};
  }


  private configure(requestedScale = this.renderScale): void {
    if (!this.device || !this.context) throw new Error('WebGPU device/context не готовы.');
    this.renderScale = resolveRenderScale(requestedScale);
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = Math.max(1, Math.min(1920, Math.round(rect.width * dpr)));
    const height = Math.max(1, Math.min(1080, Math.round(rect.height * dpr)));
    this.canvas.width = width;
    this.canvas.height = height;
    this.sceneWidth = Math.max(1, Math.round(width * this.renderScale));
    this.sceneHeight = Math.max(1, Math.round(height * this.renderScale));
    this.context.configure({
      device: this.device,
      format: this.format,
      alphaMode: 'opaque'
    });
    this.retireTextures([this.depthTexture]);
    this.depthTexture = this.device.createTexture({ size: [this.sceneWidth, this.sceneHeight, 1], sampleCount: this.msaaSamples, format: 'depth24plus', usage: TEXTURE_USAGE.RENDER_ATTACHMENT });
    this.retireTextures([this.msaaColorTexture]);
    this.msaaColorTexture = this.msaaSamples > 1 ? this.device.createTexture({ size: [this.sceneWidth, this.sceneHeight, 1], sampleCount: this.msaaSamples, format: 'rgba16float', usage: TEXTURE_USAGE.RENDER_ATTACHMENT }) : null;
    this.createPostTargets(this.sceneWidth, this.sceneHeight);
  }

  private async createPipeline(): Promise<void> {
    const module = this.device.createShaderModule({ code: SHADER });
    await assertWgslCompiled(module, 'main shader');
    const bindGroupLayout = this.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 3, buffer: { type: 'uniform', minBindingSize: 576 } }]
    });
    const layout = this.device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    this.pipeline = await this.device.createRenderPipelineAsync({
      layout,
      vertex: {
        module,
        entryPoint: 'vertexMain',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] }
        ]
      },
      fragment: {
        module,
        entryPoint: 'fragmentMain',
        targets: [{ format: 'rgba16float' }]
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: this.msaaSamples },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' }
    });
    this.volumeAtmosphereBindGroupLayout = createVolumeAtmosphereBindGroupLayout(this.device);
    const effectModule = this.device.createShaderModule({ code: createVolumeAtmosphereEffectShader(SHADER) });
    await assertWgslCompiled(effectModule, 'volume atmosphere shader');
    this.emptyVolumeAtmosphereTexture = this.device.createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 }, dimension: '3d', format: 'r32float', usage: TEXTURE_USAGE.TEXTURE_BINDING
    });
    this.emptyVolumeAtmosphereBuffer = this.device.createBuffer({ size: 1536, usage: BUFFER_USAGE.UNIFORM | BUFFER_USAGE.COPY_DST });
    this.device.queue.writeBuffer(this.emptyVolumeAtmosphereBuffer, 0, new ArrayBuffer(1536));
    const emptyView = this.emptyVolumeAtmosphereTexture.createView({ dimension: '3d' });
    this.emptyVolumeAtmosphereBindGroup = this.device.createBindGroup({ layout: this.volumeAtmosphereBindGroupLayout, entries: [
      { binding: 0, resource: emptyView }, { binding: 1, resource: emptyView },
      { binding: 2, resource: emptyView }, { binding: 3, resource: emptyView },
      { binding: 4, resource: { buffer: this.emptyVolumeAtmosphereBuffer, offset: 0, size: 1536 } }
    ] });
    const effectLayout = this.device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout, this.volumeAtmosphereBindGroupLayout] });
    this.effectPipeline = await this.device.createRenderPipelineAsync({
      layout: effectLayout,
      vertex: {
        module: effectModule,
        entryPoint: 'vertexMain',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] }
        ]
      },
      fragment: {
        module: effectModule,
        entryPoint: 'fragmentMain',
        targets: [{ format: 'rgba16float', blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
        } }]
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: this.msaaSamples },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' }
    });
    this.bindGroupLayout = bindGroupLayout;
    const orbitModule = this.device.createShaderModule({ code: ORBIT_SHADER });
    await assertWgslCompiled(orbitModule, 'orbit shader');
    this.orbitBindGroupLayout = this.device.createBindGroupLayout({ entries: [{ binding: 0, visibility: 3, buffer: { type: 'uniform', minBindingSize: 144 } }] });
    this.orbitPipeline = await this.device.createRenderPipelineAsync({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.orbitBindGroupLayout] }),
      vertex: { module: orbitModule, entryPoint: 'vertexMain', buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] },
      fragment: { module: orbitModule, entryPoint: 'fragmentMain', targets: [{ format: 'rgba16float', blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } } }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: this.msaaSamples },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' }
    });
    const ringModule = this.device.createShaderModule({ code: RING_SHADER });
    await assertWgslCompiled(ringModule, 'ring shader');
    this.ringBindGroupLayout = this.device.createBindGroupLayout({ entries: [{ binding: 0, visibility: 3, buffer: { type: 'uniform', minBindingSize: 304 } }] });
    this.ringPipeline = await this.device.createRenderPipelineAsync({
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.ringBindGroupLayout] }),
      vertex: { module: ringModule, entryPoint: 'vertexMain', buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }] },
      fragment: { module: ringModule, entryPoint: 'fragmentMain', targets: [{ format: 'rgba16float', blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } } }] },
      primitive: { topology: 'triangle-strip' },
      multisample: { count: this.msaaSamples },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' }
    });
    const ringSegments = 768, ringVertices = new Float32Array((ringSegments + 1) * 2 * 3);
    let ringOffset = 0;
    for (let index = 0; index <= ringSegments; index++) {
      const angle = index / ringSegments * Math.PI * 2, cosine = Math.cos(angle), sine = Math.sin(angle);
      ringVertices[ringOffset++] = cosine * 0.55; ringVertices[ringOffset++] = 0; ringVertices[ringOffset++] = sine * 0.55;
      ringVertices[ringOffset++] = cosine; ringVertices[ringOffset++] = 0; ringVertices[ringOffset++] = sine;
    }
    this.ringVertexBuffer = this.device.createBuffer({ size: ringVertices.byteLength, usage: BUFFER_USAGE.VERTEX | BUFFER_USAGE.COPY_DST });
    this.device.queue.writeBuffer(this.ringVertexBuffer, 0, ringVertices);
    this.ringVertexCount = ringVertices.length / 3;
    await this.createPostPipelines();
  }

  /** Відкладає destroy до завершення всіх command buffers, які могли посилатися на старі render targets. */
  private retireTextures(textures: readonly any[]): void {
    const pending = textures.filter(Boolean);
    if (!pending.length) return;
    let completion: Promise<unknown>;
    try {
      completion = this.device?.queue?.onSubmittedWorkDone?.() ?? Promise.resolve();
    } catch {
      completion = Promise.resolve();
    }
    void Promise.resolve(completion).catch(() => undefined).then(() => {
      for (const texture of pending) texture.destroy?.();
    });
  }

  private createPostTargets(width:number,height:number):void {
    this.retireTextures([this.sceneTexture,this.brightTexture,this.pingTexture,this.pongTexture]);
    const make=(w:number,h:number)=>this.device.createTexture({size:[w,h,1],format:'rgba16float',usage:TEXTURE_USAGE.RENDER_ATTACHMENT|TEXTURE_USAGE.TEXTURE_BINDING});
    this.sceneTexture=make(width,height);
    const bw=Math.max(1,Math.floor(width*0.5)),bh=Math.max(1,Math.floor(height*0.5));
    this.brightTexture=make(bw,bh);this.pingTexture=make(bw,bh);this.pongTexture=make(bw,bh);
    this.rebuildPostGroups();
  }

  private async createPostPipelines():Promise<void>{
    const module=this.device.createShaderModule({code:POST_SHADER});
    await assertWgslCompiled(module, 'post-processing shader');
    this.postLayout=this.device.createBindGroupLayout({entries:[
      {binding:0,visibility:2,texture:{sampleType:'float'}},{binding:1,visibility:2,sampler:{type:'filtering'}},
      {binding:2,visibility:2,buffer:{type:'uniform',minBindingSize:48}},{binding:3,visibility:2,texture:{sampleType:'float'}}
    ]});
    const layout=this.device.createPipelineLayout({bindGroupLayouts:[this.postLayout]});
    const make=(entry:string,format:string)=>this.device.createRenderPipelineAsync({layout,vertex:{module,entryPoint:'vs'},fragment:{module,entryPoint:entry,targets:[{format}]},primitive:{topology:'triangle-list'}});
    this.postPipelines.bright=await make('bright','rgba16float');
    this.postPipelines.blur=await make('blur','rgba16float');
    this.postPipelines.composite=await make('composite',this.format);
    this.postSampler=this.device.createSampler({magFilter:'linear',minFilter:'linear',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'});
    this.postUniforms=Array.from({length:5},()=>this.device.createBuffer({size:48,usage:BUFFER_USAGE.UNIFORM|BUFFER_USAGE.COPY_DST}));
    this.rebuildPostGroups();
  }

  private rebuildPostGroups():void {
    if(!this.postLayout||!this.postSampler||this.postUniforms.length!==5||!this.sceneTexture||!this.pongTexture)return;
    const make=(source:any,bloom:any,index:number)=>this.device.createBindGroup({layout:this.postLayout,entries:[
      {binding:0,resource:source.createView()},{binding:1,resource:this.postSampler},
      {binding:2,resource:{buffer:this.postUniforms[index],offset:0,size:48}},{binding:3,resource:bloom.createView()}
    ]});
    this.postGroups=[make(this.sceneTexture,this.sceneTexture,0),make(this.brightTexture,this.brightTexture,1),make(this.pingTexture,this.pingTexture,2),make(this.sceneTexture,this.pongTexture,3),make(this.pongTexture,this.pongTexture,4)];
  }

  private encodePost(encoder:any,frame:WebGPUFrame):number {
    if(!this.postPipelines.composite||this.postGroups.length!==5)return 0;
    const settings=frame.postProcessing??{},enabled=settings.bloom!==false,uv=frame.sunUv??[0.5,0.5];
    const visible=frame.sunVisible?1:0;
    const strength=enabled?Math.max(0,settings.bloomStrength??0.28):0,exposure=Math.max(0,settings.exposure??1);
    const hdr=settings.hdr!==false,acesEnabled=settings.toneMapping!=='reinhard';
    const glare=settings.glare===false?0:Math.max(0,settings.glareStrength??0.09);
    const flare=settings.lensFlare===false?0:Math.max(0,settings.lensFlareStrength??0.055);
    const bloomWidth=Math.max(1,Math.floor(this.sceneWidth*0.5));
    const bloomHeight=Math.max(1,Math.floor(this.sceneHeight*0.5));
    const write=(i:number,dx:number,dy:number)=>this.device.queue.writeBuffer(this.postUniforms[i],0,new Float32Array([
      Math.max(0,settings.bloomThreshold??1.55),dx,dy,exposure,strength,uv[0],uv[1],visible,
      hdr?1:0,acesEnabled?1:0,glare,flare
    ]));
    write(0,0,0);
    write(1,1/bloomWidth,0);write(2,0,1/bloomHeight);
    write(3,0,0);write(4,1/bloomWidth,0);
    let passCount=0;
    const draw=(target:any,pipeline:any,group:any)=>{const timestampWrites=this.timestampWrites();const p=encoder.beginRenderPass({...(timestampWrites?{timestampWrites}:{}),colorAttachments:[{view:target.createView(),loadOp:'clear',storeOp:'store',clearValue:{r:0,g:0,b:0,a:1}}]});p.setPipeline(pipeline);p.setBindGroup(0,group);p.draw(3);p.end();passCount++;};
    if(enabled){
      draw(this.brightTexture,this.postPipelines.bright,this.postGroups[0]);
      const iterations=resolveBloomIterations(settings.bloomIterations);
      draw(this.pingTexture,this.postPipelines.blur,this.postGroups[1]);
      draw(this.pongTexture,this.postPipelines.blur,this.postGroups[2]);
      for(let iteration=1;iteration<iterations;iteration++){
        draw(this.pingTexture,this.postPipelines.blur,this.postGroups[4]);
        draw(this.pongTexture,this.postPipelines.blur,this.postGroups[2]);
      }
    }
    draw(this.context.getCurrentTexture(),this.postPipelines.composite,this.postGroups[3]);
    return passCount;
  }

  private bindGroupLayout: any = null;

  private createGeometryBuffers(): void {
    const device = this.device;
    const makeBuffer = (data: ArrayBufferView, usage: number) => {
      const buffer = device.createBuffer({ size: Math.max(4, (data.byteLength + 3) & ~3), usage: usage | BUFFER_USAGE.COPY_DST });
      device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    };
    const levels: Array<[number, number]> = [[10, 14], [22, 30], [44, 60], [128, 192]];
    levels.forEach(([latitude, longitude], lod) => {
      const geometry = createSphereGeometry(latitude, longitude);
      this.meshResources.set(lod, {
        positions: makeBuffer(geometry.positions, BUFFER_USAGE.VERTEX),
        normals: makeBuffer(geometry.normals, BUFFER_USAGE.VERTEX),
        indices: makeBuffer(geometry.indices, BUFFER_USAGE.INDEX),
        indexCount: geometry.indices.length
      });
    });
  }

  private resourcesFor(id: string): BodyGpuResources {
    let resources = this.bodyResources.get(id);
    if (resources) return resources;
    const uniform = this.device.createBuffer({ size: 576, usage: BUFFER_USAGE.UNIFORM | BUFFER_USAGE.COPY_DST });
    const bindGroup = this.device.createBindGroup({
      layout: this.bindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: uniform, offset: 0, size: 576 } }]
    });
    resources = { uniform, bindGroup };
    this.bodyResources.set(id, resources);
    return resources;
  }

  get volumeAtmosphereLayout(): any { return this.volumeAtmosphereBindGroupLayout; }
  prepareAtmosphereVolumeColumn(
    catalog: VolumeMaterialCatalog,
    bricks: readonly VolumeFieldBrick[],
    request: AtmosphereVolumeColumnRequest,
    lodRequest: VolumeFieldLodRequest
  ): GpuAtmosphereColumnLease {
    if (!this.device || this.state !== 'ready') throw new Error('WebGPU atmosphere volume residency is not ready.');
    if (this.volumeBrickCacheDevice !== this.device) {
      this.volumeBrickCache?.dispose();
      this.volumeBrickCache = new WebGPUVolumeBrickCache(this.device, 16 * 1024 * 1024);
      this.volumeBrickCacheDevice = this.device;
    }
    return prepareAtmosphereVolumeGpuColumn(catalog, bricks, request, this.volumeBrickCache, lodRequest);
  }
  /** Uploads a complete solid-domain XYZ patch into the shared bounded 3D-texture cache. */
  prepareSolidVolumePatch(patch: SolidVolumePatch): SolidVolumeGpuLease | null {
    if (!this.device || this.state !== 'ready') throw new Error('WebGPU solid volume residency is not ready.');
    if (this.volumeBrickCacheDevice !== this.device) {
      this.volumeBrickCache?.dispose();
      this.volumeBrickCache = new WebGPUVolumeBrickCache(this.device, 16 * 1024 * 1024);
      this.volumeBrickCacheDevice = this.device;
    }
    return uploadSolidVolumeGpuPatch(this.volumeBrickCache, patch);
  }

  createVolumeAtmosphereBindings(
    lease: GpuAtmosphereColumnLease,
    catalog: VolumeMaterialCatalog,
    channelIds: { density: string; temperature?: string; composition?: string; cloudDensity?: string }
  ): VolumeAtmosphereGpuBindings {
    if (!this.device || !this.volumeAtmosphereBindGroupLayout || !this.emptyVolumeAtmosphereTexture) throw new Error('WebGPU atmosphere volume pipeline is not ready.');
    const bindings = createVolumeAtmosphereBindGroup(this.device, this.volumeAtmosphereBindGroupLayout, lease, catalog, channelIds, this.emptyVolumeAtmosphereTexture.createView({ dimension: '3d' }));
    let disposed = false;
    return {
      ...bindings,
      dispose() {
        if (disposed) return;
        disposed = true;
        bindings.dispose();
        lease.release();
      }
    };
  }

  get activeRenderScale(): number { return this.renderScale; }
  get activeSceneSize(): readonly [number, number] { return [this.sceneWidth, this.sceneHeight]; }
  get activeMsaaSamples(): number { return this.msaaSamples; }
  get maxTextureArrayLayers(): number { return Number(this.device?.limits?.maxTextureArrayLayers ?? 0); }
  get surfaceCacheDiagnostics() { return this.geodesicSystem?.getCacheDiagnostics() ?? null; }

  private async reconfigureMsaa(requested: 1 | 4): Promise<void> {
    if (this.disposed || this.state !== 'ready') return;
    this.state = 'initializing';
    // MSAA changes only require rebuilding render pipelines and targets. Keep the
    // geodesic system alive so its GPU page arrays, CPU pages and worker pool survive.
    this.disposeGpuResources(true);
    this.msaaSamples = requested;
    this.geodesicSystem?.reconfigureSampleCount(requested);
    try {
      this.configure(this.renderScale);
      await this.createPipeline();
      this.createGeometryBuffers();
      this.error = null;
      this.state = 'ready';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (requested === 4 && !this.disposed) {
        this.disposeGpuResources(true);
        this.msaaSamples = 1;
        this.geodesicSystem?.reconfigureSampleCount(1);
        try {
          this.configure(this.renderScale);
          await this.createPipeline();
          this.createGeometryBuffers();
          this.error = '4x MSAA is unsupported; using 1x: ' + message;
          this.state = 'ready';
          return;
        } catch (fallbackError) {
          this.error = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        }
      } else this.error = message;
      this.disposeGpuResources();
      this.retainedSurfaceManager?.dispose();this.retainedSurfaceManager=null;
      this.state = 'failed';
    }
  }

  render(frame: WebGPUFrame): void {
    if (this.state !== 'ready' || !this.device || !this.context) return;
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = Math.max(1, Math.min(1920, Math.round(rect.width * dpr)));
    const height = Math.max(1, Math.min(1080, Math.round(rect.height * dpr)));
    const requestedScale = resolveRenderScale(frame.renderScale);
    if (width !== this.canvas.width || height !== this.canvas.height || requestedScale !== this.renderScale) this.configure(requestedScale);
    const requestedMsaa = resolveMsaaSamples(frame.msaaSamples);
    if (requestedMsaa !== this.msaaSamples) { void this.reconfigureMsaa(requestedMsaa); return; }

    const solidSurfaceBodyCount=frame.bodies.filter(isSolidSurfaceBody).length;
    const pageAllocation=resolveSurfacePageAllocation(
      frame.geodesicSettings?.pageResolution??128,
      solidSurfaceBodyCount,
      Number(this.device.limits?.maxTextureArrayLayers??256),
      frame.geodesicSettings?.gpuBudgetBytes??0
    );
    const surfaceSettings=frame.geodesicSettings?{
      ...frame.geodesicSettings,
      maxPages:pageAllocation.maxPages,
      gpuBudgetBytes:pageAllocation.gpuBudgetBytes
    }:undefined;
    if (surfaceSettings && solidSurfaceBodyCount>0) {
      const settingsKey = JSON.stringify(surfaceSettings);
      if (!this.geodesicSystem || settingsKey !== this.geodesicSettingsKey) {
        this.geodesicSystem?.dispose();
        const sharedManager=this.retainedSurfaceManager??undefined;
        this.geodesicSystem = new WebGPUGeodesicSurfaceSystem(this.device, surfaceSettings, this.msaaSamples, sharedManager);
        this.retainedSurfaceManager=null;
        this.geodesicSettingsKey = settingsKey;
      }
      this.geodesicSystem.initializeStep();
      this.geodesicSystem.beginFrame();
    }
    const frameStarted=performance.now();
    this.activeTimestampSlot=this.timestampReadbacks.find(slot=>!slot.busy)??null;this.timestampQueryCursor=0;
    const metrics:Record<string,number>={
      frameIndex:Number(this.frameMetrics.frameIndex??0)+1,drawCalls:0,renderPasses:1,postProcessingPasses:0,
      bodyCount:frame.bodies.length,
      surfaceBodyCount:frame.bodies.filter(b=>Boolean(b.surfaceProfile)).length,
      atmosphereBodyCount:frame.bodies.filter(b=>Boolean(b.atmosphere)).length,
      cloudBodyCount:frame.bodies.filter(b=>Boolean(b.clouds?.length)).length,
      cloudLayerCount:frame.bodies.reduce((n,b)=>n+(b.clouds?.length??0),0),
      orbitCount:0,ringCount:0,submittedVertices:0,triangles:0,proceduralSurfaceBodies:0,geodesicDrawCalls:0,visibleGeodesicTiles:0,surfaceFallbackBodies:0,surfaceBaseCoverageBodies:0,surfaceDetailSelectedTiles:0,surfaceDetailReadyTiles:0,surfaceDetailDrawnTiles:0,surfaceDetailPendingTiles:0,surfaceUploadsPerFrame:0,backendEncodeMs:0
    };
    const encoder = this.device.createCommandEncoder();
    const colorAttachment: any = {
      view: this.msaaSamples > 1 ? this.msaaColorTexture.createView() : this.sceneTexture.createView(),
        clearValue: { r: 0.008, g: 0.016, b: 0.033, a: 1 },
        loadOp: 'clear',
      storeOp: 'store'
    };
    if (this.msaaSamples > 1) colorAttachment.resolveTarget = this.sceneTexture.createView();
    const mainTimestampWrites=this.timestampWrites();
    const pass = encoder.beginRenderPass({
      ...(mainTimestampWrites?{timestampWrites:mainTimestampWrites}:{}),
      colorAttachments: [colorAttachment],
      depthStencilAttachment: {
        view: this.depthTexture.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'store'
      }
    });
    pass.setPipeline(this.pipeline);
    const matrix = new Float32Array(144);
    const camera = frame.cameraPosition;
    // Великі видимі тіла отримують пріоритет під час обмеженого завантаження VT-сторінок.
    const orderedBodies = [...frame.bodies].sort((a, b) => {
      const projectedPriority = (body: WebGPUFrame['bodies'][number]) => {
        const model = body.model;
        const radius = Math.max(
          Math.hypot(Number(model[0]), Number(model[1]), Number(model[2])),
          Math.hypot(Number(model[4]), Number(model[5]), Number(model[6])),
          Math.hypot(Number(model[8]), Number(model[9]), Number(model[10]))
        );
        const distance = Math.hypot(
          body.position[0] - Number(camera[0]),
          body.position[1] - Number(camera[1]),
          body.position[2] - Number(camera[2])
        );
        return radius / Math.max(distance, radius * 1e-6, 1e-12);
      };
      return projectedPriority(b) - projectedPriority(a);
    });
    const projectedRadiusPixels=(body:WebGPUFrame['bodies'][number])=>{const radius=modelRadius(body.model),distance=Math.hypot(body.position[0]-Number(camera[0]),body.position[1]-Number(camera[1]),body.position[2]-Number(camera[2])),focal=(frame.viewportHeightPx??height)/(2*Math.tan((frame.verticalFovRadians??Math.PI/3)/2));return radius*focal/Math.max(distance,radius*1e-6,1e-12);};
    const visibleBodies = orderedBodies.filter(body => body.star || (projectedRadiusPixels(body)>=5&&isRenderSphereVisible(body.position,modelRadius(body.model),frame)));
    const bodiesById=new Map(frame.bodies.map(body=>[body.id,body] as const));
    // The focused parent planet defines the active gravitational system.
    // Keep all already-uploaded solid surfaces in that system resident, including
    // sibling moons that are temporarily outside the camera frustum.
    const focusedSystemId=rootPlanetSystemId(frame.focusedBodyId,bodiesById);
    if(focusedSystemId){
      const visibleIds=new Set(visibleBodies.map(body=>body.id));
      for(const candidate of frame.bodies){if(!candidate.surfaceProfile||visibleIds.has(candidate.id))continue;if(rootPlanetSystemId(candidate.id,bodiesById)===focusedSystemId)this.geodesicSystem?.retainBodySurface(candidate,candidate.surfaceProfile,frame.cameraPosition);}
    }
    const surfaceBodies=visibleBodies.filter(body=>Boolean(body.surfaceProfile));
    // Keep projected-size order deterministic: the camera-focused body gets the first surface-page allocation.
    let remainingSurfaceBodies = surfaceBodies.length;
    for (const body of visibleBodies) {
      const usesGeodesicSurface = Boolean(body.surfaceProfile);
      const drawBodySphere = (modelOverride: ArrayLike<number>, disableProceduralRelief = false) => {
        pass.setPipeline(this.pipeline);
        const resources = this.resourcesFor(body.id);
        const mesh = this.meshResources.get(Math.max(0, Math.min(3, Math.floor(body.lod)))) ?? this.meshResources.get(2)!;
        pass.setVertexBuffer(0, mesh.positions); pass.setVertexBuffer(1, mesh.normals); pass.setIndexBuffer(mesh.indices, 'uint16');
        matrix.set(Array.from(modelOverride).slice(0, 16), 0);
        matrix.set(Array.from(frame.viewProjection).slice(0, 16), 16);
        matrix.set([body.color[0], body.color[1], body.color[2], 1], 32);
        const dx = frame.sunPosition[0] - body.position[0];
        const dy = frame.sunPosition[1] - body.position[1];
        const dz = frame.sunPosition[2] - body.position[2];
        const length = Math.hypot(dx, dy, dz) || 1;
        // A base coverage sphere must be perfectly smooth: it sits below every
        // allowed generated height and must never occlude a negative terrain valley.
        matrix.set([dx / length, dy / length, dz / length, disableProceduralRelief ? -1 : body.star ? 1 : 0], 36);
        matrix.set([body.kind, body.seed, body.waterFraction, body.iceFraction], 40);
        matrix.set(body.gasGiant ? [body.gasGiant.type, body.gasGiant.bandStrength, body.gasGiant.stormStrength, body.gasGiant.jetCount] : [body.ironFraction ?? 0, body.tectonicActivity ?? 0, body.volcanicActivity ?? 0, body.erosion ?? 0], 44);
        matrix.set([Number(frame.cameraPosition[0]), Number(frame.cameraPosition[1]), Number(frame.cameraPosition[2]), frame.timeSeconds], 48);
        const sunDistanceAU = Math.hypot(
          frame.sunPosition[0] - body.position[0],
          frame.sunPosition[1] - body.position[1],
          frame.sunPosition[2] - body.position[2]
        );
        const solarIrradiance = solarIrradianceForDisplay(sunDistanceAU);
        matrix.set([solarIrradiance, 1, frame.sunRadius ?? 0, body.detail ?? 1], 52);
        matrix.set([frame.sunPosition[0], frame.sunPosition[1], frame.sunPosition[2], body.shadowsEnabled === false ? 0 : 1], 56);
        matrix.set(body.shadowOccluders ?? ZERO_SHADOW_OCCLUDERS, 60);
        matrix.set(body.ringShadow ? [body.ringShadow.innerRadiusAU, body.ringShadow.outerRadiusAU, body.ringShadow.opacity, 1] : [body.surfaceProfile?.age ?? 0, 0, body.id === 'moon' ? 1 : 0, 0], 92);
        this.device.queue.writeBuffer(resources.uniform, 0, matrix);
        pass.setBindGroup(0, resources.bindGroup);
        pass.drawIndexed(mesh.indexCount, 1, 0, 0, 0);
        metrics.drawCalls++;metrics.submittedVertices+=mesh.indexCount;metrics.triangles+=Math.floor(mesh.indexCount/3);
      };
      if (usesGeodesicSurface) {
        remainingSurfaceBodies = Math.max(0, remainingSurfaceBodies - 1);
        // Draw the base-colour sphere FIRST, slightly below the minimum possible terrain.
        // It writes depth; all generated geodesic tiles sit in front and paint over it.
        // Any missing, delayed or transitioning tile reveals this sphere, never black.
        drawBodySphere(createSurfaceCoverageModel(body.model,body.surfaceProfile!),!body.star);
        metrics.surfaceBaseCoverageBodies++;
        metrics.proceduralSurfaceBodies++;
        let surfaceDrawn = false;
        try {
          surfaceDrawn = this.geodesicSystem?.drawBody(
            pass, body, body.surfaceProfile!, frame.viewProjection, frame.cameraPosition,
            frame.sunPosition, frame.cameraForward ?? [0, 0, -1],
            frame.verticalFovRadians ?? Math.PI / 3,
            width, height,
            body.shadowOccluders ?? ZERO_SHADOW_OCCLUDERS, frame.sunRadius ?? 0, body.shadowsEnabled !== false,
            frame.geodesicTargetErrorPx, remainingSurfaceBodies, frame.solidVolumes?.get(body.id)
          ) ?? false;
        } catch (error) {
          this.geodesicSystem?.recordFrameError(error);
          surfaceDrawn = false;
        }
        if (surfaceDrawn) {
          // The pre-drawn base-colour sphere remains underneath the generated texture.
          continue;
        }
        // The already-drawn coverage sphere is the permanent full-body fallback.
        // Do not cover it with a second lower-detail sphere when GPU pages are busy.
        metrics.surfaceFallbackBodies++;
        continue;
      }
      // Gas and ice giants do not use solid-surface geodesic pages, but still
      // need their full-sphere material pass (bands, storms and icy haze).
      drawBodySphere(body.model);
      metrics.proceduralSurfaceBodies++;
    }
    this.geodesicSystem?.endFrame();
    const geoStats=this.geodesicSystem?.getFrameDiagnostics();
    if(geoStats){
      metrics.drawCalls+=geoStats.geodesicDrawCalls;metrics.geodesicDrawCalls=geoStats.geodesicDrawCalls;
      metrics.visibleGeodesicTiles=geoStats.visibleGeodesicTiles;metrics.submittedVertices+=geoStats.geodesicSubmittedVertices;
      metrics.triangles+=geoStats.geodesicTriangles;
      metrics.surfaceBodiesAttempted=geoStats.surfaceBodiesAttempted??0;
      metrics.surfaceBodiesOutOfRange=geoStats.surfaceBodiesOutOfRange??0;
      metrics.surfaceBodiesBudgetBlocked=geoStats.surfaceBodiesBudgetBlocked??0;
      metrics.surfaceBodiesWaitingSource=geoStats.surfaceBodiesWaitingSource??0;
      metrics.surfaceBodiesWaitingTarget=geoStats.surfaceBodiesWaitingTarget??0;
      metrics.surfaceBodiesWaitingRenderer=geoStats.surfaceBodiesWaitingRenderer??0;
      metrics.surfaceMissingPageTiles=geoStats.surfaceMissingPageTiles??0;
      metrics.surfaceMissingMeshTiles=geoStats.surfaceMissingMeshTiles??0;
      metrics.surfaceDetailSelectedTiles=geoStats.selectedGeodesicTiles??0;
      metrics.surfaceDetailReadyTiles=geoStats.targetReadyTiles??0;
      metrics.surfaceDetailDrawnTiles=geoStats.visibleGeodesicTiles??0;
      metrics.surfaceDetailPendingTiles=geoStats.targetPendingTiles??0;
    }
    pass.setPipeline(this.effectPipeline);
    for (const body of frame.bodies) {
      if (!body.atmosphere && !body.clouds?.length) continue;
      const bodyRadius = modelRadius(body.model);
      const shellScale = Math.max(
        1 + (body.atmosphere?.thicknessRatio ?? 0),
        ...(body.clouds ?? []).map(layer => 1 + layer.altitudeRatio + layer.thicknessRatio)
      );
      if (!isRenderSphereVisible(body.position, bodyRadius * shellScale, frame)) continue;
      const mesh = this.meshResources.get(Math.max(0, Math.min(3, Math.floor(body.lod)))) ?? this.meshResources.get(2)!;
      const base = new Float32Array(144);
      base.set(Array.from(body.model).slice(0, 16), 0);
      base.set(Array.from(frame.viewProjection).slice(0, 16), 16);
      base.set([1, 1, 1, 1], 32);
      const dx = frame.sunPosition[0] - body.position[0], dy = frame.sunPosition[1] - body.position[1], dz = frame.sunPosition[2] - body.position[2];
      const lightLength = Math.hypot(dx, dy, dz) || 1;
      base.set([dx / lightLength, dy / lightLength, dz / lightLength, 0], 36);
      base.set([0, 0, 0, 0], 40);
      base.set([body.ironFraction ?? 0, body.tectonicActivity ?? 0, body.volcanicActivity ?? 0, body.erosion ?? 0], 44);
      base.set([Number(frame.cameraPosition[0]), Number(frame.cameraPosition[1]), Number(frame.cameraPosition[2]), frame.timeSeconds], 48);
      const sunDistanceAU = Math.hypot(
        frame.sunPosition[0] - body.position[0],
        frame.sunPosition[1] - body.position[1],
        frame.sunPosition[2] - body.position[2]
      );
      const solarIrradiance = solarIrradianceForDisplay(sunDistanceAU);
      base.set([solarIrradiance, 1, frame.sunRadius ?? 0, body.detail ?? 1], 52);
      base.set([frame.sunPosition[0], frame.sunPosition[1], frame.sunPosition[2], body.shadowsEnabled === false ? 0 : 1], 56);
      base.set(body.shadowOccluders ?? ZERO_SHADOW_OCCLUDERS, 60);
      base.set(body.ringShadow ? [body.ringShadow.innerRadiusAU, body.ringShadow.outerRadiusAU, body.ringShadow.opacity, 1] : [0, 0, 0, 0], 92);
      for (const [index, aerosol] of (body.atmosphere?.aerosols ?? []).slice(0, 4).entries()) {
        const offset = 96 + index * 12;
        base.set([aerosol.baseAltitudeRatio, aerosol.topAltitudeRatio, aerosol.scaleHeightRatio, aerosol.latitudeContrast ?? 0], offset);
        base.set([aerosol.extinctionTimesRadius, aerosol.singleScatteringAlbedo, aerosol.anisotropy, aerosol.longitudeContrast ?? 0], offset + 4);
        base.set([aerosol.tint[0], aerosol.tint[1], aerosol.tint[2], aerosol.longitudePhase ?? 0], offset + 8);
      }
      const drawShell = (resourceId: string, scale: number, color: readonly [number, number, number], params: readonly [number, number, number, number], surfaceParams: readonly [number, number, number, number] = [body.ironFraction ?? 0, body.tectonicActivity ?? 0, body.volcanicActivity ?? 0, body.erosion ?? 0], lighting?: readonly [number, number, number, number], cloudErosion = 0, cloudBanding = 0, cloudOptics?: readonly [number, number, number, number], cloudDistribution?: readonly [number, number, number, number], cloudOcclusion?: readonly [number, number, number, number], secondCloudOcclusion?: readonly [number, number, number, number], thirdCloudOcclusion?: readonly [number, number, number, number], upperCloudDistribution?: readonly [number, number, number, number], secondUpperCloudDistribution?: readonly [number, number, number, number], thirdUpperCloudDistribution?: readonly [number, number, number, number], cloudTransition?: readonly [number, number, number, number], upperCloudTransition?: readonly [number, number, number, number], secondUpperCloudTransition?: readonly [number, number, number, number], thirdUpperCloudTransition?: readonly [number, number, number, number]) => {
        const resources = this.resourcesFor(resourceId);
        const shell = new Float32Array(base);
        for (const index of [0, 1, 2, 4, 5, 6, 8, 9, 10]) shell[index] *= scale;
        shell.set([color[0], color[1], color[2], cloudErosion], 32);
        shell.set([body.gasGiant?.type ?? 0, body.gasGiant?.bandStrength ?? 0, body.gasGiant?.stormStrength ?? 0, cloudBanding], 36);
        shell.set(params, 40);
        shell.set(surfaceParams, 44);
        if (lighting) shell.set(lighting, 52);
        if (cloudOptics) shell.set(cloudOptics, 96);
        if (cloudDistribution) shell.set(cloudDistribution, 100);
        if (cloudOcclusion) shell.set(cloudOcclusion, 104);
        if (secondCloudOcclusion) shell.set(secondCloudOcclusion, 108);
        if (thirdCloudOcclusion) shell.set(thirdCloudOcclusion, 112);
        if (upperCloudDistribution) shell.set(upperCloudDistribution, 116);
        if (secondUpperCloudDistribution) shell.set(secondUpperCloudDistribution, 120);
        if (thirdUpperCloudDistribution) shell.set(thirdUpperCloudDistribution, 124);
        if (cloudTransition) shell.set(cloudTransition, 128);
        if (upperCloudTransition) shell.set(upperCloudTransition, 132);
        if (secondUpperCloudTransition) shell.set(secondUpperCloudTransition, 136);
        if (thirdUpperCloudTransition) shell.set(thirdUpperCloudTransition, 140);
        this.device.queue.writeBuffer(resources.uniform, 0, shell);
        pass.setVertexBuffer(0, mesh.positions); pass.setVertexBuffer(1, mesh.normals); pass.setIndexBuffer(mesh.indices, 'uint16');
        pass.setBindGroup(0, resources.bindGroup);
        pass.setBindGroup(1, frame.volumeAtmosphere?.get(body.id)?.bindGroup ?? this.emptyVolumeAtmosphereBindGroup);
        pass.drawIndexed(mesh.indexCount, 1, 0, 0, 0);
        metrics.drawCalls++;metrics.submittedVertices+=mesh.indexCount;metrics.triangles+=Math.floor(mesh.indexCount/3);
      };
      if (body.atmosphere) {
        const atmosphere = body.atmosphere;
        drawShell(body.id + ':atmosphere', 1 + Math.max(0.0001, atmosphere.thicknessRatio), atmosphere.color,
          [9, atmosphere.intensity, atmosphere.thicknessRatio, atmosphere.mie],
          [atmosphere.anisotropy, atmosphere.rayleighScaleHeightRatio, atmosphere.mieScaleHeightRatio, Math.max(2, Math.min(16, frame.atmosphereSamples ?? 8))]);
      }
      for (let cloudIndex = 0; cloudIndex < (body.clouds?.length ?? 0); cloudIndex++) {
        const cloud = body.clouds![cloudIndex];
        const upperClouds = body.clouds!
          .filter((candidate, candidateIndex) => candidateIndex !== cloudIndex && candidate.altitudeRatio > cloud.altitudeRatio)
          .sort((a, b) => a.altitudeRatio - b.altitudeRatio)
          .slice(0, 3);
        const upperCloud = upperClouds[0];
        const secondUpperCloud = upperClouds[1];
        const thirdUpperCloud = upperClouds[2];
        drawShell(body.id + ':cloud:' + cloudIndex, 1 + Math.max(0.0001, cloud.altitudeRatio), cloud.tint,
          [10, cloud.coverage, cloud.opacity, Math.max(1, cloud.scale)],
          [cloud.wind[0], cloud.wind[1], cloud.altitudeRatio, cloud.thicknessRatio],
          [solarIrradiance, 1, frame.sunRadius ?? 0, Math.max(1, Math.min(6, Math.min(frame.cloudDetail ?? 3, cloud.detail)))],
          cloud.erosion, cloud.banding,
          [cloud.singleScatteringAlbedo, cloud.anisotropy, cloud.verticalProfileExponent, cloud.verticalPeakOffset ?? 0],
          [cloud.latitudeContrast ?? 0, cloud.longitudeContrast ?? 0, cloud.longitudePhase ?? 0, cloud.verticalWindShear ?? 0],
          upperCloud ? [upperCloud.altitudeRatio, upperCloud.thicknessRatio, upperCloud.coverage, upperCloud.opacity] : [0, 0, 0, 0],
          secondUpperCloud ? [secondUpperCloud.altitudeRatio, secondUpperCloud.thicknessRatio, secondUpperCloud.coverage, secondUpperCloud.opacity] : [0, 0, 0, 0],
          thirdUpperCloud ? [thirdUpperCloud.altitudeRatio, thirdUpperCloud.thicknessRatio, thirdUpperCloud.coverage, thirdUpperCloud.opacity] : [0, 0, 0, 0],
          upperCloud ? [upperCloud.latitudeContrast ?? 0, upperCloud.longitudeContrast ?? 0, upperCloud.longitudePhase ?? 0, upperCloud.verticalWindShear ?? 0] : [0, 0, 0, 0],
          secondUpperCloud ? [secondUpperCloud.latitudeContrast ?? 0, secondUpperCloud.longitudeContrast ?? 0, secondUpperCloud.longitudePhase ?? 0, secondUpperCloud.verticalWindShear ?? 0] : [0, 0, 0, 0],
          thirdUpperCloud ? [thirdUpperCloud.latitudeContrast ?? 0, thirdUpperCloud.longitudeContrast ?? 0, thirdUpperCloud.longitudePhase ?? 0, thirdUpperCloud.verticalWindShear ?? 0] : [0, 0, 0, 0],
          [cloud.edgeSoftness ?? 0.13, cloud.clearingStrength ?? 0.32, 0, 0],
          upperCloud ? [upperCloud.edgeSoftness ?? 0.13, upperCloud.clearingStrength ?? 0.32, upperCloud.verticalProfileExponent ?? 1, upperCloud.verticalPeakOffset ?? 0] : [0.13, 0.32, 1, 0],
          secondUpperCloud ? [secondUpperCloud.edgeSoftness ?? 0.13, secondUpperCloud.clearingStrength ?? 0.32, secondUpperCloud.verticalProfileExponent ?? 1, secondUpperCloud.verticalPeakOffset ?? 0] : [0.13, 0.32, 1, 0],
          thirdUpperCloud ? [thirdUpperCloud.edgeSoftness ?? 0.13, thirdUpperCloud.clearingStrength ?? 0.32, thirdUpperCloud.verticalProfileExponent ?? 1, thirdUpperCloud.verticalPeakOffset ?? 0] : [0.13, 0.32, 1, 0]);
      }
    }
    const ringConfigs: Record<string, { inner: number; outer: number; color: readonly [number, number, number]; opacity: number }> = {
      saturn: { inner: 1.24, outer: 2.32, color: [0.72, 0.66, 0.54], opacity: 0.72 },
      jupiter: { inner: 1.28, outer: 1.82, color: [0.58, 0.53, 0.43], opacity: 0.22 },
      uranus: { inner: 1.45, outer: 2.05, color: [0.58, 0.68, 0.75], opacity: 0.28 },
      neptune: { inner: 1.48, outer: 2.0, color: [0.48, 0.55, 0.68], opacity: 0.20 }
    };
    for (const ringDraw of frame.rings) {
      const config = ringConfigs[ringDraw.id];
      if (!config || !this.ringVertexBuffer) continue;
      const ringCenter = [Number(ringDraw.model[12]), Number(ringDraw.model[13]), Number(ringDraw.model[14])] as const;
      if (!isRenderSphereVisible(ringCenter, modelRadius(ringDraw.model), frame)) continue;
      let resources = this.ringResources.get(ringDraw.id);
      if (!resources) {
        const uniform = this.device.createBuffer({ size: 304, usage: BUFFER_USAGE.UNIFORM | BUFFER_USAGE.COPY_DST });
        const bindGroup = this.device.createBindGroup({ layout: this.ringBindGroupLayout, entries: [{ binding: 0, resource: { buffer: uniform, offset: 0, size: 304 } }] });
        resources = { uniform, bindGroup }; this.ringResources.set(ringDraw.id, resources);
      }
      const uniforms = new Float32Array(76);
      uniforms.set(Array.from(frame.viewProjection).slice(0, 16), 0);
      uniforms.set(Array.from(ringDraw.model).slice(0, 16), 16);
      const ringSun = ringDraw.sunPosition ?? frame.sunPosition;
      const ringSunDistanceAU = Math.hypot(
        ringSun[0] - Number(ringDraw.model[12]),
        ringSun[1] - Number(ringDraw.model[13]),
        ringSun[2] - Number(ringDraw.model[14])
      );
      uniforms.set([config.color[0], config.color[1], config.color[2], solarIrradianceForDisplay(ringSunDistanceAU)], 32);
      uniforms.set([config.inner / config.outer, config.opacity, 1 / config.outer, ringDraw.shadowsEnabled === false ? 0 : 1], 36);
      uniforms.set([...(ringDraw.sunPosition ?? frame.sunPosition), ringDraw.shadowsEnabled === false ? 0 : (ringDraw.sunRadius ?? frame.sunRadius ?? 0)], 40);
      uniforms.set(ringDraw.shadowOccluders ?? ZERO_SHADOW_OCCLUDERS, 44);
      this.device.queue.writeBuffer(resources.uniform, 0, uniforms);
      pass.setPipeline(this.ringPipeline); pass.setBindGroup(0, resources.bindGroup);
      pass.setVertexBuffer(0, this.ringVertexBuffer); pass.draw(this.ringVertexCount);
      metrics.drawCalls++;metrics.ringCount++;metrics.submittedVertices+=this.ringVertexCount;metrics.triangles+=Math.max(0,this.ringVertexCount-2);
    }
    for (const orbit of frame.orbits) {
      let resources = this.orbitResources.get(orbit.id);
      const requiredBytes = Math.max(12, (orbit.points.byteLength + 3) & ~3);
      if (!resources || resources.capacity < requiredBytes) {
        resources?.vertex.destroy(); resources?.uniform.destroy();
        const vertex = this.device.createBuffer({ size: requiredBytes, usage: BUFFER_USAGE.VERTEX | BUFFER_USAGE.COPY_DST });
        const uniform = this.device.createBuffer({ size: 144, usage: BUFFER_USAGE.UNIFORM | BUFFER_USAGE.COPY_DST });
        const bindGroup = this.device.createBindGroup({ layout: this.orbitBindGroupLayout, entries: [{ binding: 0, resource: { buffer: uniform, offset: 0, size: 144 } }] });
        resources = { vertex, uniform, bindGroup, capacity: requiredBytes, points: null, count: 0 };
        this.orbitResources.set(orbit.id, resources);
      }
      if (resources.points !== orbit.points || resources.count !== orbit.points.length / 3) {
        this.device.queue.writeBuffer(resources.vertex, 0, orbit.points);
        resources.points = orbit.points; resources.count = orbit.points.length / 3;
      }
      const uniforms = new Float32Array(36);
      uniforms.set(Array.from(frame.viewProjection).slice(0, 16), 0);
      uniforms.set(Array.from(orbit.model).slice(0, 16), 16);
      uniforms.set([orbit.color[0], orbit.color[1], orbit.color[2], Math.max(0, Math.min(1, orbit.opacity))], 32);
      this.device.queue.writeBuffer(resources.uniform, 0, uniforms);
      pass.setPipeline(this.orbitPipeline); pass.setBindGroup(0, resources.bindGroup);
      pass.setVertexBuffer(0, resources.vertex); pass.draw(resources.count);
      metrics.drawCalls++;metrics.orbitCount++;metrics.submittedVertices+=resources.count;
    }
    pass.end();
    const postPasses=this.encodePost(encoder,frame);metrics.postProcessingPasses=postPasses;metrics.renderPasses+=postPasses;
    const uploads=Number(this.geodesicSystem?.getCacheDiagnostics().uploadCount??this.previousUploadCount);
    metrics.surfaceUploadsPerFrame=Math.max(0,uploads-this.previousUploadCount);this.previousUploadCount=uploads;
    const slot=this.activeTimestampSlot,queryCount=this.timestampQueryCursor;
    if(slot&&this.timestampQuerySet&&queryCount>0){
      encoder.resolveQuerySet(this.timestampQuerySet,0,queryCount,slot.resolve,0);
      encoder.copyBufferToBuffer(slot.resolve,0,slot.readback,0,queryCount*8);slot.busy=true;
      this.device.queue.submit([encoder.finish()]);for(const bindings of frame.volumeAtmosphere?.values()??[])bindings.dispose();this.geodesicSystem?.afterSubmit();this.readTimestampResults(slot,queryCount);
    }else { this.device.queue.submit([encoder.finish()]);for(const bindings of frame.volumeAtmosphere?.values()??[])bindings.dispose();this.geodesicSystem?.afterSubmit(); }
    metrics.backendEncodeMs=performance.now()-frameStarted;this.frameMetrics=metrics;this.activeTimestampSlot=null;
  }

  private isBackendReady(): boolean { return this.state === 'ready'; }

  async recover(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.recoveryPromise) return this.recoveryPromise;
    if (this.recoveryAttempts >= this.maxRecoveryAttempts) {
      this.error = 'WebGPU recovery limit reached after ' + this.maxRecoveryAttempts + ' attempts.';
      this.state = 'failed';
      return false;
    }
    this.recoveryAttempts++;
    this.recoveryPromise = (async () => {
      const previousDevice = this.device;
      this.state = 'initializing';
      this.disposeTimestampResources();
      // GPU arrays and meshes must be rebuilt for the new device, but generated CPU
      // pages and the worker pool remain valid and are reused by the replacement system.
      this.retainedSurfaceManager=this.geodesicSystem?.releaseManagerForRecovery()??this.retainedSurfaceManager;
      this.disposeGpuResources();
      previousDevice?.destroy?.();
      this.device = null;
      this.adapter = null;
      try {
        await this.initialize();
        const recovered=!this.disposed && this.isBackendReady();
        if(!recovered){this.retainedSurfaceManager?.dispose();this.retainedSurfaceManager=null;}
        return recovered;
      } catch {
        this.retainedSurfaceManager?.dispose();this.retainedSurfaceManager=null;
        return false;
      } finally {
        this.recoveryPromise = null;
      }
    })();
    return this.recoveryPromise;
  }

  private disposeGpuResources(preserveGeodesicSurface = false): void {
    this.volumeBrickCache?.dispose(); this.volumeBrickCache = null; this.volumeBrickCacheDevice = null;
    if(!preserveGeodesicSurface){
      this.geodesicSystem?.dispose(); this.geodesicSystem = null; this.geodesicSettingsKey = '';
    }
    for (const resources of this.bodyResources.values()) resources.uniform.destroy();
    this.bodyResources.clear();
    for (const resources of this.orbitResources.values()) { resources.vertex.destroy(); resources.uniform.destroy(); }
    this.orbitResources.clear();
    for (const resources of this.ringResources.values()) resources.uniform.destroy();
    this.ringResources.clear();
    this.ringVertexBuffer?.destroy?.(); this.ringVertexBuffer = null; this.ringVertexCount = 0;
    for (const mesh of this.meshResources.values()) { mesh.positions.destroy(); mesh.normals.destroy(); mesh.indices.destroy(); }
    this.meshResources.clear();
    this.depthTexture?.destroy?.(); this.depthTexture = null;
    this.msaaColorTexture?.destroy?.(); this.msaaColorTexture = null;
    for(const texture of [this.sceneTexture,this.brightTexture,this.pingTexture,this.pongTexture])texture?.destroy?.();
    this.sceneTexture=this.brightTexture=this.pingTexture=this.pongTexture=null;
    for(const buffer of this.postUniforms)buffer.destroy?.();
    this.postUniforms=[];this.postGroups=[];this.postLayout=null;this.postSampler=null;this.postPipelines={};
    this.pipeline = null;
    this.effectPipeline = null;
    this.orbitPipeline = null;
    this.orbitBindGroupLayout = null;
    this.ringPipeline = null;
    this.ringBindGroupLayout = null;
    this.emptyVolumeAtmosphereTexture?.destroy?.(); this.emptyVolumeAtmosphereTexture = null;
    this.emptyVolumeAtmosphereBuffer?.destroy?.(); this.emptyVolumeAtmosphereBuffer = null;
    this.emptyVolumeAtmosphereBindGroup = null; this.volumeAtmosphereBindGroupLayout = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifecycleGeneration++;
    this.disposeTimestampResources();
    this.disposeGpuResources();
    this.retainedSurfaceManager?.dispose();this.retainedSurfaceManager=null;
    this.device?.destroy();
    this.state = 'disposed';
  }
}
