import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Planet laboratory is full-screen and selects Earth on first launch', async () => {
 const [page,css,script]=await Promise.all([
  readFile(new URL('../planet-preview.html',import.meta.url),'utf8'),
  readFile(new URL('../lab/planet-preview.css',import.meta.url),'utf8'),
  readFile(new URL('../lab/planet-preview.ts',import.meta.url),'utf8')
 ]);
 assert.match(page,/id="planet-preview-canvas"/);
 assert.match(page,/data-preset="earth" class="is-active"/);
 assert.match(script,/selectPlanet\('earth'\)/);
 assert.match(css,/#planet-preview-canvas\{position:fixed;inset:0;width:100vw;height:100vh/);
 assert.match(css,/overflow:hidden/);
 assert.match(page,/class="lab-panel lab-panel-left"/);
 assert.match(page,/class="lab-panel lab-panel-right"/);
});
test('Planet laboratory presets cover rocky planets, representative moons and giants',async()=>{
 const [page,script]=await Promise.all([
  readFile(new URL('../planet-preview.html',import.meta.url),'utf8'),
  readFile(new URL('../lab/planet-preview.ts',import.meta.url),'utf8')
 ]);
 for(const id of ['mercury','venus','earth','mars','moon','europa','io','titan','triton','jupiter','saturn','uranus','neptune']){
  assert.match(page,new RegExp('data-preset="'+id+'"'));
  assert.match(script,new RegExp('^ '+id+':','m'));
 }
});
test('Planet laboratory passes only the selected body and the Sun to the renderer',async()=>{
 const script=await readFile(new URL('../lab/planet-preview.ts',import.meta.url),'utf8');
 assert.match(script,/bodies:new Map\(\[\['sun',sun\],\[id,isolatedBody\]\]\)/);
 assert.match(script,/renderStates=new Map\(\[\.\.\.world\.bodyStates\]\.filter\(\(\[bodyId\]\)=>bodyId==='sun'\|\|bodyId===id\)\)/);
 assert.match(script,/view\.focusOn\(id,renderWorld,\{immediate:true\}\)/);
 assert.match(script,/adaptiveQuality:false/);
 assert.match(script,/view\?\.dispose\(\)/);
 assert.match(script,/world\.dispose\(\)/);
});
test('Planet laboratory preset picker and camera reset are connected',async()=>{
 const [page,script]=await Promise.all([
  readFile(new URL('../planet-preview.html',import.meta.url),'utf8'),
  readFile(new URL('../lab/planet-preview.ts',import.meta.url),'utf8')
 ]);
 assert.match(page,/id="preset-picker"/);
 assert.match(page,/id="preview-reset"/);
 assert.match(script,/button\.addEventListener\('click'/);
 assert.match(script,/view\.home\(\)/);
 const renderer=await readFile(new URL('../src/presentation/solar-3d.ts',import.meta.url),'utf8');
 assert.match(renderer,/this\.drag\.button===0\|\|this\.drag\.button===2/);
 assert.match(renderer,/focusOn\(id,world,options:\{immediate\?:boolean\}=\{\}\)/);
 assert.match(renderer,/if\(options\.immediate\)\{this\.distance=nextDistance;this\.focusTransition=null;\}/);
 assert.match(script,/event\.key==='Escape'/);
});
