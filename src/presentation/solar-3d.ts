import { AU } from '../physics/constants.ts';
import { LightingSystem } from '../rendering/lighting/lighting-system.ts';
import { AtmosphereSystem } from '../rendering/atmosphere/atmosphere-system.ts';
import { CloudSystem, type CloudLayer } from '../rendering/atmosphere/cloud-system.ts';
import { createGraphicsSettings, type GraphicsSettings } from '../rendering/quality/quality-settings.ts';
import { AdaptiveQuality } from '../rendering/quality/adaptive-quality.ts';
import { selectMeshLod, planetaryLabelOpacity, projectedOrbitRadius, heliocentricVisibility, satelliteDetailVisibility, buildOrbitRibbon } from '../rendering/quality/render-lod.ts';
import { calculateEclipse } from '../rendering/lighting/eclipse-system.ts';
import { createGeologicalProfile, surfaceSeedForId } from '../rendering/geodesic/surface-profile.ts';
import { WebGPUBackend, summarizeFrameTimes, type WebGPUBodyDraw } from '../rendering/webgpu/webgpu-backend.ts';
import { atmosphereScaleHeightRatio } from '../rendering/webgpu/atmosphere-scattering.ts';
import { gasGiantProfileForId } from '../rendering/atmosphere/gas-giant-profile.ts';
import type { VolumeMaterialCatalog } from '../planetary-simulation/volume-materials.ts';
import { createAtmosphereVolumePatch } from '../planetary-simulation/atmosphere-volume-generator.ts';
import type { AtmosphereVolumePatch } from '../planetary-simulation/atmosphere-volume-generator.ts';
import { createSolidVolumePatch, type SolidVolumePatch } from '../planetary-simulation/solid-volume-generator.ts';
import type { SolidVolumeGpuLease } from '../rendering/webgpu/solid-volume-gpu-bridge.ts';
import type { GpuAtmosphereColumnLease } from '../rendering/atmosphere/volume-atmosphere-bridge.ts';
import type { VolumeAtmosphereAtlasBinding, VolumeAtmosphereGpuBindings } from '../rendering/webgpu/volume-atmosphere-bindings.ts';

const COLORS={sun:[1,.68,.24],mercury:[.48,.49,.5],venus:[.82,.62,.36],earth:[.2,.43,.82],moon:[.62,.65,.69],mars:[.72,.29,.2],io:[.82,.68,.24],titan:[.7,.43,.2],jupiter:[.7,.48,.31],saturn:[.76,.68,.48],uranus:[.35,.72,.76],neptune:[.22,.34,.76]};
const KINDS={sun:6,mercury:2,venus:5,earth:1,moon:2,mars:2,jupiter:3,saturn:3,uranus:4,neptune:4,titan:5};
const RING_OUTER_SCALES:Record<string,number>={saturn:2.32,jupiter:1.82,uranus:2.05,neptune:2.0};
const RING_INNER_SCALES:Record<string,number>={saturn:1.24,jupiter:1.28,uranus:1.45,neptune:1.48};
const RING_SHADOW_OPACITY:Record<string,number>={saturn:.72,jupiter:.22,uranus:.28,neptune:.20};
const TEXTURE_DETAIL_CAPS={low:.65,medium:.95,high:1.25,ultra:1.5};
const NAMES={sun:'Солнце',mercury:'Меркурий',venus:'Венера',earth:'Земля',moon:'Луна',mars:'Марс',jupiter:'Юпитер',saturn:'Сатурн',uranus:'Уран',neptune:'Нептун'};
const sub=(a,b)=>a.map((v,i)=>v-b[i]),dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0),cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],norm=a=>{const m=Math.hypot(...a)||1;return a.map(v=>v/m);};
export function createPerspectiveMatrix(fovRadians:number,aspect:number,near:number,far:number):number[]{
 if(!Number.isFinite(fovRadians)||fovRadians<=0||fovRadians>=Math.PI)throw new RangeError('Perspective field of view must be between zero and pi.');
 if(!Number.isFinite(aspect)||aspect<=0)throw new RangeError('Perspective aspect ratio must be positive.');
 if(!Number.isFinite(near)||!Number.isFinite(far)||near<=0||far<=near)throw new RangeError('Perspective clip planes must satisfy 0 < near < far.');
 const q=1/Math.tan(fovRadians/2),d=1/(near-far);
 // WebGPU використовує clip-space depth [0, 1], а не OpenGL [-1, 1].
 return[q/aspect,0,0,0,0,q,0,0,0,0,far*d,-1,0,0,far*near*d,0];
}
function lookAt(e,t,u){const z=norm(sub(e,t)),x=norm(cross(u,z)),y=cross(z,x);return[x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,-dot(x,e),-dot(y,e),-dot(z,e),1];}
function multiply(a,b){const o=Array(16);for(let c=0;c<4;c++)for(let r=0;r<4;r++)o[c*4+r]=a[r]*b[c*4]+a[4+r]*b[c*4+1]+a[8+r]*b[c*4+2]+a[12+r]*b[c*4+3];return o;}
export function bodyModelMatrix(body,radius,p,timeSeconds,state,parentState,rotationAngle=0){
 const relativePosition=state&&parentState?[state.position.x-parentState.position.x,state.position.y-parentState.position.y,state.position.z-parentState.position.z]:null;
 const relativeVelocity=state&&parentState?[state.velocity.x-parentState.velocity.x,state.velocity.y-parentState.velocity.y,state.velocity.z-parentState.velocity.z]:null;
 const mapVector=v=>[v[0],v[2],v[1]];
 if(body.tidalLock&&relativePosition&&relativeVelocity){
  let lockedSpinAxis;
  if(body.poleRightAscensionRad!==null&&body.poleRightAscensionRad!==undefined&&body.poleDeclinationRad!==null&&body.poleDeclinationRad!==undefined){
   const epsilon=23.4392911*Math.PI/180,ra=body.poleRightAscensionRad,dec=body.poleDeclinationRad;
   const equatorial=[Math.cos(dec)*Math.cos(ra),Math.cos(dec)*Math.sin(ra),Math.sin(dec)];
   const ecliptic=[equatorial[0],Math.cos(epsilon)*equatorial[1]+Math.sin(epsilon)*equatorial[2],-Math.sin(epsilon)*equatorial[1]+Math.cos(epsilon)*equatorial[2]];
   lockedSpinAxis=norm(mapVector(ecliptic));
  }else{
   const orbitNormal=norm(mapVector(cross(relativePosition,relativeVelocity)));
   const orbitX=norm(mapVector(relativePosition)),orbitY=norm(cross(orbitNormal,orbitX)),tilt=body.axialTiltRad??0;
   lockedSpinAxis=norm(orbitNormal.map((value,index)=>value*Math.cos(tilt)+orbitY[index]*Math.sin(tilt)));
  }
  const towardParent=norm(mapVector([parentState.position.x-state.position.x,parentState.position.y-state.position.y,parentState.position.z-state.position.z]));
  let forward=towardParent.map((value,index)=>value-lockedSpinAxis[index]*dot(towardParent,lockedSpinAxis));
  if(Math.hypot(...forward)<1e-7){
   const reference=[1,0,0],projection=dot(reference,lockedSpinAxis);
   forward=reference.map((value,index)=>value-lockedSpinAxis[index]*projection);
  }
  forward=norm(forward);
  const right=norm(cross(lockedSpinAxis,forward));
  forward=norm(cross(right,lockedSpinAxis));
  const angle=body.primeMeridianRad??0,ca=Math.cos(angle),sa=Math.sin(angle);
  const rotatedRight=right.map((value,index)=>value*ca-forward[index]*sa);
  const rotatedForward=right.map((value,index)=>value*sa+forward[index]*ca);
  return [rotatedRight[0]*radius,lockedSpinAxis[0]*radius,rotatedForward[0]*radius,0,
   rotatedRight[1]*radius,lockedSpinAxis[1]*radius,rotatedForward[1]*radius,0,
   rotatedRight[2]*radius,lockedSpinAxis[2]*radius,rotatedForward[2]*radius,0,p[0],p[1],p[2],1];
 }
 let spinAxis,forward;
 if(body.poleRightAscensionRad!==null&&body.poleRightAscensionRad!==undefined&&body.poleDeclinationRad!==null&&body.poleDeclinationRad!==undefined){
  const epsilon=23.4392911*Math.PI/180,ra=body.poleRightAscensionRad,dec=body.poleDeclinationRad;
  const equatorial=[Math.cos(dec)*Math.cos(ra),Math.cos(dec)*Math.sin(ra),Math.sin(dec)];
  const ecliptic=[equatorial[0],Math.cos(epsilon)*equatorial[1]+Math.sin(epsilon)*equatorial[2],-Math.sin(epsilon)*equatorial[1]+Math.cos(epsilon)*equatorial[2]];
  spinAxis=norm(mapVector(ecliptic));
  const equatorialNorth=mapVector([0,Math.sin(epsilon),Math.cos(epsilon)]);
  let reference=cross(equatorialNorth,spinAxis);
  if(Math.hypot(...reference)<1e-7){
   const axis=[1,0,0],projection=dot(axis,spinAxis);
   reference=axis.map((value,index)=>value-spinAxis[index]*projection);
  }
  forward=norm(reference);
 }else{
  const orbitNormal=relativePosition&&relativeVelocity?norm(mapVector(cross(relativePosition,relativeVelocity))):[0,1,0];
  const reference=[1,0,0],projection=dot(reference,orbitNormal);
  const orbitX=norm(reference.map((value,index)=>value-orbitNormal[index]*projection));
  const orbitY=norm(cross(orbitNormal,orbitX));
  const tilt=body.axialTiltRad??0;
  spinAxis=norm(orbitNormal.map((value,index)=>value*Math.cos(tilt)+orbitY[index]*Math.sin(tilt)));
  const projectionX=dot(orbitX,spinAxis);
  forward=norm(orbitX.map((value,index)=>value-spinAxis[index]*projectionX));
 }
 const right=norm(cross(spinAxis,forward));
 forward=norm(cross(right,spinAxis));
 const angle=rotationAngle??0,ca=Math.cos(angle),sa=Math.sin(angle);
 const rotatedRight=right.map((value,index)=>value*ca-forward[index]*sa);
 const rotatedForward=right.map((value,index)=>value*sa+forward[index]*ca);
 return [rotatedRight[0]*radius,spinAxis[0]*radius,rotatedForward[0]*radius,0,
  rotatedRight[1]*radius,spinAxis[1]*radius,rotatedForward[1]*radius,0,
  rotatedRight[2]*radius,spinAxis[2]*radius,rotatedForward[2]*radius,0,p[0],p[1],p[2],1];
}
function scaleModelMatrix(model,factor){return [model[0]*factor,model[1]*factor,model[2]*factor,0,model[4]*factor,model[5]*factor,model[6]*factor,0,model[8]*factor,model[9]*factor,model[10]*factor,0,model[12],model[13],model[14],1];}
function loadGraphicsSettings():GraphicsSettings{
 try{
  const current=localStorage.getItem('cosmo-riders.graphics.v2');
  const legacy=current?null:localStorage.getItem('cosmo-riders.graphics.v1');
  const saved=JSON.parse(current??legacy??'null') as Partial<GraphicsSettings>|null;
  const preset=saved&&['low','medium','high','ultra'].includes(saved.preset??'')?saved.preset!:'high';
  const base=createGraphicsSettings(preset);
  // Migrate the old 128/256 MiB page-cache override. Cache capacity follows the
  // selected quality preset; stale localStorage values must not silently cap Ultra.
  // Worker count is a runtime policy, not a user cache setting. Ignore stale
  // values persisted by older builds (which commonly pinned the pool to one worker).
  const geodesic={...base.geodesic,...(saved?.geodesic??{}),workerCount:base.geodesic.workerCount,cpuBudgetBytes:base.geodesic.cpuBudgetBytes};
  return saved?{...base,...saved,adaptiveQuality:current?Boolean(saved.adaptiveQuality):false,preset,geodesic}: {...base,geodesic};
 }catch{return createGraphicsSettings('high');}
}
/** Обчислює ближню та дальню площини так, щоб близький рельєф не відсікався near plane. */
export function calculateCameraClipPlanes(cameraRadiusAU:number,focusRadiusAU:number,stellarDistanceAU=0):readonly [number,number]{
 const cameraRadius=Math.max(0,Number.isFinite(cameraRadiusAU)?cameraRadiusAU:0);
 const radius=Math.max(0,Number.isFinite(focusRadiusAU)?focusRadiusAU:0);
 if(radius<=0)return[Math.max(1e-10,cameraRadius*.01),100];
 const clearance=Math.max(0,cameraRadius-radius);
 const near=Math.max(1e-12,Math.min(cameraRadius*.05,clearance>0?clearance*.1:cameraRadius*.001));
 // Keep Neptune's orbit and the primary star inside the frustum during close focus.
 // This prevents a moving far-plane wall from cutting the orbital scene into a black edge.
 const heliocentricMapVisible=cameraRadius>=0.15;
 const far=radius>0?Math.max(heliocentricMapVisible?70:0,cameraRadius*64,radius*4096,Math.max(0,stellarDistanceAU)+0.01):100;
 return[near,far];
}


export interface Solar3DAtmosphereVolumeSource {
 catalog: VolumeMaterialCatalog;
 lease: GpuAtmosphereColumnLease & { readonly atlases?: readonly VolumeAtmosphereAtlasBinding[] };
 channels: { density: string; temperature?: string; composition?: string; cloudDensity?: string };
}
export type Solar3DAtmosphereVolumeProvider = (
 body: any,
 state: any,
 context: { cameraPosition: readonly number[]; timeSeconds: number }
) => Solar3DAtmosphereVolumeSource | null;

export class Solar3DView{
 [key: string]: any;
 private readonly surfaceProfileCache = new Map<string,{source:object;profile:ReturnType<typeof createGeologicalProfile>}>();
 private readonly atmosphereVolumePatchCache = new Map<string,AtmosphereVolumePatch>();
  private readonly solidVolumePatchCache = new Map<string,SolidVolumePatch>();
 private atmosphereVolumeProvider: Solar3DAtmosphereVolumeProvider | null = null;
 private atmosphereVolumeProviderError: string | null = null;
 private requestedGraphics!:GraphicsSettings;
 private adaptiveQuality!:AdaptiveQuality;
 private adaptiveQualityLevel:GraphicsSettings['preset']='high';
 private applyAdaptiveGraphics(requested:GraphicsSettings):GraphicsSettings{
  if(!requested.adaptiveQuality)return{...requested,geodesic:{...requested.geodesic}};
  const active=createGraphicsSettings(this.adaptiveQualityLevel);
  const rank:Record<GraphicsSettings['preset'],number>={low:0,medium:1,high:2,ultra:3};
  const textureQuality=rank[requested.textureQuality]<=rank[active.textureQuality]?requested.textureQuality:active.textureQuality;
  return{
   ...requested,
   renderScale:Math.min(requested.renderScale,active.renderScale),
   msaaSamples:Math.min(requested.msaaSamples,active.msaaSamples),
   atmosphereIntensity:Math.min(requested.atmosphereIntensity,active.atmosphereIntensity),
   atmosphereSamples:Math.min(requested.atmosphereSamples,active.atmosphereSamples),
   clouds:requested.clouds&&active.clouds,
   cloudDetail:Math.min(requested.cloudDetail,active.cloudDetail),
   bloom:requested.bloom&&active.bloom,
   bloomIterations:Math.min(requested.bloomIterations,active.bloomIterations),
   glare:requested.glare&&active.glare,
   lensFlare:requested.lensFlare&&active.lensFlare,
   shadowOccluders:Math.min(requested.shadowOccluders,active.shadowOccluders),
   maxMeshLod:Math.min(requested.maxMeshLod,active.maxMeshLod),
   textureQuality,
   geodesic:{...requested.geodesic}
  };
 }
 private surfaceProfileFor(body:Parameters<typeof createGeologicalProfile>[0]){
  const cached=this.surfaceProfileCache.get(body.id);
  if(cached?.source===body)return cached.profile;
  const profile=createGeologicalProfile(body);
  this.surfaceProfileCache.set(body.id,{source:body,profile});
  return profile;
 }
 readonly ready:Promise<void>;
 /** Connects optional simulation-owned XYZ atmosphere fields to the active WebGPU frame. */
 setAtmosphereVolumeProvider(provider: Solar3DAtmosphereVolumeProvider | null): void {
  this.atmosphereVolumeProvider = provider;
  this.atmosphereVolumeProviderError = null;
 }
 get atmosphereVolumeError(): string | null { return this.atmosphereVolumeProviderError; }
 private createRuntimeAtmosphereVolumeSource(body:any,radialDirection:readonly number[],cameraDistanceM:number,viewportHeightPx:number):Solar3DAtmosphereVolumeSource|null{
  const profile=this.atmosphereSystem.getProfile(body.id);
  if(!profile||!this.webgpuBackend)return null;
  const clouds=this.cloudSystem.getLayers(body.id);
  const radialLength=Math.hypot(...radialDirection);
  if(!Number.isFinite(radialLength)||radialLength<=1e-9)return null;
  const radial=[radialDirection[0]/radialLength,radialDirection[1]/radialLength,radialDirection[2]/radialLength] as const;
  const brickCoord=radial.map(value=>Math.round((value+1)*10000));
  const cacheKey=body.id+':'+brickCoord.join(',');
  let patch=this.atmosphereVolumePatchCache.get(cacheKey);
  if(!patch){
   const surfacePositionM=radial.map(value=>value*profile.groundRadiusM) as [number,number,number];
   patch=createAtmosphereVolumePatch({profile,clouds,surfacePositionM,revision:1});
   this.atmosphereVolumePatchCache.set(cacheKey,patch);
   while(this.atmosphereVolumePatchCache.size>24){const oldest=this.atmosphereVolumePatchCache.keys().next().value;if(oldest===undefined)break;this.atmosphereVolumePatchCache.delete(oldest);}
  }else{
   this.atmosphereVolumePatchCache.delete(cacheKey);this.atmosphereVolumePatchCache.set(cacheKey,patch);
  }
  const spacingM=2*patch.maximumAltitudeM/17;
  const channels={density:'atmosphere-density',cloudDensity:clouds.length?'cloud-density':undefined};
  const lease=this.webgpuBackend.prepareAtmosphereVolumeColumn(patch.catalog,patch.bricks,{
   bodyId:body.id,surfacePositionM:patch.surfacePositionM,radialDirection:patch.radialDirection,
   altitudesM:[0,patch.maximumAltitudeM],channels
  },{
   cameraDistanceM,bodyRadiusM:profile.groundRadiusM,baseVoxelSizeM:spacingM,
   viewportHeightPx:Math.max(1,viewportHeightPx),verticalFovRadians:Math.PI/3,
   targetPixelsPerVoxel:1.25,maxLevel:4,minimumBodyPixels:0.25
  });
  if(!lease.views.length){lease.release();return null;}
  return{catalog:patch.catalog,lease,channels};
 }
 /**
  * Generates a bounded, camera-facing XYZ crust patch; it is not a global interior grid.
  */
 private createRuntimeSolidVolumePatch(profile:any,bodyId:string,radialDirection:readonly number[]):SolidVolumePatch|null{
  if(!profile||profile.kind==='gas-giant'||profile.kind==='ice-giant')return null;
  const length=Math.hypot(...radialDirection);if(!Number.isFinite(length)||length<=1e-9)return null;
  const radial=radialDirection.map(value=>value/length) as [number,number,number];
  const key=bodyId+':'+radial.map(value=>Math.round(value*18)).join(',');
  let patch=this.solidVolumePatchCache.get(key);
  if(!patch){
   const spacingM=Math.max(250,profile.meanRadiusM*0.0015);
   const centerM=radial.map(value=>value*Math.max(0,profile.meanRadiusM-spacingM*8.5)) as [number,number,number];
   patch=createSolidVolumePatch({profile,centerM,spacingM,revision:profile.algorithmVersion,dimensions:18});
   this.solidVolumePatchCache.set(key,patch);
   while(this.solidVolumePatchCache.size>20){const oldest=this.solidVolumePatchCache.keys().next().value;if(oldest===undefined)break;this.solidVolumePatchCache.delete(oldest);}
  }else{this.solidVolumePatchCache.delete(key);this.solidVolumePatchCache.set(key,patch);}
  return patch;
 }
 constructor(canvas){
  this.canvas=canvas;this.disposed=false;this.webgpuBackend=null;this.webgpuCanvas=canvas;this.backendPreference='webgpu';this.activeBackend='WebGPU';this.backendFallbackReason=null;this.ready=this.initialize();
 }
 private readBackendPreference():'webgpu'{return 'webgpu';}
 private async initializeWebGPUBackend():Promise<boolean>{
  if(this.disposed)return false;if(this.webgpuBackend?.state==='ready')return true;
  const canvas=this.canvas;canvas.classList.add('solar-webgpu-canvas');canvas.setAttribute('aria-label','WebGPU Solar System renderer');
  Object.assign(canvas.style,{position:'absolute',inset:'0',display:'block',width:'100%',height:'100%',pointerEvents:'auto',zIndex:'0',visibility:'hidden'});
  this.webgpuCanvas=canvas;
  const backend=new WebGPUBackend(canvas);this.webgpuBackend=backend;
  try{
   await backend.ready;
   if(this.disposed){backend.dispose();return false;}
   if(backend.state!=='ready')throw new Error(backend.error??'WebGPU initialization did not reach ready state.');
   this.backendFallbackReason=null;this.activeBackend='WebGPU';canvas.style.visibility='visible';
   this.webgpuLossHandler=()=>{void this.handleWebGPUDeviceLoss();};window.addEventListener('graphics-backend-lost',this.webgpuLossHandler);
   return true;
  }catch(error){
   this.backendFallbackReason=error instanceof Error?error.message:String(error);
   backend.dispose();if(this.webgpuBackend===backend)this.webgpuBackend=null;
   canvas.style.visibility='hidden';this.activeBackend='WebGPU unavailable';return false;
  }
 }
 private async handleWebGPUDeviceLoss():Promise<void>{
  const backend=this.webgpuBackend;if(!backend||this.disposed)return;
  const recovered=await backend.recover();if(this.disposed)return;
  if(recovered&&backend.state==='ready'){
   this.activeBackend='WebGPU';this.backendFallbackReason=null;
   this.canvas.style.visibility='visible';
  }else{
   this.backendFallbackReason=backend.error??'WebGPU device recovery failed; no graphics fallback is available.';
   this.activeBackend='WebGPU unavailable';
   this.canvas.style.visibility='hidden';
  }
 }
 private observeLongTasks():void{
  if(typeof PerformanceObserver==='undefined')return;
  try{
   const supported=(PerformanceObserver as any).supportedEntryTypes as string[]|undefined;
   if(supported&&!supported.includes('longtask'))return;
   const observer=new PerformanceObserver(list=>{
    for(const entry of list.getEntries()){this.longTaskCount++;this.longestLongTaskMs=Math.max(this.longestLongTaskMs,entry.duration);}
   });
   observer.observe({entryTypes:['longtask']});this.longTaskObserver=observer;
  }catch{/* Long Task timing is optional and must never block startup. */}
 }
 private markInitializationStage(name:string):void{
  const now=performance.now(),start=this.initializationStageStartedAt??this.initializationStartedAt??now;
  this.initializationStages[name]=now-start;this.initializationStageStartedAt=now;
 }
 private async yieldToBrowser():Promise<void>{
  const ended=performance.now(),started=this.syncSliceStartedAt??ended;
  this.longestSynchronousChunkMs=Math.max(this.longestSynchronousChunkMs,ended-started);
  await new Promise<void>(resolve=>requestAnimationFrame(()=>{this.syncSliceStartedAt=performance.now();resolve();}));
 }
 private async initialize():Promise<void>{
  const canvas=this.canvas;
  this.initializationStartedAt=performance.now();this.initializationStageStartedAt=this.initializationStartedAt;this.initializationStages={};
  this.syncSliceStartedAt=this.initializationStartedAt;this.longestSynchronousChunkMs=0;this.longTaskCount=0;this.longestLongTaskMs=0;
  this.observeLongTasks();this.requestedGraphics=loadGraphicsSettings();this.adaptiveQuality=new AdaptiveQuality(this.requestedGraphics.preset);this.adaptiveQualityLevel=this.requestedGraphics.preset;this.graphics=this.applyAdaptiveGraphics(this.requestedGraphics);this.backendPreference='webgpu';
  const webgpuReady=await this.initializeWebGPUBackend();
  if(!webgpuReady)throw new Error('Cosmo-riders требует WebGPU: '+(this.backendFallbackReason??'инициализация WebGPU не удалась.'));
  this.exposureCompensation=this.graphics.exposure;this.lastExposureUpdateMs=0;this.lastFrameDurationMs=0;this.averageFrameDurationMs=0;this.frameIntervalSamples=[];this.lastFrameStartedAt=0;
  this.orbitSegmentCounts=new Map();this.orbitVisibilityStates=new Map();this.orbitSourceRefs=new Map();
  this.orbitCache=new Map();this.stellarSourceDefinitions=new Map();this.projected=[];this.labelNodes=new Map();
  await this.yieldToBrowser();this.markInitializationStage('webgpu-device-ready');
  this.graphicsChangeHandler=(event:Event)=>{
   const value=(event as CustomEvent<Partial<GraphicsSettings>>).detail??{};
   const previousPreset=this.requestedGraphics.preset;
   const previousAdaptive=this.requestedGraphics.adaptiveQuality;
   this.requestedGraphics={...this.requestedGraphics,...value,geodesic:{...this.requestedGraphics.geodesic,...(value.geodesic??{})}};
   if(value.preset&&value.preset!==previousPreset||value.adaptiveQuality!==undefined&&value.adaptiveQuality!==previousAdaptive){
    this.adaptiveQuality=new AdaptiveQuality(this.requestedGraphics.preset);
    this.adaptiveQualityLevel=this.requestedGraphics.preset;
   }
   if(!this.requestedGraphics.adaptiveQuality)this.adaptiveQualityLevel=this.requestedGraphics.preset;
   this.graphics=this.applyAdaptiveGraphics(this.requestedGraphics);
  };
  window.addEventListener('graphics-settings-change',this.graphicsChangeHandler);
  this.atmosphereSystem=new AtmosphereSystem();this.cloudSystem=new CloudSystem();this.lighting=new LightingSystem();
  this.yaw=.72;this.pitch=1.28;this.distance=38;this.target=[0,0,0];this.focusOffset=[0,0,0];this.cameraOrigin=[0,0,0];
  this.drag=null;this.focusId=null;this.focusTransition=null;
  this.labels=document.createElement('div');this.labels.className='body-label-layer';canvas.parentElement.append(this.labels);this.bind();
  this.markInitializationStage('webgpu-scene-ready');
 }
 getGraphicsDiagnostics(){
  const backend=this.webgpuBackend,limits=backend?.device?.limits??{};
  const surfaceCache=backend?.surfaceCacheDiagnostics??null;
  const surfaceRenderer=surfaceCache?.visibleGeodesicTiles>0?'webgpu-geodesic-tiles'
   :surfaceCache?.rendererInitializationError?'geodesic-renderer-error'
   :surfaceCache?'webgpu-geodesic-pending':'webgpu-procedural-sphere';
  return{
   backendPreference:'webgpu',activeBackend:this.activeBackend??'WebGPU',webgpuAvailable:Boolean((navigator as any).gpu),
   webgpuState:backend?.state??'unavailable',webgpuFormat:backend?.format??null,
   webgpuAdapterInfo:backend?.adapter?.info?.description??backend?.adapter?.info?.device??null,
   webgpuError:backend?.error??this.backendFallbackReason??null,webgpuInitializationMs:backend?.initializationMs??0,
   initializationStages:{...(this.initializationStages??{})},initializationElapsedMs:this.initializationStartedAt?performance.now()-this.initializationStartedAt:0,
   performance:{...summarizeFrameTimes(this.frameIntervalSamples??[]),cpuFrameMs:this.lastFrameDurationMs??0,...(backend?.performanceDiagnostics??{}),gpuUtilizationPercent:null},
   requestedQuality:this.requestedGraphics?.preset??this.graphics?.preset??'high',adaptiveQualityEnabled:Boolean(this.requestedGraphics?.adaptiveQuality),adaptiveQualityLevel:this.adaptiveQualityLevel??this.graphics?.preset??'high',
   longestSynchronousChunkMs:this.longestSynchronousChunkMs??0,longTaskCount:this.longTaskCount??0,longestLongTaskMs:this.longestLongTaskMs??0,
   webgl2:false,maxArrayTextureLayers:backend?.maxTextureArrayLayers??'—',maxTextureSize:limits.maxTextureDimension2D??'—',
   maxVertexTextureImageUnits:'—',maxFragmentTextureImageUnits:'—',maxCombinedTextureImageUnits:'—',
   maxVertexUniformVectors:'—',maxFragmentUniformVectors:'—',maxVertexAttributes:'—',extensions:[],
   mode:'webgpu',active:backend?.state==='ready'?'WebGPU':'WebGPU unavailable',rendererState:backend?.state??'unavailable',
   pendingRendererState:null,pendingRendererError:null,activeRenderScale:backend?.activeRenderScale??1,activeSceneSize:backend?.activeSceneSize??[0,0],activeMsaaSamples:backend?.activeMsaaSamples??1,
   surfaceRenderer,surfaceCacheDiagnostics:surfaceCache,rendererFailureCount:backend?.state==='failed'?1:0,
   fallbackReason:backend?.state==='ready'?'WebGPU is the only renderer.':this.backendFallbackReason??'WebGPU is unavailable.'
  };
 }
 configurePlanetEffects(){
  const profiles=[
   {id:'earth',height:110000,color:[.22,.48,1.0],mie:.62,intensity:1.0,rayleighScaleHeightM:8400,mieScaleHeightM:1200,mieAnisotropy:.76},
   {id:'titan',height:400000,color:[.72,.43,.18],mie:.96,intensity:1.25,rayleighScaleHeightM:20000,mieScaleHeightM:9000,mieAnisotropy:.68},
   {id:'venus',height:250000,color:[1.0,.58,.28],mie:.92,intensity:1.1,rayleighScaleHeightM:15900,mieScaleHeightM:6500,mieAnisotropy:.82},
   {id:'mars',height:100000,color:[1.0,.34,.19],mie:.34,intensity:.72,rayleighScaleHeightM:10800,mieScaleHeightM:3200,mieAnisotropy:.68},
   {id:'jupiter',height:1200000,color:[.82,.62,.43],mie:.48,intensity:.58,rayleighScaleHeightM:27000,mieScaleHeightM:10000,mieAnisotropy:.76},
   {id:'saturn',height:900000,color:[.91,.73,.49],mie:.52,intensity:.52,rayleighScaleHeightM:45000,mieScaleHeightM:16000,mieAnisotropy:.76},
   {id:'uranus',height:500000,color:[.42,.82,.88],mie:.36,intensity:.48,rayleighScaleHeightM:22000,mieScaleHeightM:8000,mieAnisotropy:.74},
   {id:'neptune',height:500000,color:[.28,.48,1.0],mie:.44,intensity:.55,rayleighScaleHeightM:20000,mieScaleHeightM:8000,mieAnisotropy:.76}
  ] as const;
  for(const profile of profiles){
   const body=this.systemBodyById?.get(profile.id);
   if(body)this.atmosphereSystem.setProfile({
    bodyId:profile.id,groundRadiusM:body.meanRadiusM,atmosphereHeightM:profile.height,rayleigh:profile.color,
    mie:profile.mie,rayleighScaleHeightM:profile.rayleighScaleHeightM,mieScaleHeightM:profile.mieScaleHeightM,
    mieAnisotropy:profile.mieAnisotropy,intensity:profile.intensity
   });
  }
  const cloudProfiles:Record<string,CloudLayer[]> = {
   earth:[
    {id:'high-cirrus',material:'water-ice',altitudeM:10500,thicknessM:2600,coverage:.28,opacity:.34,wind:[.00013,.00007],scale:8.8,detail:5,erosion:.72,verticalWindShear:.22},
    {id:'mid-altostratus',material:'water-droplet',altitudeM:6500,thicknessM:3200,coverage:.43,opacity:.56,wind:[.00009,-.00005],scale:6.4,detail:4,erosion:.48,verticalWindShear:.08},
    {id:'low-cumulus',material:'water-droplet',altitudeM:1800,thicknessM:1800,coverage:.38,opacity:.78,wind:[.0002,.0001],scale:5.8,detail:5,erosion:.82,verticalWindShear:-.12}
   ],
   titan:[
    {id:'upper-haze-clouds',material:'hydrocarbon-haze',altitudeM:38000,thicknessM:12000,coverage:.7,opacity:.44,wind:[.000055,.00003],scale:4.6,detail:4,erosion:.3},
    {id:'methane-cloud-decks',material:'methane-ice',altitudeM:18000,thicknessM:7500,coverage:.58,opacity:.68,wind:[.00008,-.000025],scale:3.8,detail:4,erosion:.52}
   ],
   venus:[
    {id:'upper-sulfuric-haze',material:'sulfuric-acid',altitudeM:68000,thicknessM:18000,coverage:.72,opacity:.42,wind:[.00009,.00004],scale:5.2,detail:4,erosion:.22},
    {id:'middle-cloud-deck',material:'sulfuric-acid',altitudeM:56000,thicknessM:14000,coverage:.66,opacity:.72,wind:[.000075,-.000035],scale:4.4,detail:4,erosion:.34},
    {id:'lower-cloud-deck',material:'sulfuric-acid',altitudeM:48000,thicknessM:9000,coverage:.54,opacity:.52,wind:[.00006,.000025],scale:3.5,detail:3,erosion:.4}
   ],
   mars:[
    {id:'high-ice-clouds',material:'water-ice',altitudeM:28000,thicknessM:6500,coverage:.2,opacity:.28,wind:[.00011,.00006],scale:7.0,detail:4,erosion:.78}
   ],
   jupiter:[
    {id:'upper-ammonia-clouds',material:'ammonia-ice',altitudeM:120000,thicknessM:42000,coverage:.72,opacity:.68,wind:[.000035,.00002],scale:8.2,detail:5,erosion:.4,banding:.9,verticalWindShear:.28},
    {id:'middle-ammonium-hydrosulfide',material:'ammonium-hydrosulfide',altitudeM:70000,thicknessM:28000,coverage:.58,opacity:.62,wind:[.000025,-.000018],scale:7.2,detail:5,erosion:.5,banding:1,verticalWindShear:.16},
    {id:'deep-water-clouds',material:'water-droplet',altitudeM:35000,thicknessM:16000,coverage:.44,opacity:.38,wind:[.00002,.000014],scale:5.8,detail:4,erosion:.58,banding:.82,verticalWindShear:.06}
   ],
   saturn:[
    {id:'upper-ammonia-clouds',altitudeM:110000,thicknessM:38000,coverage:.68,opacity:.58,wind:[.00003,.000018],scale:7.0,detail:5,erosion:.42,banding:.92},
    {id:'middle-cloud-deck',altitudeM:65000,thicknessM:26000,coverage:.56,opacity:.52,wind:[.000024,-.000015],scale:6.0,detail:4,erosion:.5,banding:1},
    {id:'deep-water-clouds',altitudeM:32000,thicknessM:14000,coverage:.4,opacity:.32,wind:[.000018,.000012],scale:4.8,detail:4,erosion:.62,banding:.8}
   ],
   uranus:[
    {id:'upper-methane-clouds',material:'methane-ice',altitudeM:62000,thicknessM:20000,coverage:.46,opacity:.38,wind:[.000022,.000014],scale:5.8,detail:4,erosion:.55,banding:.68},
    {id:'lower-cloud-deck',altitudeM:30000,thicknessM:12000,coverage:.4,opacity:.28,wind:[.000016,-.00001],scale:4.6,detail:3,erosion:.62,banding:.52}
   ],
   neptune:[
    {id:'upper-methane-clouds',altitudeM:52000,thicknessM:17000,coverage:.5,opacity:.46,wind:[.000025,.000016],scale:6.2,detail:5,erosion:.66,banding:.72},
    {id:'lower-cloud-deck',altitudeM:26000,thicknessM:11000,coverage:.42,opacity:.34,wind:[.000018,-.000012],scale:5.0,detail:4,erosion:.58,banding:.6}
   ]
  };
  for(const [id,layers] of Object.entries(cloudProfiles)){
   if(this.systemBodyById?.has(id))this.cloudSystem.setLayers(id,layers);
  }
 }
 collectOccluders(body,bodyState,sunState,bodies,states,renderOrigin){
  const sx=sunState.position.x-bodyState.position.x,sy=sunState.position.y-bodyState.position.y,sz=sunState.position.z-bodyState.position.z;
  const sunDistance=Math.hypot(sx,sy,sz);if(sunDistance<=0)return{positions:new Float32Array(24),radii:new Float32Array(8),count:0};
  const direction=[sx/sunDistance,sy/sunDistance,sz/sunDistance];
  const candidates=[];
  for(const other of bodies){
   if(other.id===body.id||other.id==='sun')continue;
   const state=states.get(other.id);if(!state)continue;
   const dx=state.position.x-bodyState.position.x,dy=state.position.y-bodyState.position.y,dz=state.position.z-bodyState.position.z;
   const along=dx*direction[0]+dy*direction[1]+dz*direction[2];
   if(along<=0||along>=sunDistance)continue;
   const px=dx-direction[0]*along,py=dy-direction[1]*along,pz=dz-direction[2]*along;
   const perpendicular=Math.hypot(px,py,pz),radius=other.meanRadiusM;
   if(perpendicular>radius+body.meanRadiusM)continue;
   candidates.push({state,body:other,score:perpendicular/Math.max(radius,1)});
  }
  candidates.sort((a,b)=>a.score-b.score);
  const selected=candidates.slice(0,Math.min(8,this.graphics.shadowOccluders));
  const positions=new Float32Array(24),radii=new Float32Array(8);
  selected.forEach((item,index)=>{
   const mapped=this.mapPosition({x:item.state.position.x-renderOrigin.x,y:item.state.position.y-renderOrigin.y,z:item.state.position.z-renderOrigin.z});
   positions.set(mapped,index*3);radii[index]=item.body.meanRadiusM/AU;
  });
  return{positions,radii,count:selected.length};
 }


 bind(){
  const c=this.canvas;
  c.tabIndex=0;
  c.addEventListener('contextmenu',e=>e.preventDefault());
  c.addEventListener('pointerdown',e=>{
    if(e.button!==0&&e.button!==1&&e.button!==2)return;
    e.preventDefault();
    c.focus({preventScroll:true});
    this.drag={x:e.clientX,y:e.clientY,moved:false,button:e.button,pointerId:e.pointerId};
    c.setPointerCapture(e.pointerId);
  });
  c.addEventListener('pointermove',e=>{
    if(!this.drag||this.drag.pointerId!==e.pointerId)return;
    const dx=e.clientX-this.drag.x,dy=e.clientY-this.drag.y;
    this.drag.moved ||= Math.hypot(dx,dy)>3;
    // KSP-style map controls: RMB orbits the camera around the current target.
    if(this.drag.button===0||this.drag.button===2){
      // Left drag is the primary orbit gesture; right drag remains supported.
      this.yaw-=dx*.006;
      this.pitch=Math.max(-1.48,Math.min(1.48,this.pitch+dy*.006));
    // MMB pans in the camera's screen plane, with speed scaled to zoom level.
    }else if(this.drag.button===1){
      const scalePerPixel=2*this.distance*Math.tan(Math.PI/6)/Math.max(1,c.clientHeight);
      const right=[Math.cos(this.yaw),0,-Math.sin(this.yaw)];
      const up=[-Math.sin(this.yaw)*Math.sin(this.pitch),Math.cos(this.pitch),-Math.cos(this.yaw)*Math.sin(this.pitch)];
      const panTarget=this.focusId?this.focusOffset:this.target;for(let axis=0;axis<3;axis++)panTarget[axis]+=(-right[axis]*dx+up[axis]*dy)*scalePerPixel;
    }
    this.drag.x=e.clientX;
    this.drag.y=e.clientY;
  });
  const end=e=>{
    if(!this.drag||this.drag.pointerId!==e.pointerId)return;
    if(!this.drag.moved&&this.drag.button===0)this.pick(e);
    this.drag=null;
  };
  c.addEventListener('pointerup',end);
  c.addEventListener('pointercancel',()=>{this.drag=null;});
  c.addEventListener('lostpointercapture',()=>{this.drag=null;});
  c.addEventListener('wheel',e=>{
    e.preventDefault();
    const nextDistance=this.distance*Math.exp(e.deltaY*.001);
    if(Number.isFinite(nextDistance)){
      const focused=this.focusId?this.systemBodyById?.get(this.focusId):null;
      const minimum=focused?focused.meanRadiusM/AU*1.025:1e-8;
      this.distance=Math.max(minimum,Math.min(1e4,nextDistance));
    }
  },{passive:false});
  c.addEventListener('keydown',e=>{if(e.key==='Home')this.home();});
 }
 getGeodesicEarthDiagnostics(){
  const surfaceCache=this.webgpuBackend?.surfaceCacheDiagnostics??null;
  return {state:'webgpu',ready:this.webgpuBackend?.state==='ready',failed:this.webgpuBackend?.state==='failed',
   surfaceRenderer:surfaceCache?.visibleGeodesicTiles>0?'webgpu-geodesic-tiles':surfaceCache?.rendererInitializationError?'geodesic-renderer-error':surfaceCache?'webgpu-geodesic-pending':'webgpu-procedural-sphere',
   surfaceCacheDiagnostics:surfaceCache,fallbackReason:surfaceCache?.rendererInitializationError??surfaceCache?.lastMeshTaskError??surfaceCache?.lastUploadTaskError??this.webgpuBackend?.error??this.backendFallbackReason??null};
 }
 setStellarSource(id:string,positionSI:[number,number,number],options:{intensity?:number;color?:[number,number,number]}={}){
  if(!id||id==='sun')throw new TypeError('Use a unique non-primary stellar source id.');
  if(!positionSI.every(Number.isFinite))throw new TypeError('Stellar source coordinates must be finite SI values.');
  this.stellarSourceDefinitions.set(id,{positionSI:[...positionSI],intensity:options.intensity??22,color:options.color?[...options.color] as [number,number,number]:[1,1,1]});
 }
 removeStellarSource(id:string){if(id==='sun')throw new TypeError('The primary Sun source cannot be removed.');this.stellarSourceDefinitions.delete(id);this.lighting.removeSource(id);}
 focusOn(id,world,options:{immediate?:boolean}={}){
  const item=world?.bodies?.get(id);
  if(!item||!Number.isFinite(item.meanRadiusM)||item.meanRadiusM<=0)return false;
  const radius=item.meanRadiusM/AU;
  const nextDistance=Math.max(radius*18,1e-9);
  this.focusId=id;
  this.focusOffset=[0,0,0];
  if(options.immediate){this.distance=nextDistance;this.focusTransition=null;}
  else this.focusTransition={from:this.distance,to:nextDistance,started:performance.now(),duration:720};
  return true;
 }
 home(){this.yaw=.72;this.pitch=1.28;this.distance=38;this.target=[0,0,0];this.focusOffset=[0,0,0];this.cameraOrigin=[0,0,0];this.focusId=null;this.focusTransition=null;}
 mapPosition(p):[number,number,number]{return[p.x/AU,p.z/AU,p.y/AU];}
 pick(e){const r=this.canvas.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;let best=null,bestScore=Infinity;for(const [id,p] of this.projected){const hitRadius=Math.max(8,Math.min(72,p.projectedRadius??8));const d=Math.hypot(x-p.x,y-p.y),score=d/hitRadius;if(d<=hitRadius&&score<bestScore){bestScore=score;best=id;}}if(best){const item=this.projected.find(v=>v[0]===best),radius=item?.[1]?.radius??1e-5;this.focusId=best;this.focusOffset=[0,0,0];this.distance=Math.max(1e-10,radius*1.08);this.canvas.dispatchEvent(new CustomEvent('bodyselect',{detail:{id:best}}));}}
 project(vp,p,w,h){const[x,y,z]=p,cx=vp[0]*x+vp[4]*y+vp[8]*z+vp[12],cy=vp[1]*x+vp[5]*y+vp[9]*z+vp[13],cz=vp[2]*x+vp[6]*y+vp[10]*z+vp[14],cw=vp[3]*x+vp[7]*y+vp[11]*z+vp[15];return cw>0?{x:(cx/cw*.5+.5)*w,y:(1-(cy/cw*.5+.5))*h,z:cz/cw}:null;}
 drawOrbit(world,body,states,sunPosition,vp,mapper,opacity=1,eye,viewportHeight,bodyDistance,renderOrigin){
  if(!body.parentId||!body.orbitalElements)return;
  const parent=world.bodies.get(body.parentId),parentState=states.get(body.parentId);if(!parent||!parentState)return;
  const parentPosition=mapper(parent,parentState.position),parentDistance=Math.hypot(parentPosition[0]-eye[0],parentPosition[1]-eye[1],parentPosition[2]-eye[2]);
  const heliocentric=body.parentId==='sun',focusedPlanetMoon=this.focusId===body.parentId,focusedSatellite=this.focusId===body.id&&!heliocentric;
  if(heliocentric){
   // All parent-planet orbits follow the focused camera's system-map zoom together.
   const systemMapDistance=Math.hypot(eye[0],eye[1],eye[2]);
   opacity*=heliocentricVisibility(systemMapDistance);
  }
  else if(!focusedPlanetMoon&&!focusedSatellite)return;
  else if(focusedSatellite)opacity*=satelliteDetailVisibility(bodyDistance);
  const projected=projectedOrbitRadius(body.orbitalElements.semiMajorAxisM/AU,viewportHeight,parentDistance);
  let orbitVisible=this.orbitVisibilityStates.get(body.id)??projected>.08;
  if(orbitVisible?projected<.02:projected>.08)orbitVisible=!orbitVisible;
  this.orbitVisibilityStates.set(body.id,orbitVisible);if(!orbitVisible)return;
  const visibility=Math.max(0,Math.min(1,(projected-.035)/.36)),smoothVisibility=visibility*visibility*(3-2*visibility);
  opacity*=smoothVisibility;if(opacity<=0.001)return;
  const elements=body.orbitalElements;
  const targetSegments=Math.ceil(Math.max(256,Math.min(1024,256+projected*1.1+elements.eccentricity*640))/32)*32;
  let segments=this.orbitSegmentCounts.get(body.id)??256;
  if(targetSegments>segments*1.2||targetSegments<segments*.55){segments=targetSegments;this.orbitSegmentCounts.set(body.id,segments);}
  if(typeof world.ensureOrbitPath==='function')void world.ensureOrbitPath(body.id,segments).catch(error=>{this.orbitPathErrors??=new Map();this.orbitPathErrors.set(body.id,error instanceof Error?error.message:String(error));});
  const source=world.orbitPaths?.get(body.id);if(!source||source.length<6)return;
  let path=this.orbitCache.get(body.id);const sourceChanged=this.orbitSourceRefs.get(body.id)!==source;
  if(!path||path.length!==(segments+1)*3||sourceChanged){
   const sourceSegments=source.length/3-1;path=new Float32Array((segments+1)*3);
   for(let i=0;i<=segments;i++){
    const sourcePosition=i*sourceSegments/segments,lower=Math.floor(sourcePosition),upper=Math.min(sourceSegments,lower+1),blend=sourcePosition-lower;
    const a=lower*3,b=upper*3,o=i*3;
    path[o]=(source[a]+(source[b]-source[a])*blend)/AU;path[o+1]=(source[a+2]+(source[b+2]-source[a+2])*blend)/AU;path[o+2]=(source[a+1]+(source[b+1]-source[a+1])*blend)/AU;
   }
   this.orbitCache.set(body.id,path);this.orbitSourceRefs.set(body.id,source);
  }
  const parentRenderPosition=[(parentState.position.x-renderOrigin.x)/AU,(parentState.position.z-renderOrigin.z)/AU,(parentState.position.y-renderOrigin.y)/AU] as const;
  const ribbon=buildOrbitRibbon(path,parentRenderPosition,eye,viewportHeight,2.0),identity=[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
  this.webgpuOrbits.push({id:body.id,points:ribbon,model:identity,color:body.id==='earth'?[.4,.66,1]:[.32,.47,.64],opacity:.82*opacity});
 }
 render(world,states,timeSeconds,vesselState=null){
  const frameStarted=performance.now();
  this.frameIntervalSamples??=[];if(this.lastFrameStartedAt>0){this.frameIntervalSamples.push(frameStarted-this.lastFrameStartedAt);if(this.frameIntervalSamples.length>180)this.frameIntervalSamples.splice(0,this.frameIntervalSamples.length-180);}this.lastFrameStartedAt=frameStarted;
  if(this.focusTransition){
   const progress=Math.min(1,(performance.now()-this.focusTransition.started)/this.focusTransition.duration);
   const eased=progress*progress*(3-2*progress);
   this.distance=this.focusTransition.from+(this.focusTransition.to-this.focusTransition.from)*eased;
   if(progress>=1)this.focusTransition=null;
  }
  const c=this.canvas,r=c.getBoundingClientRect(),dpr=Math.min(window.devicePixelRatio||1,1.5);
  const rawWidth=Math.max(1,Math.round(r.width*dpr)),rawHeight=Math.max(1,Math.round(r.height*dpr));
  const rawPixels=rawWidth*rawHeight,pixelScale=rawPixels>1920*1080?Math.sqrt((1920*1080)/rawPixels):1;
  const w=Math.max(1,Math.round(rawWidth*pixelScale)),h=Math.max(1,Math.round(rawHeight*pixelScale));
  const sunState=states.get('sun')??{position:{x:0,y:0,z:0}};
  const sun=sunState.position,bodies=[...world.bodies.values()];
  this.systemBodyById=new Map(bodies.map(body=>[body.id,body]));
  if(!this.effectsConfigured){this.configurePlanetEffects();this.effectsConfigured=true;}
  const focus=this.focusId?world.bodies.get(this.focusId):null,focusState=focus?states.get(focus.id):null;
  // Экспозиция кадра не зависит от фокуса; ослабление света учитывается отдельно на поверхности.
  this.exposureCompensation=this.graphics.exposure;
  this.lastExposureUpdateMs=frameStarted;
  if(focusState){this.cameraOrigin=[0,0,0];this.target=this.focusOffset.slice();}
  else{this.cameraOrigin=[0,0,0];this.target=[0,0,0];}
  const eye=[this.target[0]+this.distance*Math.cos(this.pitch)*Math.sin(this.yaw),this.target[1]+this.distance*Math.sin(this.pitch),this.target[2]+this.distance*Math.cos(this.pitch)*Math.cos(this.yaw)];
  const focusRadius=focus?focus.meanRadiusM/AU:0;
  const stellarDistance=focusState?Math.hypot((sun.x-focusState.position.x)/AU-eye[0],(sun.z-focusState.position.z)/AU-eye[1],(sun.y-focusState.position.y)/AU-eye[2]):0;
  const [near,far]=calculateCameraClipPlanes(Math.hypot(...eye),focusRadius,stellarDistance);
  const vp=multiply(createPerspectiveMatrix(Math.PI/3,w/h,near,far),lookAt(eye,this.target,[0,1,0]));
  this.projected=[];
  const webgpuBodies:WebGPUBodyDraw[]=[];this.webgpuOrbits=[];this.webgpuRings=[];
  const renderOrigin=focusState?focusState.position:sun;
  const mapper=(body,p,out?:[number,number,number])=>{const x=(p.x-renderOrigin.x)/AU,y=(p.z-renderOrigin.z)/AU,z=(p.y-renderOrigin.y)/AU;if(out){out[0]=x;out[1]=y;out[2]=z;return out;}return[x,y,z] as [number,number,number];};
  const sunRenderPosition=mapper(null,sun);this.currentSunPosition=sunRenderPosition;
  if(this.lighting.getSources().some(source=>source.id==='sun'))this.lighting.updateSource('sun',{position:sunRenderPosition});
  else this.lighting.addSource({id:'sun',kind:'point',position:sunRenderPosition,intensity:22,color:[1,.96,.86]});
  // Keep externally registered stellar sources while refreshing the primary star position.
  for(const [id,source] of this.stellarSourceDefinitions){
   const position=mapper(null,{x:source.positionSI[0],y:source.positionSI[1],z:source.positionSI[2]});
   if(this.lighting.getSources().some(item=>item.id===id))this.lighting.updateSource(id,{position});
   else this.lighting.addSource({id,kind:'point',position,intensity:source.intensity,color:source.color});
  }
  for(const body of bodies){
  const bodyState=states.get(body.id);if(!bodyState)continue;
  const bodyPosition=mapper(body,bodyState.position);
  const bodyDistance=Math.hypot(bodyPosition[0]-eye[0],bodyPosition[1]-eye[1],bodyPosition[2]-eye[2]);
  this.drawOrbit(world,body,states,sun,vp,mapper,1,eye,h,bodyDistance,renderOrigin);
 }
  for(const body of bodies){
   const state=states.get(body.id);if(!state)continue;
   const p=mapper(body,state.position);if(!p)continue;
   const radius=body.meanRadiusM/AU,viewDistance=Math.hypot(p[0]-eye[0],p[1]-eye[1],p[2]-eye[2]);
   const px=radius*(h*this.graphics.renderScale/2)/(Math.tan(Math.PI/6)*Math.max(radius,viewDistance));
   const projectedScreen=this.project(vp,p,w/dpr,h/dpr);
   const level=selectMeshLod(px,this.graphics.maxMeshLod);
   
   const parentState=body.parentId?states.get(body.parentId):null;
   const rotationAngle=world.renderRotationAngles?.get(body.id)??world.rotationAngles?.get(body.id)??0;
   const model=bodyModelMatrix(body,radius,p,timeSeconds,state,parentState,rotationAngle);
   const surfaceProfile=this.surfaceProfileFor(body);
   const proceduralColor:[number,number,number]=surfaceProfile.kind==='icy'
    ?[.42+surfaceProfile.iceFraction*.30+surfaceProfile.ironFraction*.05,.47+surfaceProfile.iceFraction*.33,.50+surfaceProfile.iceFraction*.38]
    :surfaceProfile.kind==='volcanic'
     ?[.42+surfaceProfile.sulfurFraction*.5,.24+surfaceProfile.sulfurFraction*.3,.12+surfaceProfile.ironFraction*.08]
     :surfaceProfile.kind==='desert'
      ?[.50+surfaceProfile.ironFraction*.25,.32+surfaceProfile.ironFraction*.12,.18+surfaceProfile.silicateFraction*.08]
      :[.35+surfaceProfile.ironFraction*.32,.34+surfaceProfile.ironFraction*.22,.30+surfaceProfile.silicateFraction*.08];
   const bodyColor=COLORS[body.id]??(body.parentId?proceduralColor:[1,.72,.42]);
   const bodyKind=body.id==='mars'?7:body.id==='moon'?8:surfaceProfile.kind==='icy'?8:surfaceProfile.kind==='volcanic'?5:(KINDS[body.id]??(body.parentId?8:2));
   const webgpuBody:WebGPUBodyDraw={id:body.id,parentId:body.parentId,model,position:p,color:bodyColor as [number,number,number],star:!body.parentId,kind:bodyKind,seed:body.surfaceSeed??surfaceSeedForId(body.id),waterFraction:surfaceProfile.waterFraction,iceFraction:surfaceProfile.iceFraction,ironFraction:surfaceProfile.ironFraction,tectonicActivity:surfaceProfile.tectonicActivity,volcanicActivity:surfaceProfile.volcanicActivity,erosion:surfaceProfile.erosion,detail:Math.min(TEXTURE_DETAIL_CAPS[this.graphics.textureQuality]??1,Math.max(0,Math.min(1.5,Math.log2(Math.max(1,px)/18)/4))),lod:level,gasGiant:gasGiantProfileForId(body.id)??undefined,ringShadow:body.hasRings?{innerRadiusAU:body.meanRadiusM/AU*(RING_INNER_SCALES[body.id]??1.2),outerRadiusAU:body.meanRadiusM/AU*(RING_OUTER_SCALES[body.id]??2),opacity:RING_SHADOW_OPACITY[body.id]??.25}:undefined,surfaceProfile};
   webgpuBodies.push({id:body.id,model,...webgpuBody});
   const webgpuDraw=webgpuBodies[webgpuBodies.length-1];
   const occluders=this.collectOccluders(body,state,sunState,bodies,states,renderOrigin);
    const webgpuShadowOccluders=new Float32Array(32);
    for(let occluderIndex=0;occluderIndex<occluders.count;occluderIndex++){
     const sourceOffset=occluderIndex*3,targetOffset=occluderIndex*4;
     webgpuShadowOccluders[targetOffset]=occluders.positions[sourceOffset];
     webgpuShadowOccluders[targetOffset+1]=occluders.positions[sourceOffset+1];
     webgpuShadowOccluders[targetOffset+2]=occluders.positions[sourceOffset+2];
     webgpuShadowOccluders[targetOffset+3]=occluders.radii[occluderIndex];
    }
    webgpuDraw.shadowOccluders=webgpuShadowOccluders;
    webgpuDraw.shadowsEnabled=this.graphics.shadows;
   // Затміння обчислюється окремо для кожного фрагмента поверхні в WebGPU.
   webgpuDraw.eclipseVisibility=1;
   if(body.hasRings){
    const ringModel=scaleModelMatrix(model,RING_OUTER_SCALES[body.id]??2.0);
    this.webgpuRings.push({id:body.id,model:ringModel,shadowOccluders:webgpuShadowOccluders,sunPosition:sunRenderPosition,sunRadius:696340000/AU,shadowsEnabled:this.graphics.shadows});
   }
   const profile=this.atmosphereSystem.getProfile(body.id);
   const cloudLayers=this.cloudSystem.getLayers(body.id);
   if(this.graphics.atmosphere&&profile){
    webgpuDraw.atmosphere={color:profile.rayleigh,intensity:(profile.intensity??1)*this.graphics.atmosphereIntensity,thicknessRatio:profile.atmosphereHeightM/body.meanRadiusM,mie:profile.mie,anisotropy:profile.mieAnisotropy,rayleighScaleHeightRatio:atmosphereScaleHeightRatio(profile.rayleighScaleHeightM,body.meanRadiusM),mieScaleHeightRatio:atmosphereScaleHeightRatio(profile.mieScaleHeightM,body.meanRadiusM),aerosols:(profile.aerosols??[]).slice(0,4).map(layer=>({baseAltitudeRatio:layer.baseAltitudeM/body.meanRadiusM,topAltitudeRatio:layer.topAltitudeM/body.meanRadiusM,scaleHeightRatio:layer.scaleHeightM/body.meanRadiusM,extinctionTimesRadius:layer.referenceExtinctionPerM*body.meanRadiusM,singleScatteringAlbedo:layer.singleScatteringAlbedo,anisotropy:layer.anisotropy,tint:layer.tint,latitudeContrast:layer.latitudeContrast??0,longitudeContrast:layer.longitudeContrast??0,longitudePhase:layer.longitudePhase??0}))};
   }
   if(this.graphics.clouds&&cloudLayers.length){
    webgpuDraw.clouds=cloudLayers.map(layer=>({altitudeRatio:layer.altitudeM/body.meanRadiusM,thicknessRatio:(layer.thicknessM??Math.max(1000,layer.altitudeM*.22))/body.meanRadiusM,coverage:layer.coverage,opacity:layer.opacity,scale:layer.scale,wind:layer.wind,erosion:layer.erosion??.45,banding:layer.banding??0,detail:layer.detail??3,tint:layer.tint??[.84,.9,.97],singleScatteringAlbedo:layer.singleScatteringAlbedo??.9,anisotropy:layer.anisotropy??.65,verticalProfileExponent:layer.verticalProfileExponent??1,verticalPeakOffset:layer.verticalPeakOffset??0,verticalWindShear:layer.verticalWindShear??0,latitudeContrast:layer.latitudeContrast??0,longitudeContrast:layer.longitudeContrast??0,longitudePhase:layer.longitudePhase??0,edgeSoftness:layer.edgeSoftness??.13,clearingStrength:layer.clearingStrength??.32}));
   }
   const screen=projectedScreen;
   if(screen&&screen.z>=0&&screen.z<=1&&screen.x>=-20&&screen.x<=w/dpr+20&&screen.y>=-20&&screen.y<=h/dpr+20)this.projected.push([body.id,{...screen,world:p,radius,projectedRadius:px,viewDistance,labelOpacity:planetaryLabelOpacity(viewDistance,radius)}]);
  }
  // Корабль временно исключён из сцены: активна только Солнечная система.
  const labelCandidates=this.projected.filter(([id,p])=>{
   const body=world.bodies.get(id);if(!body)return false;
   if(body.parentId===null||body.parentId===undefined)return true;
   if(body.parentId==='sun')return p.viewDistance>=0.15;
   return (this.focusId===body.parentId||this.focusId===id)&&p.viewDistance>=0.004;
  }).sort((a,b)=>Number(Boolean(world.bodies.get(b[0])?.parentId===null))-Number(Boolean(world.bodies.get(a[0])?.parentId===null))+(b[1].projectedRadius??0)-(a[1].projectedRadius??0));
  const occupied=[] as {left:number;top:number;right:number;bottom:number}[];
  const offsets=[[12,-13],[12,5],[-12,-13],[-12,5],[0,-23],[0,15]];
  const visibleLabels=new Set<string>();
  for(const [id,p] of labelCandidates){const body=world.bodies.get(id);if(!body)continue;let node=this.labelNodes.get(id);if(!node){node=document.createElement('span');node.className='body-label';this.labels.append(node);this.labelNodes.set(id,node);}node.textContent=body.name;const width=Math.max(34,body.name.length*6.4),height=14;let chosen=null;for(const [dx,dy] of offsets){const left=p.x+dx-(dx<0?width:0),top=p.y+dy,rect={left:left-4,top:top-3,right:left+width+4,bottom:top+height+3};if(rect.left<4||rect.top<4||rect.right>w/dpr-4||rect.bottom>h/dpr-4)continue;if(occupied.every(other=>rect.right<other.left||rect.left>other.right||rect.bottom<other.top||rect.top>other.bottom)){chosen=[left,top];occupied.push(rect);break;}}const labelOpacity=body.id==='sun'?1:body.parentId==='sun'?heliocentricVisibility(p.viewDistance):body.parentId?satelliteDetailVisibility(p.viewDistance):1;if(chosen&&labelOpacity>0.005){node.hidden=false;node.style.opacity=String(labelOpacity);node.style.transform='translate3d('+Math.round(chosen[0])+'px,'+Math.round(chosen[1])+'px,0)';visibleLabels.add(id);}else node.hidden=true;}
  for(const [id,node] of this.labelNodes)if(!visibleLabels.has(id))node.hidden=true;
  const sunScreen=this.project(vp,sunRenderPosition,w/dpr,h/dpr);
  let sunVisible=Boolean(sunScreen&&sunScreen.z>=0&&sunScreen.z<=1&&sunScreen.x>=0&&sunScreen.x<=w/dpr&&sunScreen.y>=0&&sunScreen.y<=h/dpr);
  if(sunVisible){
   const observerSI={x:renderOrigin.x+eye[0]*AU,y:renderOrigin.y+eye[2]*AU,z:renderOrigin.z+eye[1]*AU};
   const observer=[observerSI.x,observerSI.y,observerSI.z] as [number,number,number];
   const source=[sun.x,sun.y,sun.z] as [number,number,number];
   let visibility=1;
   for(const body of bodies){
    if(body.id==='sun')continue;
    const state=states.get(body.id);if(!state)continue;
    const blocker=[state.position.x,state.position.y,state.position.z] as [number,number,number];
    visibility*=calculateEclipse(source,696340000,blocker,body.meanRadiusM,observer).visibility;
    if(visibility<.001)break;
   }
   sunVisible=visibility>.02;
  }
  if(this.webgpuBackend?.state==='ready'){
    const volumeAtmosphere = new Map<string, VolumeAtmosphereGpuBindings>();
    const solidVolumes = new Map<string, SolidVolumeGpuLease>();
    const volumeProvider = this.atmosphereVolumeProvider;
    if(this.webgpuBackend.activeMsaaSamples === this.graphics.msaaSamples){
     for(const body of bodies){
      const draw=webgpuBodies.find(item=>item.id===body.id);
      if(draw?.surfaceProfile){
       const worldDirection=[eye[0]-draw.position[0],eye[1]-draw.position[1],eye[2]-draw.position[2]];
       const model=draw.model;
       const axis0=norm([Number(model[0]),Number(model[1]),Number(model[2])]);
       const axis1=norm([Number(model[4]),Number(model[5]),Number(model[6])]);
       const axis2=norm([Number(model[8]),Number(model[9]),Number(model[10])]);
       const localDirection=[dot(worldDirection,axis0),dot(worldDirection,axis1),dot(worldDirection,axis2)];
       try{const patch=this.createRuntimeSolidVolumePatch(draw.surfaceProfile,body.id,localDirection);if(patch){const lease=this.webgpuBackend.prepareSolidVolumePatch(patch);if(lease)solidVolumes.set(body.id,lease);}}
       catch(error){this.atmosphereVolumeProviderError=error instanceof Error?error.message:String(error);}
      }
      const state = states.get(body.id);
      if(!state || (!this.atmosphereSystem.getProfile(body.id) && this.cloudSystem.getLayers(body.id).length === 0)) continue;
      let source: Solar3DAtmosphereVolumeSource | null = null;
      try{
       if(volumeProvider){
        source=volumeProvider(body,state,{cameraPosition:eye,timeSeconds});
       }else{
        const draw=webgpuBodies.find(item=>item.id===body.id);
        if(!draw)continue;
        const worldDirection=[eye[0]-draw.position[0],eye[1]-draw.position[1],eye[2]-draw.position[2]];
        const model=draw.model;
        const axis0=norm([Number(model[0]),Number(model[1]),Number(model[2])]);
        const axis1=norm([Number(model[4]),Number(model[5]),Number(model[6])]);
        const axis2=norm([Number(model[8]),Number(model[9]),Number(model[10])]);
        const localDirection=[dot(worldDirection,axis0),dot(worldDirection,axis1),dot(worldDirection,axis2)];
        source=this.createRuntimeAtmosphereVolumeSource(body,localDirection,Math.hypot(...worldDirection)*AU,h/dpr);
       }
       if(!source) continue;
       volumeAtmosphere.set(body.id, this.webgpuBackend.createVolumeAtmosphereBindings(source.lease, source.catalog, source.channels));
      }catch(error){
       source?.lease.release();
       this.atmosphereVolumeProviderError = error instanceof Error ? error.message : String(error);
      }
     }
    }
    try {
    this.webgpuBackend.render({viewProjection:vp,bodies:webgpuBodies,solidVolumes:solidVolumes.size?solidVolumes:undefined,volumeAtmosphere:volumeAtmosphere.size?volumeAtmosphere:undefined,focusedBodyId:this.focusId,orbits:this.webgpuOrbits,rings:this.webgpuRings,sunPosition:sunRenderPosition,sunRadius:696340000/AU,cameraPosition:eye,timeSeconds,atmosphereSamples:this.graphics.atmosphereSamples,cloudDetail:this.graphics.cloudDetail,sunUv:sunScreen?[sunScreen.x/(w/dpr),sunScreen.y/(h/dpr)]:[0.5,0.5],sunVisible,cameraForward:norm(sub(this.target,eye)),verticalFovRadians:Math.PI/3,viewportWidthPx:w,viewportHeightPx:h,renderScale:this.graphics.renderScale,msaaSamples:this.graphics.msaaSamples,geodesicSettings:this.graphics.geodesic,geodesicTargetErrorPx:({low:3,medium:2.5,high:1.8,ultra:1.5} as const)[this.adaptiveQualityLevel],postProcessing:{bloom:this.graphics.bloom,bloomThreshold:this.graphics.bloomThreshold,bloomStrength:this.graphics.bloomStrength,bloomIterations:this.graphics.bloomIterations,exposure:this.graphics.exposure,hdr:this.graphics.hdr,toneMapping:this.graphics.hdr?'aces':'reinhard',glare:this.graphics.glare,glareStrength:this.graphics.glareStrength,lensFlare:this.graphics.lensFlare,lensFlareStrength:this.graphics.lensFlareStrength}});
    } finally {
     // The backend normally releases these after queue.submit; this also covers early returns and encoding errors.
     for(const bindings of volumeAtmosphere.values())bindings.dispose();
     for(const lease of solidVolumes.values())lease.release();
    }
    this.canvas.style.visibility='visible';this.activeBackend='WebGPU';
   }else{this.canvas.style.visibility='hidden';this.activeBackend='WebGPU unavailable';}
  this.lastRenderTime=timeSeconds;
  this.lastFrameDurationMs=performance.now()-frameStarted;
  if(this.requestedGraphics.adaptiveQuality){
   const gpuFrameMs=this.webgpuBackend?.performanceDiagnostics?.gpuFrameMs;
   const workloadMs=Math.max(this.lastFrameDurationMs,typeof gpuFrameMs==='number'?gpuFrameMs:0);
   const nextLevel=this.adaptiveQuality.addFrameTime(workloadMs);
   const qualityRank:Record<GraphicsSettings['preset'],number>={low:0,medium:1,high:2,ultra:3};
   const boundedLevel=qualityRank[nextLevel]>qualityRank[this.requestedGraphics.preset]?this.requestedGraphics.preset:nextLevel;
   if(boundedLevel!==nextLevel)this.adaptiveQuality.setLevel(boundedLevel);
   if(boundedLevel!==this.adaptiveQualityLevel){
    this.adaptiveQualityLevel=boundedLevel;
    this.graphics=this.applyAdaptiveGraphics(this.requestedGraphics);
   }
  }else this.adaptiveQualityLevel=this.requestedGraphics.preset;
  this.averageFrameDurationMs=this.averageFrameDurationMs?this.averageFrameDurationMs*.9+this.lastFrameDurationMs*.1:this.lastFrameDurationMs;
  if(frameStarted-(this.lastDiagnosticsPublish??0)>=500){this.lastDiagnosticsPublish=frameStarted;window.dispatchEvent(new CustomEvent('graphics-diagnostics',{detail:this.getGraphicsDiagnostics()}));}
 }
 dispose(){
  if(this.disposed)return;
  this.disposed=true;this.surfaceProfileCache.clear();this.atmosphereVolumePatchCache.clear();this.solidVolumePatchCache.clear();this.longTaskObserver?.disconnect();
  window.removeEventListener('graphics-settings-change',this.graphicsChangeHandler);
  if(this.webgpuLossHandler)window.removeEventListener('graphics-backend-lost',this.webgpuLossHandler);
  this.orbitSegmentCounts?.clear();this.orbitVisibilityStates?.clear();this.orbitSourceRefs?.clear();
  this.webgpuBackend?.dispose();this.webgpuBackend=null;this.webgpuCanvas=null;
  this.labels?.remove();this.labelNodes?.clear();this.orbitCache?.clear();this.stellarSourceDefinitions?.clear();
 }
}