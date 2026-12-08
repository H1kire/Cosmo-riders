import { PhysicsWorldClient } from '../src/wasm/physics/physics-world-client.ts';
import { createSolarSystemBodyCatalog } from '../src/physics/solar-system.ts';
import { Solar3DView } from '../src/presentation/solar-3d.ts';

const canvas = document.getElementById('planet-preview-canvas') as HTMLCanvasElement | null;
const status = document.getElementById('preview-status');
const resetButton = document.getElementById('preview-reset');
const backLink = document.getElementById('preview-back');
const presetPicker = document.getElementById('preset-picker') as HTMLDetailsElement | null;
const presetCurrent = document.getElementById('preset-current');
const objectName = document.getElementById('object-name');
const objectKind = document.getElementById('object-kind');
const presetButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-preset]')];
const PRESETS: Record<string, {name:string;kind:string}> = {
 mercury:{name:'Меркурий',kind:'Планета · каменистый мир'},
 venus:{name:'Венера',kind:'Планета · плотная атмосфера'},
 earth:{name:'Земля',kind:'Планета · землеподобный мир'},
 mars:{name:'Марс',kind:'Планета · холодный каменистый мир'},
 moon:{name:'Луна',kind:'Спутник · без атмосферы'},
 europa:{name:'Европа',kind:'Спутник · ледяной океанический мир'},
 io:{name:'Ио',kind:'Спутник · вулканический мир'},
 titan:{name:'Титан',kind:'Спутник · плотная азотная атмосфера'},
 triton:{name:'Тритон',kind:'Спутник · ледяной мир'},
 jupiter:{name:'Юпитер',kind:'Планета · газовый гигант'},
 saturn:{name:'Сатурн',kind:'Планета · газовый гигант с кольцами'},
 uranus:{name:'Уран',kind:'Планета · ледяной гигант'},
 neptune:{name:'Нептун',kind:'Планета · ледяной гигант'}
};
let world: PhysicsWorldClient | null = null;
let view: Solar3DView | null = null;
let animationFrame = 0;
let activePreset = 'earth';
let renderWorld: any = null;
let renderStates = new Map<string, any>();
let disposed = false;

function setStatus(message:string,state:'loading'|'ready'|'error'='loading'):void {
 if(!status)return;status.textContent=message;status.dataset.state=state;
}
function selectPlanet(id:string):void {
 if(!world||!view||!world.bodies.has(id))return;
 const selected=world.bodies.get(id)!;
 const sun=world.bodies.get('sun');
 if(!sun){setStatus('В физическом каталоге отсутствует Солнце.','error');return;}
 if(!world.bodyStates.has(id)||!world.bodyStates.has('sun')){setStatus('Физический мир не предоставил координаты выбранного объекта или Солнца.','error');return;}
 activePreset=id;
 const isolatedBody={...selected,orbitalElements:null};
 renderWorld={
  bodies:new Map([['sun',sun],[id,isolatedBody]]),
  renderRotationAngles:new Map([...world.renderRotationAngles].filter(([bodyId])=>bodyId==='sun'||bodyId===id)),
  rotationAngles:new Map([...world.rotationAngles].filter(([bodyId])=>bodyId==='sun'||bodyId===id)),
  ensureOrbitPath:world.ensureOrbitPath.bind(world),
  orbitPaths:world.orbitPaths
 };
 renderStates=new Map([...world.bodyStates].filter(([bodyId])=>bodyId==='sun'||bodyId===id));
 if(!view.focusOn(id,renderWorld,{immediate:true})){setStatus('Не удалось сфокусировать камеру на выбранном объекте.','error');return;}
 const preset=PRESETS[id];
 if(presetCurrent)presetCurrent.innerHTML=preset.name+' <span aria-hidden="true">⌄</span>';
 if(objectName)objectName.textContent=preset.name;
 if(objectKind)objectKind.textContent=preset.kind;
 for(const button of presetButtons){
  const active=button.dataset.preset===id;
  button.classList.toggle('is-active',active);
  if(active)button.setAttribute('aria-current','true');else button.removeAttribute('aria-current');
 }
 if(presetPicker)presetPicker.open=false;
 setStatus(preset.name+' · процедурная поверхность и атмосферные эффекты','ready');
}
async function startPreview():Promise<void>{
 if(!canvas){setStatus('На странице отсутствует холст 3D-сцены.','error');return;}
 try{
  setStatus('Инициализация физического каталога планет…');
  world=new PhysicsWorldClient(createSolarSystemBodyCatalog());
  await world.initialize({fixedStepSeconds:60,maxSubSteps:2000});
  if(disposed)return;
  setStatus('Запуск WebGPU и процедурного генератора…');
  view=new Solar3DView(canvas);
  await view.ready;
  if(disposed)return;
  window.dispatchEvent(new CustomEvent('graphics-settings-change',{detail:{preset:'high',adaptiveQuality:false}}));
  selectPlanet('earth');
  const draw=():void=>{
   if(disposed||!world||!view||!renderWorld)return;
   try{view.render(renderWorld,renderStates,world.simulationTimeSeconds,null);}
   catch(error){setStatus('Ошибка рендеринга: '+(error instanceof Error?error.message:String(error)),'error');return;}
   animationFrame=requestAnimationFrame(draw);
  };
  draw();
 }catch(error){setStatus('Не удалось запустить лабораторию планет: '+(error instanceof Error?error.message:String(error)),'error');}
}
for(const button of presetButtons)button.addEventListener('click',()=>{const id=button.dataset.preset;if(id)selectPlanet(id);});
resetButton?.addEventListener('click',()=>{if(!view||!world)return;view.home();selectPlanet(activePreset);});
backLink?.addEventListener('click',()=>{disposed=true;cancelAnimationFrame(animationFrame);});
window.addEventListener('keydown',event=>{if(event.key==='Escape'&&presetPicker)presetPicker.open=false;});
window.addEventListener('pagehide',()=>{disposed=true;cancelAnimationFrame(animationFrame);view?.dispose();if(world)void world.dispose();},{once:true});
void startPreview();
