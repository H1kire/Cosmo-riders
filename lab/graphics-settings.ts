import { createGraphicsSettings, type GraphicsSettings } from '../src/rendering/quality/quality-settings.ts';
import type { QualityLevel } from '../src/rendering/core/render-types.ts';
const $=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T|null;
const preset=$<HTMLSelectElement>('graphics-preset');
const backend=$<HTMLSelectElement>('graphics-backend');
const status=$<HTMLElement>('graphics-status');
const diagnostics=$<HTMLElement>('graphics-diagnostics');
const copyDiagnostics=[$<HTMLButtonElement>('graphics-copy-diagnostics'),$<HTMLButtonElement>('graphics-copy-diagnostics-top')].filter((button):button is HTMLButtonElement=>button!==null);
const copyStatus=$<HTMLElement>('graphics-copy-status');
const controls:Record<string,HTMLInputElement|null>={adaptiveQuality:$<HTMLInputElement>('gfx-adaptive-quality'),shadows:$<HTMLInputElement>('gfx-shadows'),atmosphere:$<HTMLInputElement>('gfx-atmosphere'),clouds:$<HTMLInputElement>('gfx-clouds'),bloom:$<HTMLInputElement>('gfx-bloom'),glare:$<HTMLInputElement>('gfx-glare'),lensFlare:$<HTMLInputElement>('gfx-lens-flare'),hdr:$<HTMLInputElement>('gfx-hdr')};
const renderScale=$<HTMLSelectElement>('gfx-render-scale');
const msaaSamples=$<HTMLSelectElement>('gfx-msaa-samples');
const atmosphereSamples=$<HTMLSelectElement>('gfx-atmosphere-samples');
const cloudDetail=$<HTMLSelectElement>('gfx-cloud-detail');
const STORAGE_KEY='cosmo-riders.graphics.v2';
const LEGACY_STORAGE_KEY='cosmo-riders.graphics.v1';
function load():GraphicsSettings{try{const current=localStorage.getItem(STORAGE_KEY),legacy=current?null:localStorage.getItem(LEGACY_STORAGE_KEY),raw=current??legacy;if(raw){const saved=JSON.parse(raw) as Partial<GraphicsSettings>;const preset=saved.preset??'high';const base=createGraphicsSettings(preset);return{...base,...saved,adaptiveQuality:current?Boolean(saved.adaptiveQuality):false,preset,geodesic:{...base.geodesic,...(saved.geodesic??{}),cpuBudgetBytes:base.geodesic.cpuBudgetBytes}};}}catch{}return createGraphicsSettings('high');}
let settings=load();
function sync(){if(preset)preset.value=settings.preset;if(backend){backend.value='webgpu';backend.disabled=true;}for(const [key,input]of Object.entries(controls))if(input)input.checked=Boolean(settings[key as keyof GraphicsSettings]);if(renderScale)renderScale.value=String(settings.renderScale);if(msaaSamples)msaaSamples.value=String(settings.msaaSamples>=4?4:1);if(atmosphereSamples)atmosphereSamples.value=String(settings.atmosphereSamples);if(cloudDetail)cloudDetail.value=String(settings.cloudDetail);}
async function copyGraphicsDiagnostics(){
 const value=diagnostics?.textContent?.trim();
 if(!value){if(copyStatus)copyStatus.textContent='Диагностика пока не готова';return;}
 let copied=false;
 try{if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(value);copied=true;}}catch{}
 if(!copied){
  const temporary=document.createElement('textarea');temporary.value=value;temporary.setAttribute('readonly','');
  temporary.style.position='fixed';temporary.style.opacity='0';temporary.style.pointerEvents='none';document.body.append(temporary);
  temporary.focus();temporary.select();
  try{copied=document.execCommand('copy');}finally{temporary.remove();}
 }
 const topButton=copyDiagnostics.find(button=>button.id==='graphics-copy-diagnostics-top');
 if(copied){
  if(copyStatus)copyStatus.textContent='Графический лог скопирован';
  if(topButton)topButton.textContent='✓ Лог скопирован';
 }else{
  if(copyStatus)copyStatus.textContent='Не удалось скопировать: браузер заблокировал доступ к буферу обмена';
  if(topButton)topButton.textContent='! Ошибка копирования';
 }
}
for(const button of copyDiagnostics)button.addEventListener('click',()=>{void copyGraphicsDiagnostics();});
function publish(){localStorage.setItem(STORAGE_KEY,JSON.stringify(settings));window.dispatchEvent(new CustomEvent<GraphicsSettings>('graphics-settings-change',{detail:{...settings}}));if(status)status.textContent='Профиль применён: масштаб сцены, качество атмосферы и облаков, постобработка переданы активному WebGPU renderer.';}
preset?.addEventListener('change',()=>{settings=createGraphicsSettings(preset.value as QualityLevel);sync();publish();});
for(const [key,input]of Object.entries(controls))input?.addEventListener('change',()=>{(settings as unknown as Record<string,unknown>)[key]=input.checked;publish();});
renderScale?.addEventListener('change',()=>{settings.renderScale=Number(renderScale.value);publish();});
msaaSamples?.addEventListener('change',()=>{settings.msaaSamples=Number(msaaSamples.value);publish();});
atmosphereSamples?.addEventListener('change',()=>{settings.atmosphereSamples=Number(atmosphereSamples.value);publish();});
cloudDetail?.addEventListener('change',()=>{settings.cloudDetail=Number(cloudDetail.value);publish();});
sync();publish();

window.addEventListener('graphics-diagnostics',(event:Event)=>{
 const value=(event as CustomEvent<Record<string,unknown>>).detail;
 if(!diagnostics||!value)return;
 const perf=(value.performance??{}) as Record<string,any>;
 const lines=[
  'ПРОИЗВОДИТЕЛЬНОСТЬ — окно '+(perf.sampleCount??0)+' кадров',
  'FPS: '+(perf.fps??0).toFixed(1)+' · CPU frame: '+(perf.cpuFrameMs??0).toFixed(2)+' ms',
  'Качество: '+(value.requestedQuality??settings.preset)+' → '+(value.adaptiveQualityLevel??settings.preset)+' · адаптация '+(value.adaptiveQualityEnabled?'включена':'выключена'),
  'Frame interval: avg '+(perf.averageMs??0).toFixed(2)+' · p50 '+(perf.medianMs??0).toFixed(2)+' · p95 '+(perf.p95Ms??0).toFixed(2)+' · peak '+(perf.peakMs??0).toFixed(2)+' ms',
  'GPU frame: '+(perf.gpuTimingSupported?(typeof perf.gpuFrameMs==='number'?perf.gpuFrameMs.toFixed(2)+' ms':'ожидание измерения'):'timestamp-query не поддерживается')+' · GPU utilization: API не предоставляет',
  'Draw calls: '+(perf.drawCalls??0)+' · render passes: '+(perf.renderPasses??0)+' · post FX: '+(perf.postProcessingPasses??0),
  'Bodies: '+(perf.bodyCount??0)+' · base spheres: '+(perf.proceduralSurfaceBodies??0)+' · textured tiles: '+(perf.visibleGeodesicTiles??0)+' · atmosphere: '+(perf.atmosphereBodyCount??0)+' · clouds: '+(perf.cloudBodyCount??0)+' ('+(perf.cloudLayerCount??0)+' layers)',
  'Geometry: '+(perf.submittedVertices??0)+' indices/vertices · '+(perf.triangles??0)+' triangles · orbits '+(perf.orbitCount??0)+' · rings '+(perf.ringCount??0),
  'Backend encode: '+(perf.backendEncodeMs??0).toFixed(2)+' ms',
  'Рендерер: '+value.activeBackend,
  'Поверхности: геодезические albedo/normal/roughness-текстуры с полно-сферным fallback; LOD включён',
  'Архитектура: один canvas, нативный WebGPU',
  'WebGPU API: '+(value.webgpuAvailable?'доступен':'недоступен'),
  'WebGPU device: '+(value.webgpuState??'—'),
  'WebGPU format: '+(value.webgpuFormat??'—'),
  'WebGPU adapter: '+(value.webgpuAdapterInfo??'не предоставлен'),
  'WebGPU init: '+(typeof value.webgpuInitializationMs==='number'?value.webgpuInitializationMs.toFixed(1)+' ms':'—'),
  'GPU timing: '+(perf.gpuTimingSupported?'timestamp-query активен':'недоступен')+(perf.gpuTimingError?' · '+perf.gpuTimingError:''),
  'WebGPU error: '+(value.webgpuError??'нет'),
  'Render scale: '+(typeof value.activeRenderScale==='number'?Math.round(value.activeRenderScale*100)+'%':'—')+' · target '+(Array.isArray(value.activeSceneSize)?value.activeSceneSize.join('×'):'—'),
  'MSAA: '+(value.activeMsaaSamples===4?'4x':'1x')
 ];
 diagnostics.textContent=lines.join('\\n');
});
