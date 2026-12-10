import test from 'node:test';
import assert from 'node:assert/strict';
import { ICOSAHEDRON_FACES,ICOSAHEDRON_ADJACENCY,barycentricDirection,baseGeoTiles,childrenOf,resolveGeoTile,tileId } from '../src/rendering/geodesic/icosphere.ts';
import { generateSurfaceTile,sampleGlobalSurfaceDirection,surfacePageSampleDirection,surfaceTileKey,squareToTriangleBarycentric,triangleToSquareUv } from '../src/rendering/geodesic/surface-tile.ts';
import { createGeologicalProfile } from '../src/rendering/geodesic/surface-profile.ts';
import { createSolarSystemWorld } from '../src/physics/solar-system.ts';
import { SOLAR_SYSTEM_DATA } from '../src/physics/solar-system.ts';
import { isSpherePotentiallyVisibleInFrustum } from '../src/rendering/geodesic/quadtree-selector.ts';
import { GeodesicSurfaceRuntime } from '../src/rendering/geodesic/geodesic-surface-runtime.ts';
import { buildGeodesicTileMesh } from '../src/rendering/geodesic/tile-mesh.ts';
import { triangleGridVertexIndex } from '../src/rendering/geodesic/tile-stitching.ts';

const earth={id:'earth',massKg:5.9722e24,meanRadiusM:6371008.4,surfaceSeed:101,surface:{temperatureK:288,pressurePa:101325,waterFraction:.71,iceFraction:.025,ironFraction:.32,tectonicActivity:.8,volcanicActivity:.32,erosion:.78,impactAge:.18},rotationPeriodSeconds:86164};
const profile=createGeologicalProfile(earth as never);

test('icosphere starts from exactly twenty normalized triangular faces',()=>{
 assert.equal(ICOSAHEDRON_FACES.length,20);
 for(const face of ICOSAHEDRON_FACES)for(const vertex of [face.a,face.b,face.c])assert.ok(Math.abs(Math.hypot(...vertex)-1)<1e-12);
});
test('geodesic subdivision creates four children and stable hierarchical identifiers',()=>{
 const root=baseGeoTiles()[0],children=childrenOf(root);
 assert.equal(children.length,4);
 assert.deepEqual(children.map(child=>child.id.key),['0:0','0:1','0:2','0:3']);
 assert.equal(resolveGeoTile(tileId(0,'231')).id.level,3);
 assert.throws(()=>tileId(20),/face/);assert.throws(()=>tileId(0,'4'),/path/);
});
test('adjacent icosahedron faces agree exactly along their shared edge',()=>{
 const a=ICOSAHEDRON_FACES[0],b=ICOSAHEDRON_FACES[1];
 for(let i=0;i<=32;i++){
  const t=i/32,da=barycentricDirection(a,0,t),db=barycentricDirection(b,t,0);
  assert.ok(Math.hypot(da[0]-db[0],da[1]-db[1],da[2]-db[2])<1e-12);
 }
});
test('geological profile is stable and uses measured body properties',()=>{
 const a=createGeologicalProfile(earth as never),b=createGeologicalProfile(earth as never);
 assert.deepEqual(a,b);assert.equal(a.kind,'oceanic');assert.equal(a.seed,101);
 assert.ok(Math.abs(a.gravityMS2-9.81)<.1);assert.equal(a.waterFraction,.71);
 const jupiter=createGeologicalProfile({id:'jupiter',massKg:1.8982e27,meanRadiusM:69911000,surfaceSeed:42,surface:{temperatureK:165,pressurePa:1e5},rotationPeriodSeconds:35730} as never);
 assert.equal(jupiter.kind,'gas-giant');
});
test('icy moons use frozen water as ice, never as an Earth-like liquid-ocean biome',()=>{
 const world=createSolarSystemWorld(),pan=createGeologicalProfile(world.bodies.get('pan')!),enceladus=createGeologicalProfile(world.bodies.get('enceladus')!);
 assert.equal(pan.kind,'icy');
 assert.equal(pan.waterFraction,0);
 assert.ok(pan.iceFraction>0.9);
 assert.equal(enceladus.kind,'icy');
 assert.ok(enceladus.waterFraction>0.45,'Enceladus bulk water inventory is mostly ice');
 for(const [id,profile] of [['pan',pan],['enceladus',enceladus]] as const){
  const page=generateSurfaceTile({planetId:id,seed:profile.seed,tile:tileId(0),resolution:32,gutter:1,profile});
  assert.ok([...page.materialId].every(material=>material!==2&&material!==3),id+' must not contain ocean/continental material IDs');
 }
});
test('all 50 catalogued bodies resolve to explicit geological or atmospheric profiles',()=>{
 const world=createSolarSystemWorld();
 assert.equal(world.bodies.size,50);
 const icy=['amalthea','mimas','enceladus','tethys','dione','rhea','hyperion','iapetus','phoebe','janus','epimetheus','helene','atlas','prometheus','pandora','pan','miranda','ariel','umbriel','titania','oberon','naiad','thalassa','despina','galatea','larissa','proteus','nereid'];
 for(const body of world.bodies.values()){
  const profile=createGeologicalProfile(body);
  assert.notEqual(profile.kind,'unknown',body.id+' has no resolved surface class');
  for(const value of [profile.temperatureK,profile.pressurePa,profile.gravityMS2,profile.waterFraction,profile.iceFraction,profile.ironFraction,profile.silicateFraction,profile.volatileFraction,profile.sulfurFraction,profile.tectonicActivity,profile.volcanicActivity,profile.erosion,profile.age]){
   assert.ok(Number.isFinite(value),body.id+' has a non-finite profile parameter');
  }
 }
 for(const id of icy)assert.equal(createGeologicalProfile(world.bodies.get(id)!).kind,'icy',id+' must use an icy geology profile');
 for(const id of ['jupiter','saturn'])assert.equal(createGeologicalProfile(world.bodies.get(id)!).kind,'gas-giant');
 for(const id of ['uranus','neptune'])assert.equal(createGeologicalProfile(world.bodies.get(id)!).kind,'ice-giant');
});

test('geodesic surface tiles are deterministic square virtual-texture pages',()=>{
 const request={planetId:'earth',seed:profile.seed,tile:tileId(0,'2'),resolution:16,gutter:2,profile};
 const a=generateSurfaceTile(request),b=generateSurfaceTile(request),size=20*20;
 assert.equal(a.key,surfaceTileKey(request));assert.deepEqual(a.albedo,b.albedo);assert.deepEqual(a.height,b.height);
 assert.equal(a.albedo.length,size*4);assert.equal(a.normal.length,size*3);assert.equal(a.height.length,size);
 assert.equal(a.roughness.length,size);assert.equal(a.materialId.length,size);
 assert.ok(a.generationMs>=0);assert.ok(a.height.some(value=>value!==0));
});

test('global surface height sampling and generated tile pages share one physical height field',()=>{
 const tile=tileId(0,'2'),request={planetId:'earth',seed:profile.seed,tile,resolution:16,gutter:2,profile};
 const page=generateSurfaceTile(request),direction=surfacePageSampleDirection(resolveGeoTile(tile),8,8,16);
 const global=sampleGlobalSurfaceDirection(direction,profile),pageSize=20,index=(8+2)*pageSize+(8+2);
 assert.ok(Math.abs(page.height[index]-global.heightM)<1e-5);
 assert.deepEqual([...page.albedo.slice(index*4,index*4+3)],global.albedo.map(value=>Math.round(Math.max(0,Math.min(1,value))*255)));
 assert.equal(page.materialId[index],global.materialId);
});

test('major geomorphology families all feed the shared physical height field in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [typescript,rust]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8')
 ]);
 const contributions=[
  ['large-scale tectonic relief','height=(macro-.5)*.18','height=(macro_n-0.5)*0.18'],
  ['impact basins and ejecta','height+=impactActivity*','height+=impact_activity*'],
  ['sedimentary strata','height+=(strataStep-.5)*.0018','height+=(strata_step-0.5)*0.0018'],
  ['river incision','height-=incision;','height-=incision;'],
  ['river deltas','height+=deltaFan*.0015;','height+=delta_fan*0.0015;'],
  ['alluvial fans','height+=alluvialFan*','height+=alluvial_fan*'],
  ['coastal abrasion','height-=coastalAbrasion*','height-=coastal_abrasion*'],
  ['karst dissolution','height-=karstCollapse*','height-=karst_collapse*'],
  ['rift grabens and horsts','height-=graben*.0042;','height-=graben*0.0042;'],
  ['glacial scour and moraines','height-=glacialScour*','height-=glacial_scour*'],
  ['periglacial frost and talus','height-=frostShatter*','height-=frost_shatter*'],
  ['aeolian dunes','height+=duneDeposit*','height+=dune_deposit*'],
  ['yardangs and deflation swales','height+=yardangActivity*','height+=yardang_activity*'],
  ['landslides and rockfalls','height-=scarpCut*','height-=scarp_cut*'],
  ['volcanic edifices and lava flows','height+=lavaFlow*.006','height+=lava_flow*0.006'],
  ['cryovolcanic structures','height+=tiger*.032','height+=tiger*0.032']
 ];
 for(const [name,tsMarker,rustMarker] of contributions){
  assert.ok(typescript.includes(tsMarker),name+' must contribute to TypeScript height');
  assert.ok(rust.includes(rustMarker),name+' must contribute to Rust height');
 }
 assert.ok(typescript.includes('height[index]=physicalHeight'),'TypeScript must store the unified physical height');
 assert.ok(rust.includes('out.height.push(height_m as f32)'),'Rust must store the unified physical height');
 assert.ok(typescript.includes('surfaceHeightToMeters(sample.height,geometry)'),'TypeScript must use the common physical envelope');
 assert.ok(rust.includes('height_fraction(s.height)*p.mean_radius_m'),'Rust must use the same physical height envelope');
});
test('seeded volcanic edifices, summit calderas and collapse rims are mirrored without extra noise sampling',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript,profile]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['fn volcanic_edifice_relief(','let (edifice_relief,caldera,rim,flank)=volcanic_edifice_relief(d,seed)','height+=lava_flow*0.006-lava_flow_edge*0.0015+edifice_relief*edifice_activity','color[0]=clamp(color[0]-caldera*edifice_activity*0.075+rim*edifice_activity*0.055'])assert.ok(rust.includes(token),token);
 for(const token of ['function volcanicEdificeRelief(','const edifice=volcanicEdificeRelief(d,seed)','height+=lavaFlow*.006-lavaFlowEdge*.0015+edifice.relief*edificeActivity','color[0]=clamp(color[0]-edifice.caldera*edificeActivity*.075+edifice.rim*edificeActivity*.055'])assert.ok(typescript.includes(token),token);
 const rustHelper=rust.slice(rust.indexOf('fn volcanic_edifice_relief('),rust.indexOf('fn geology(',rust.indexOf('fn volcanic_edifice_relief(')));
 const tsHelper=typescript.slice(typescript.indexOf('function volcanicEdificeRelief('),typescript.indexOf('function geologicalSample(',typescript.indexOf('function volcanicEdificeRelief(')));
 assert.ok(!rustHelper.includes('fbm(')&&!tsHelper.includes('fbm('),'edifice geometry must not add FBM sampling');
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('cryovolcanic domes, vents and frozen flow lobes are mirrored without extra noise sampling',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript,profile]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['if p.kind=="icy" && p.ice_fraction>0.25','let cryo_activity=clamp(cryovolcanic_activity*(0.35+0.65*ice)*(0.45+0.55*p.volatile_fraction+0.35*p.tectonic_activity),0.0,1.0)','height+=dome_relief+flow_relief','cryo_vent*0.0011'])assert.ok(rust.includes(token),token);
 for(const token of ["if(p.kind==='icy'&&p.iceFraction>.25)",'const cryoActivity=clamp(generatorParams.cryovolcanicActivity*(.35+.65*ice)*(.45+.55*p.volatileFraction+.35*p.tectonicActivity))','height+=domeRelief+flowRelief','cryoVent*.0011'])assert.ok(typescript.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
 const rustStart=rust.indexOf('// Cryovolcanic domes and frozen flow lobes'),tsStart=typescript.indexOf('// Cryovolcanic domes and frozen flow lobes');
 const rustFeature=rust.slice(rustStart,rust.indexOf('material=4;',rustStart));
 const tsFeature=typescript.slice(tsStart,typescript.indexOf('material=4;',tsStart));
 assert.ok(!rustFeature.includes('fbm(')&&!tsFeature.includes('fbm('),'new cryovolcanic relief must reuse already sampled fields');
});

test('airless impact craters form mirrored terraces, central peaks and ejecta blankets without extra noise',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript,profile]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['fn impact_crater_relief(','let (basin,terrace,rim,ejecta,central_peak)=impact_crater_relief(d,seed)','height+=impact_activity*(-basin*0.010+terrace*0.0016+rim*0.0035+ejecta*0.0018+central_peak*0.0028)','impact_activity=clamp(impact_retention*(1.0-smooth(500.0,50000.0,p.pressure_pa))'])assert.ok(rust.includes(token),token);
 for(const token of ['function impactCraterRelief(','const impact=impactCraterRelief(d,seed)','height+=impactActivity*(-impact.basin*.010+impact.terrace*.0016+impact.rim*.0035+impact.ejecta*.0018+impact.centralPeak*.0028)','impactActivity=clamp(generatorParams.impactRetention*(1-smooth(500,50000,p.pressurePa))'])assert.ok(typescript.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
 const rustHelper=rust.slice(rust.indexOf('fn impact_crater_relief('),rust.indexOf('fn geology(',rust.indexOf('fn impact_crater_relief(')));
 const tsHelper=typescript.slice(typescript.indexOf('function impactCraterRelief('),typescript.indexOf('function geologicalSample(',typescript.indexOf('function impactCraterRelief(')));
 assert.ok(!rustHelper.includes('fbm(')&&!tsHelper.includes('fbm('),'impact geometry must use hash-derived centers only');
});

test('wind-aligned yardangs and deflation grooves are mirrored without extra noise sampling',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript,profile]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['let wind_angle=hash(3,1,7,seed.wrapping_add(2063))*std::f64::consts::PI*2.0','let wind_wave=(crosswind*58.0+regional*2.1+macro_n*0.8).sin().abs()','height+=yardang_activity*(yardang_ridge*0.0026-yardang_swale*0.0011)'])assert.ok(rust.includes(token),token);
 for(const token of ['const windAngle=hash(3,1,7,seed+2063)*Math.PI*2','const windWave=Math.abs(Math.sin(crosswind*58+regional*2.1+macro*.8))','height+=yardangActivity*(yardangRidge*.0026-yardangSwale*.0011)'])assert.ok(typescript.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
 const rs=rust.indexOf('// Yardangs:'),ts0=typescript.indexOf('// Yardangs:');
 const rf=rust.slice(rs,rust.indexOf('// Mass wasting:',rs)),tf=typescript.slice(ts0,typescript.indexOf('// Mass wasting:',ts0));
 assert.ok(!rf.includes('fbm(')&&!tf.includes('fbm('),'yardang geometry must reuse existing global fields');
});

test('alluvial fan aprons, distributary lobes and distal toes are mirrored without extra noise sampling',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript,profile]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['let fan_source=sediment_source*runoff*sediment_activity','let fan_lobe=smooth(0.24,0.34,fan_fraction)*(1.0-smooth(0.58,0.68,fan_fraction))','height+=alluvial_fan*(fan_apex*0.0010+fan_lobe*0.0028+fan_toe*0.0012)'])assert.ok(rust.includes(token),token);
 for(const token of ['const fanSource=sedimentSource*runoff*sedimentActivity','const fanLobe=smooth(.24,.34,fanFraction)*(1-smooth(.58,.68,fanFraction))','height+=alluvialFan*(fanApex*.0010+fanLobe*.0028+fanToe*.0012)'])assert.ok(typescript.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('volcanic lava channels use the canonical body-space field in both generators',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8')
 ]);
 assert.ok(rust.includes('let flow_noise=fbm(d.scale(lava_frequency*2.4),seed.wrapping_add(189),3)'));
 assert.ok(typescript.includes('const flowNoise=fbm([d[0]*lavaFrequency*2.4,d[1]*lavaFrequency*2.4,d[2]*lavaFrequency*2.4],seed+189,3)'));
 assert.ok(rust.includes('flow*0.012')&&typescript.includes('flow*.012'));
 assert.ok(rust.includes('rough=clamp(0.58-flow*0.22+lava_flow_edge*0.12-lava_flow*0.08+rim*0.12+flank*0.035,0.0,1.0)')&&typescript.includes('rough=clamp(.58-flow*.22+lavaFlowEdge*.12-lavaFlow*.08+edifice.rim*.12+edifice.flank*.035)'));
 assert.ok(rust.includes('lava_flow_edge=smooth(0.38,0.54,flow_signal)')&&typescript.includes('lavaFlowEdge=smooth(.38,.54,flowSignal)'));
 assert.ok(rust.includes('material=18;')&&typescript.includes('material=18;'));
 assert.ok(rust.includes('let mut cooling_flow_edge=lava_flow_edge;')&&typescript.includes('let coolingFlowEdge=lavaFlowEdge;'));
  assert.ok(rust.includes('if p.kind!="volcanic" && p.volcanic_activity>0.22')&&typescript.includes("if(p.kind!=='volcanic'&&p.volcanicActivity>.22)"));
  assert.ok(rust.includes('cooling_flow_edge=smooth(0.38,0.54,flow_signal)')&&typescript.includes('coolingFlowEdge=smooth(.38,.54,flowSignal)'));
  assert.ok(!rust.includes('seed.wrapping_add(1963)')&&!typescript.includes('seed+1963'),'cooled basalt must not be assigned by a random province threshold');
 assert.ok(rust.includes('height+=cooling_flow_edge*0.0025')&&typescript.includes('height+=coolingFlowEdge*.0025'),'cooled crust must form a raised rim along volcanic flow margins');
 assert.ok(rust.includes('19=>(volcanic-0.5)*0.004+(micro-0.5)*0.002')&&typescript.includes('case 19:return(volcanic-.5)*.004+(micro-.5)*.002'),'obsidian must retain a smooth glass-like relief');
 assert.ok(rust.includes('20=>(volcanic-0.5)*0.014+(detail-0.5)*0.008+(micro-0.5)*0.004')&&typescript.includes('case 20:return(volcanic-.5)*.014+(detail-.5)*.008+(micro-.5)*.004'),'basalt must carry matching fracture-scale relief in both generators');
 assert.ok(rust.includes('19=>(0.12,(detail-0.5)*0.025)')&&typescript.includes('case 19:target=.12;variation=(detail-.5)*.025'),'obsidian must have low roughness');
 assert.ok(rust.includes('20=>(0.80,(detail-0.5)*0.14+(volcanic-0.5)*0.04)')&&typescript.includes('case 20:target=.80;variation=(detail-.5)*.14+(volcanic-.5)*.04'),'basalt roughness must reflect fracture and volcanic variation');
 assert.ok(rust.includes('cooling_crack*0.0012')&&typescript.includes('coolingCrack*.0012'),'cooling cracks must cut shallow grooves into the crust');
 assert.ok(rust.includes('smooth(0.18,0.62,p.silicate_fraction)')&&typescript.includes('smooth(.18,.62,p.silicateFraction)'));
  assert.ok(rust.includes('material=if glass_mask>0.58{19}else{20}')&&typescript.includes('material=glassMask>.58?19:20'),'silicate-rich cooled flow margins may form obsidian; other margins remain basalt');
 assert.ok(rust.includes('height+=lava_flow*0.006-lava_flow_edge*0.0015')&&typescript.includes('height+=lavaFlow*.006-lavaFlowEdge*.0015'));
});


test('material palette separates sulfur, hydrocarbons, ice, iron, frost, vegetation, magma and obsidian',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8')
 ]);
 for(const id of [11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26]){
  assert.ok(rust.includes(`  ${id} =>`),`Rust palette is missing material ${id}`);
  assert.ok(typescript.includes(`material===${id}`),`TypeScript palette is missing material ${id}`);
 }
 assert.ok(rust.includes('c[0]+=0.075+detail*0.035')&&typescript.includes('color[0]+=.075+detail*.035'));
 assert.ok(rust.includes('c[2]+=0.075+regional*0.02')&&typescript.includes('color[2]+=.075+regional*.02'));
});

test('different physical seeds produce different geological tiles',()=>{
 const a=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:tileId(0),resolution:8,gutter:1,profile});
 const changed={...profile,seed:profile.seed+1};
 const b=generateSurfaceTile({planetId:'earth',seed:changed.seed,tile:tileId(0),resolution:8,gutter:1,profile:changed});
 assert.notDeepEqual(a.albedo,b.albedo);
});
test('gas giants generate zonal cloud-top relief and multiple atmospheric materials',()=>{
 const saturn=createGeologicalProfile({id:'saturn',massKg:5.6834e26,meanRadiusM:58232000,surfaceSeed:77,surface:{temperatureK:134,pressurePa:1e5},rotationPeriodSeconds:38362} as never);
 const tile=generateSurfaceTile({planetId:'saturn',seed:saturn.seed,tile:tileId(4),resolution:16,gutter:1,profile:saturn});
 assert.ok(tile.height.some(value=>Math.abs(value)>1e-4));
 assert.ok(new Set(tile.normal).size>2);assert.ok(new Set(tile.roughness).size>1);assert.ok(new Set(tile.materialId).size>1);
});


test('surface normals derive from the same displaced height samples without resampling geology',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8');
 assert.ok(source.includes('const sample=sampleGlobalSurfaceWithContext(direction,profile,plateSet,geometry)'));
 assert.ok(source.includes('displacedPositions'));
 assert.ok(source.includes('Нормаль отримується з похідних уже зміщеної геометрії'));
 assert.ok(!source.includes('const sampleHeight='));
 assert.ok(!source.includes('oceanicHeightSample'));
 const tile=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:tileId(0,'1'),resolution:16,gutter:2,profile});
 for(let index=0;index<tile.normal.length;index+=3){
  const nx=tile.normal[index]/127.5-1,ny=tile.normal[index+1]/127.5-1,nz=tile.normal[index+2]/127.5-1;
  assert.ok(Math.abs(Math.hypot(nx,ny,nz)-1)<.02,'surface normal must remain normalized');
 }
});

test('surface relief stays inside body-specific physical elevation limits',()=>{
 const cases=[
  {body:earth,limit:11000},
  {body:{id:'mars',massKg:6.4171e23,meanRadiusM:3389500,surfaceSeed:17},limit:22000},
  {body:{id:'europa',massKg:4.8e22,meanRadiusM:1560800,surfaceSeed:18},limit:3000}
 ];
 for(const item of cases){
  const p=createGeologicalProfile(item.body as never);
  const generated=generateSurfaceTile({planetId:p.bodyId,seed:p.seed,tile:tileId(0,'1'),resolution:24,gutter:2,profile:p});
  assert.ok(generated.height.every(value=>Number.isFinite(value)&&Math.abs(value)<=item.limit+1e-3),p.bodyId+' exceeded physical relief limits');
  assert.ok(generated.height.some(value=>Math.abs(value)<item.limit*.8),p.bodyId+' terrain appears clamped across the whole tile');
 }
});

test('all geodesic LODs sample one deterministic world-space relief field',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8');
 const rootRequest={planetId:'earth',seed:profile.seed,tile:tileId(0),resolution:64,gutter:1,profile};
 const root=generateSurfaceTile(rootRequest),repeat=generateSurfaceTile(rootRequest);
 const child=generateSurfaceTile({...rootRequest,tile:tileId(0,'0')});
 assert.deepEqual(root.height,repeat.height,'surface generation must remain deterministic');
 assert.ok(root.height.every(Number.isFinite)&&child.height.every(Number.isFinite));
 assert.notDeepEqual(root.height,child.height,'parent and child pages represent different geographic regions');
 assert.ok(source.includes('const micro=fbm([d[0]*24,d[1]*24,d[2]*24],seed+401,3)'),'micro-relief octave count must be fixed across LOD');
 assert.ok(!source.includes('lodLevel'),'surface samples must not depend on tile LOD');
 assert.ok(root.height.some(value=>Math.abs(value)<9000),'root relief must preserve natural elevation variation instead of saturating the cap');
 assert.equal(createGeologicalProfile(earth as never).algorithmVersion,59);
});



test('sedimentary beds are broad, host-gated and mirrored by the Rust generator',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [rust,typescript,profileSource]=await Promise.all([
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const source of [rust,typescript]){
  assert.ok(source.includes('silicate')&&source.includes('sedimentary'));
  assert.ok(source.includes('terrain_mask')||source.includes('varied.mask'));
  assert.ok(source.includes('strata_riser')||source.includes('strataRiser'));
  assert.ok(source.includes('strata_phase')||source.includes('strataPhase'));
  assert.ok(!source.includes('macro_n*18.0')&&!source.includes('macro*18'));
 }
 assert.ok(rust.includes('p.kind=="rocky"')&&typescript.includes("p.kind==='rocky'"));
 assert.ok(rust.includes('p.volcanic_activity<0.58')&&typescript.includes('p.volcanicActivity<.58'));
 assert.ok(rust.includes('let strata_hardness=clamp(0.28+p.silicate_fraction*0.34+p.iron_fraction*0.22'));
 assert.ok(typescript.includes('const strataHardness=clamp(.28+p.silicateFraction*.34+p.ironFraction*.22'));
 assert.ok(rust.includes('let iron_oxide=clamp(p.iron_fraction*0.85,0.0,1.0)'));
 assert.ok(typescript.includes('const ironOxide=clamp(p.ironFraction*.85)'));
 assert.ok(rust.includes('sulfur_mineral*0.045+silicate_mineral*0.012'));
 assert.ok(typescript.includes('sulfurMineral*.045+silicateMineral*.012'));
 assert.ok(rust.includes('let resistance_scale=0.55+layer_hardness*0.9'));
 assert.ok(typescript.includes('const resistanceScale=.55+layerHardness*.9'));
 assert.ok(rust.includes('(1.0-layer_hardness)*strata_band*strata_exposure*0.08'));
 assert.ok(typescript.includes('(1-layerHardness)*strataBand*strataExposure*.08'));
 assert.ok(profileSource.includes('algorithmVersion:59'));
});

test('whole-body frustum culling includes diagonal rectangle corners without admitting distant outside spheres',()=>{
 const vertical=Math.PI/3,aspect=16/9,distance=10;
 const direction=(horizontal:number,elevation:number):[number,number,number]=>{
  const x=Math.sin(horizontal)*Math.cos(elevation),y=Math.sin(elevation),z=-Math.cos(horizontal)*Math.cos(elevation);
  return[-x*distance,-y*distance,-z*distance];
 };
 const insideCorner=direction(40*Math.PI/180,25*Math.PI/180);
 const outsideCorner=direction(52*Math.PI/180,36*Math.PI/180);
 assert.equal(isSpherePotentiallyVisibleInFrustum(insideCorner,[0,0,-1],.01,vertical,1600,900),true);
 assert.equal(isSpherePotentiallyVisibleInFrustum(outsideCorner,[0,0,-1],.01,vertical,1600,900),false);
});


test('every satellite in the Solar System catalogue receives an explicit geological class',()=>{
 const expected=[
  ['moon','rocky'],['phobos','rocky'],['deimos','rocky'],['io','volcanic'],['europa','icy'],
  ['ganymede','icy'],['callisto','icy'],['amalthea','icy'],['thebe','rocky'],['adrastea','rocky'],
  ['metis','rocky'],['himalia','rocky'],['mimas','icy'],['enceladus','icy'],['tethys','icy'],
  ['dione','icy'],['rhea','icy'],['titan','desert'],['hyperion','icy'],['iapetus','icy'],
  ['phoebe','icy'],['janus','icy'],['epimetheus','icy'],['helene','icy'],['atlas','icy'],
  ['prometheus','icy'],['pandora','icy'],['pan','icy'],['miranda','icy'],['ariel','icy'],
  ['umbriel','icy'],['titania','icy'],['oberon','icy'],['naiad','icy'],['thalassa','icy'],
  ['despina','icy'],['galatea','icy'],['larissa','icy'],['proteus','icy'],['triton','icy'],
  ['nereid','icy']
 ] as const;
 for(const [id,kind] of expected){
  const body=SOLAR_SYSTEM_DATA[id] as unknown as Record<string,unknown>;
  const profile=createGeologicalProfile({...body,surfaceSeed:1} as never);
  assert.equal(profile.kind,kind,id+' has the wrong surface renderer class');
  assert.ok(profile.iceFraction>=0&&profile.iceFraction<=1,id+' has invalid ice fraction');
  assert.ok(profile.waterFraction>=0&&profile.waterFraction<=1,id+' has invalid water fraction');
 }
});


test('icy moons produce composition- and age-dependent albedo and relief fields',()=>{
 const sample=(id:string)=>{
  const body=SOLAR_SYSTEM_DATA[id] as unknown as Record<string,unknown>;
  const profile=createGeologicalProfile(body as never);
  return generateSurfaceTile({planetId:id,seed:profile.seed,tile:tileId(0),resolution:16,gutter:1,profile});
 };
 const europa=sample('europa'),enceladus=sample('enceladus'),callisto=sample('callisto');
 assert.notDeepEqual(europa.albedo,enceladus.albedo);
 assert.notDeepEqual(europa.albedo,callisto.albedo);
 assert.notDeepEqual(europa.height,enceladus.height);
 assert.notDeepEqual(europa.height,callisto.height);
 assert.ok(enceladus.height.some(value=>Math.abs(value)>0));
});


test('temperature and atmospheric pressure influence polar frost and surface weathering',()=>{
 const body={id:'environment-probe',massKg:1e22,meanRadiusM:1e6,surfaceSeed:17,rotationPeriodSeconds:null,surface:{temperatureK:100,pressurePa:0,waterFraction:0,iceFraction:1,ironFraction:.2,silicateFraction:.6,volatileFraction:0,sulfurFraction:.01,tectonicActivity:.05,volcanicActivity:0,erosion:.1,impactAge:.8}} as never;
 const base=createGeologicalProfile(body);
 const cold={...base,kind:'rocky' as const,temperatureK:100,iceFraction:1,waterFraction:0,pressurePa:0};
 const hot={...cold,temperatureK:420};
 const faces=baseGeoTiles();
 const coldPages=faces.map(tile=>generateSurfaceTile({planetId:'environment-probe',seed:base.seed,tile:tile.id,resolution:8,gutter:1,profile:cold}));
 const hotPages=faces.map(tile=>generateSurfaceTile({planetId:'environment-probe',seed:base.seed,tile:tile.id,resolution:8,gutter:1,profile:hot}));
 assert.ok(coldPages.some((page,index)=>!page.albedo.every((value,i)=>value===hotPages[index].albedo[i])));
 const vacuum={...cold,temperatureK:420,iceFraction:0,pressurePa:0};
 const denseAtmosphere={...vacuum,pressurePa:1e7};
 const vacuumPage=generateSurfaceTile({planetId:'environment-probe',seed:base.seed,tile:tileId(0),resolution:8,gutter:1,profile:vacuum});
 const densePage=generateSurfaceTile({planetId:'environment-probe',seed:base.seed,tile:tileId(0),resolution:8,gutter:1,profile:denseAtmosphere});
 assert.notDeepEqual(vacuumPage.roughness,densePage.roughness);
});


test('surface page edge samples coincide with the geodesic triangle vertices used by mesh displacement', () => {
 const tile=resolveGeoTile(tileId(0,'2')),resolution=32;
 const a=surfacePageSampleDirection(tile,0,0,resolution);
 const b=surfacePageSampleDirection(tile,resolution-1,0,resolution);
 const c=surfacePageSampleDirection(tile,resolution-1,resolution-1,resolution);
 for(const [actual,raw] of [[a,tile.triangle.a],[b,tile.triangle.b],[c,tile.triangle.c]] as const){
  const length=Math.hypot(raw[0],raw[1],raw[2]),expected=[raw[0]/length,raw[1]/length,raw[2]/length];
  assert.ok(Math.hypot(actual[0]-expected[0],actual[1]-expected[1],actual[2]-expected[2])<1e-12);
 }
 const gutter=surfacePageSampleDirection(tile,-1,0,resolution);
 assert.ok(gutter.every(Number.isFinite),'gutter samples remain valid across the spherical tile edge');
});

test('square virtual pages preserve identical linear sample spacing on all three geodesic edges',()=>{
 const epsilon=1e-12;
 for(const t of [0,.125,.25,.5,.75,.875,1]){
  const bottom=squareToTriangleBarycentric(t,0);
  const left=squareToTriangleBarycentric(0,t);
  const right=squareToTriangleBarycentric(1,t);
  assert.ok(Math.abs(bottom[0]-t)<epsilon&&Math.abs(bottom[1])<epsilon,'AB edge must be linear');
  assert.ok(Math.abs(left[0])<epsilon&&Math.abs(left[1]-t)<epsilon,'AC edge must be linear');
  assert.ok(Math.abs(right[0]-(1-t))<epsilon&&Math.abs(right[1]-t)<epsilon,'BC edge must be linear');
  if(t<1)for(const [barycentric,expected] of [[bottom,[t,0]],[left,[0,t]],[right,[1,t]]] as const){
   const uv=triangleToSquareUv(barycentric[0],barycentric[1]);
   assert.ok(Math.abs(uv[0]-expected[0])<epsilon&&Math.abs(uv[1]-expected[1])<epsilon,'triangle-to-page mapping must invert each edge mapping');
  }
 }
});

test('all twenty base-face page borders sample identical world directions across shared edges',()=>{
 const resolution=33,faces=baseGeoTiles();
 const sample=(face:number,edge:number,index:number)=>{
  const tile=faces[face];
  if(edge===0)return surfacePageSampleDirection(tile,index,0,resolution);
  if(edge===1)return surfacePageSampleDirection(tile,resolution-1,index,resolution);
  return surfacePageSampleDirection(tile,0,resolution-1-index,resolution);
 };
 for(const adjacency of ICOSAHEDRON_ADJACENCY){
  for(const link of adjacency.edges){
   if(adjacency.face>link.face)continue;
   for(let index=0;index<resolution;index++){
    const neighborIndex=link.reversed?resolution-1-index:index;
    const a=sample(adjacency.face,adjacency.edges.indexOf(link),index);
    const b=sample(link.face,link.edge,neighborIndex);
    assert.ok(Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2])<1e-12,
      'shared page edge directions must match exactly');
   }
  }
 }
});

test('generated height and albedo channels agree on every shared base-face border',()=>{
 const resolution=16,gutter=2,tiles=baseGeoTiles();
 const generated=tiles.map(tile=>generateSurfaceTile({
  planetId:'earth',seed:profile.seed,tile:tile.id,resolution,gutter,profile
 }));
 const width=resolution+gutter*2;
 const pixel=(edge:number,index:number)=>{
  if(edge===0)return[(gutter+index),gutter];
  if(edge===1)return[gutter+resolution-1,gutter+index];
  return[gutter,gutter+resolution-1-index];
 };
 for(const adjacency of ICOSAHEDRON_ADJACENCY){
  for(let edge=0;edge<3;edge++){
   const link=adjacency.edges[edge];
   if(adjacency.face>link.face)continue;
   for(let index=0;index<resolution;index++){
    const otherIndex=link.reversed?resolution-1-index:index;
    const [ax,ay]=pixel(edge,index),[bx,by]=pixel(link.edge,otherIndex);
    const a=generated[adjacency.face],b=generated[link.face];
    const ai=ay*width+ax,bi=by*width+bx;
    assert.ok(Math.abs(a.height[ai]-b.height[bi])<1e-4,'shared edge height must be continuous');
    for(let channel=0;channel<3;channel++){
     assert.equal(a.albedo[ai*4+channel],b.albedo[bi*4+channel],'shared edge albedo must be identical');
    }
   }
  }
 }
});


test('parent and child height pages stay close at stitched shared-edge vertices',()=>{
 const root=baseGeoTiles()[0],children=childrenOf(root),resolution=64,gutter=2;
 const parent=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:root.id,resolution,gutter,profile});
 const childPages=children.map(tile=>generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:tile.id,resolution,gutter,profile}));
 const pageSize=resolution+2*gutter;
 const sample=(page:typeof parent,x:number,y:number)=>{
  const px=Math.max(0,Math.min(pageSize-1,x*(resolution-1)+gutter));
  const py=Math.max(0,Math.min(pageSize-1,y*(resolution-1)+gutter));
  const x0=Math.floor(px),y0=Math.floor(py),x1=Math.min(pageSize-1,x0+1),y1=Math.min(pageSize-1,y0+1);
  const tx=px-x0,ty=py-y0;
  const h00=page.height[y0*pageSize+x0],h10=page.height[y0*pageSize+x1];
  const h01=page.height[y1*pageSize+x0],h11=page.height[y1*pageSize+x1];
  return (h00+(h10-h00)*tx)*(1-ty)+(h01+(h11-h01)*tx)*ty;
 };
 let maxDifferenceM=0;
 const compare=(parentUv:readonly[number,number],childIndex:number,childUv:readonly[number,number])=>{
  maxDifferenceM=Math.max(maxDifferenceM,Math.abs(sample(parent,...parentUv)-sample(childPages[childIndex],...childUv)));
 };
 for(let k=0;k<=16;k++){
  const t=k/32;
  compare([t,0],0,[2*t,0]);compare([.5+t,0],1,[2*t,0]);
  compare([1,t],1,[1,2*t]);compare([1,.5+t],2,[1,2*t]);
  compare([0,1-t],2,[0,1-2*t]);compare([0,.5-t],0,[0,1-2*t]);
 }
 assert.ok(Number.isFinite(maxDifferenceM));
 assert.ok(maxDifferenceM<25,'parent/child bilinear height mismatch is '+maxDifferenceM.toFixed(3)+' m');
});

test('aged moons use distinct deterministic impact fields instead of sharing one lunar texture',()=>{
 const phobos=createGeologicalProfile({id:'phobos',massKg:1.0659e16,meanRadiusM:11080} as never);
 const deimos=createGeologicalProfile({id:'deimos',massKg:1.4762e15,meanRadiusM:6200} as never);
 assert.notEqual(phobos.seed,deimos.seed,'each moon must have its own stable geological seed');
 assert.ok(phobos.age>0.9&&deimos.age>0.9,'airless Mars moons must retain ancient impact histories');
 const phobosTile=generateSurfaceTile({planetId:'phobos',seed:phobos.seed,tile:tileId(0),resolution:24,gutter:2,profile:phobos});
 const deimosTile=generateSurfaceTile({planetId:'deimos',seed:deimos.seed,tile:tileId(0),resolution:24,gutter:2,profile:deimos});
 assert.notDeepEqual(phobosTile.albedo,deimosTile.albedo,'Phobos and Deimos must not reuse the same albedo field');
 assert.notDeepEqual(phobosTile.height,deimosTile.height,'Phobos and Deimos must not reuse the same impact relief');
});

test('geodesic profiles version the expanded generator and enable Earth life by default',()=>{
 const living=createGeologicalProfile(earth as never);
 const barren=createGeologicalProfile({...earth,surface:{...earth.surface,lifeEnabled:false}} as never);
 assert.equal(living.algorithmVersion,59);
 assert.equal(living.lifeEnabled,true);
 assert.equal(barren.lifeEnabled,false);
});

test('life biome metadata participates in geodesic surface page cache identity',()=>{
 const barrenProfile={...profile,lifeEnabled:false};
 const request={planetId:'earth',seed:profile.seed,tile:tileId(0),resolution:32,gutter:1,profile:barrenProfile};
 const lifeProfile={...barrenProfile,lifeEnabled:true};
 assert.notEqual(surfaceTileKey(request),surfaceTileKey({...request,profile:lifeProfile}));
});


test('Pan-level shared material detail is applied to all non-Moon bodies without extra FBM samples',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 assert.ok(ts.includes("if(p.bodyId!=='moon'){"));
 assert.ok(rust.includes('if p.body_id!="moon"{'));
 for(const token of ['regionalContrast','grainContrast','mineralContrast','generatorParams.windActivity'])assert.ok(ts.includes(token));
 for(const token of ['regional_contrast','grain_contrast','mineral_contrast','wind_activity'])assert.ok(rust.includes(token));
 assert.ok(profile.includes('algorithmVersion:59'));
 assert.ok(ts.includes('function materialRelief(')&&rust.includes('fn material_relief('));
 for(const token of ['case 11:','case 13:','case 14:','case 15:','case 16:','case 18:','case 19:','case 20:'])assert.ok(ts.includes(token),token);
 for(const token of ['11=>','13=>','14=>','15=>','16=>','18=>','19=>','20=>'])assert.ok(rust.includes(token),token);
  for(const token of ['palette<.2','palette<.4','palette<.6','palette<.8','saturation=1.16+palette*.2'])assert.ok(ts.includes(token),token);
  for(const token of ['palette<0.2','palette<0.4','palette<0.6','palette<0.8','saturation=1.16+(palette*0.2)'])assert.ok(rust.includes(token),token);
 assert.ok(rust.includes('Pan\'s broad equatorial ice-and-dust ridge'));
});



test('icy surfaces generate a continuous spherical crack network in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['seed+157,3','smooth(.72,.94,crackContour)','crackNetwork*.009','crackNetwork*.58'])assert.ok(ts.includes(token),token);
 for(const token of ['seed.wrapping_add(157),3','smooth(0.72,0.94,crack_contour)','crack_network*0.009','crack_network*0.58'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('iron and sulfur mineral veins use one continuous spherical field in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['seed+1987,4','smooth(.78,.96,veinContour)','const ironVein=','const sulfurVein=','height+=ironVein*.004+sulfurVein*.003'])assert.ok(ts.includes(token),token);
 for(const token of ['seed.wrapping_add(1987),4','smooth(0.78,0.96,vein_contour)','let iron_vein=','let sulfur_vein=','height+=iron_vein*0.004+sulfur_vein*0.003'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('sedimentary strata reuse continuous world-space fields in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const sedimentActivity=','const strataThickness=clamp(.82+(macro-.5)*.34+(regional-.5)*.22+(varied.mask-.5)*.16,.62,1.18)','const strataStrength=clamp(.84+(regional-.5)*.24+(varied.mask-.5)*.18+p.tectonicActivity*.12,.68,1.12)','const strataBand=smooth(.805-.105*strataThickness,.805+.105*strataThickness,strataRidge)','const strataPhase=macro*7+regional*.85','const strataLens=smooth(.54,.76,regional)*(.35+.65*smooth(.22,.58,macro))','const strataExposure=sedimentActivity*(.08+strataLens*.92)*(.12+smooth(.12,.52,varied.mask+p.erosion*.28)*.88)'])assert.ok(ts.includes(token),token);
 for(const token of ['let sediment_activity=','let strata_thickness=clamp(0.82+(macro_n-0.5)*0.34+(regional-0.5)*0.22+(terrain_mask-0.5)*0.16,0.62,1.18)','let strata_strength=clamp(0.84+(regional-0.5)*0.24+(terrain_mask-0.5)*0.18+p.tectonic_activity*0.12,0.68,1.12)','let strata_band=smooth(0.805-0.105*strata_thickness,0.805+0.105*strata_thickness,strata_ridge)','let strata_phase=macro_n*7.0+regional*0.85','let strata_lens=smooth(0.54,0.76,regional)*(0.35+0.65*smooth(0.22,0.58,macro_n))','let strata_exposure=sediment_activity*(0.08+strata_lens*0.92)*(0.12+smooth(0.12,0.52,terrain_mask+p.erosion*0.28)*0.88)'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('sedimentary scarps soften with erosion while resistant layers retain relief in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 assert.ok(ts.includes('const strataErosion=clamp(p.erosion*(1-layerHardness))'));
 assert.ok(ts.includes('const scarpPersistence=1-strataErosion*.72'));
 assert.ok(ts.includes('*resistanceScale*scarpPersistence'));
 assert.ok(ts.includes('strataErosion*strataExposure*.035'));
 assert.ok(rust.includes('let strata_erosion=clamp(p.erosion*(1.0-layer_hardness),0.0,1.0)'));
 assert.ok(rust.includes('let scarp_persistence=1.0-strata_erosion*0.72'));
 assert.ok(rust.includes('*resistance_scale*scarp_persistence'));
 assert.ok(rust.includes('strata_erosion*strata_exposure*0.035'));
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('weak moist sedimentary beds weather toward a muted mineral tone in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 assert.ok(ts.includes('const weatheringMoisture=clamp(p.waterFraction*.65+atmosphericWeathering*.35)'));
 assert.ok(ts.includes('const strataWeathering=clamp(strataErosion*(.35+weatheringMoisture*.65))'));
 assert.ok(ts.includes('const weatheringBlend=strataBand*strataExposure*strataWeathering*.24'));
 assert.ok(rust.includes('let weathering_moisture=clamp(p.water_fraction*0.65+atmospheric_weathering*0.35,0.0,1.0)'));
 assert.ok(rust.includes('let strata_weathering=clamp(strata_erosion*(0.35+weathering_moisture*0.65),0.0,1.0)'));
 assert.ok(rust.includes('let weathering_blend=strata_band*strata_exposure*strata_weathering*0.24'));
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('weathered sedimentary beds gain matching matte roughness in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 assert.ok(ts.includes('+strataScarp*.14*strataStrength+weatheringBlend*.12'));
 assert.ok(rust.includes('+strata_scarp*0.14*strata_strength+weathering_blend*0.12'));
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('material roughness differentiates sulfur, hydrocarbons, ice, iron, frost, regolith, vegetation, lava and basalt in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const id of [11,12,13,14,15,16,17,18,19,20,21,22,23]){
  assert.ok(ts.includes(`case ${id}:target=`),`TypeScript roughness is missing material ${id}`);
  assert.ok(rust.includes(`  ${id}=>`),`Rust roughness is missing material ${id}`);
 }
 assert.ok(ts.includes('rough=materialRoughness(material,rough,detail,frost,volcanic)'));
 assert.ok(rust.includes('rough=material_roughness(material,rough,detail,frost,volcanic)'));
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('sedimentary lenses form discontinuous deposits from shared world-space fields',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 assert.ok(ts.includes('const strataLens=smooth(.54,.76,regional)*(.35+.65*smooth(.22,.58,macro))'));
 assert.ok(ts.includes('sedimentActivity*(.08+strataLens*.92)'));
 assert.ok(rust.includes('let strata_lens=smooth(0.54,0.76,regional)*(0.35+0.65*smooth(0.22,0.58,macro_n))'));
 assert.ok(rust.includes('sediment_activity*(0.08+strata_lens*0.92)'));
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('water-rock alteration halos share the global mineral-vein field in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const alterationActivity=','smooth(.42,.78,veinContour)','const alterationBlend=alterationHalo*.14','height-=alterationHalo*alterationActivity*.0015'])assert.ok(ts.includes(token),token);
 for(const token of ['let alteration_activity=','smooth(0.42,0.78,vein_contour)','let alteration_blend=alteration_halo*0.14','height-=alteration_halo*alteration_activity*0.0015'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('hydrothermal quartz, iron oxide and sulfide deposits are composition-conditioned and mirrored',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const hydrothermalActivity=','const quartzDeposit=','const ironHydrothermal=','const sulfideHydrothermal=','material=23','material=21','material=22'])assert.ok(ts.includes(token),token);
 for(const token of ['let hydrothermal_activity=','let quartz_deposit=','let iron_hydrothermal=','let sulfide_hydrothermal=','material=23','material=21','material=22'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('carbonate deposits use liquid-water, silicate-host, volatile and exposure proxies in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const liquidWaterAvailability=','const carbonateSourceProxy=','const carbonateExposure=','const carbonateLens=','const carbonateDeposit=','material=24','height+=carbonateDeposit*.0028'])assert.ok(ts.includes(token),token);
 for(const token of ['let liquid_water_availability=','let carbonate_source_proxy=','let carbonate_exposure=','let carbonate_lens=','let carbonate_deposit=','material=24','height+=carbonate_deposit*0.0028'])assert.ok(rust.includes(token),token);
 assert.ok(ts.includes('not a measured calcium/carbonate abundance')&&rust.includes('not a measured calcium/carbonate abundance'));
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('carbonate, iron-rich and sulfide-rich deposits weather consistently in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['function mineralWeatheringFactor(','const mineralWeathering=mineralWeatheringFactor(','if(material===24)','else if(material===22)','else if(material===23)','height-=mineralWeathering*.00065'])assert.ok(ts.includes(token),token);
 for(const token of ['fn mineral_weathering_factor(','let mineral_weathering=mineral_weathering_factor(','24=>{','22=>{','23=>{','height-=mineral_weathering*0.00065'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('evaporite deposits require surface water and evaporation and distinguish sulfate from mixed salt proxies in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const evaporativeStress=','const evaporationPotential=','const evaporiteWetExposure=','const evaporiteRetention=evaporiteRetentionFactor(','const evaporiteWeathering=','const evaporiteLens=','const sulfateSourceProxy=','const mixedSaltSourceProxy=','const sulfateDeposit=','const mixedSaltDeposit=','material=25','material=26','if(material===25||material===26)','height-=evaporiteWeathering*.00045'])assert.ok(ts.includes(token),token);
 for(const token of ['let evaporative_stress=','let evaporation_potential=','let evaporite_wet_exposure=','let evaporite_retention=evaporite_retention_factor(','let evaporite_weathering=','let evaporite_lens=','let sulfate_source_proxy=','let mixed_salt_source_proxy=','let sulfate_deposit=','let mixed_salt_deposit=','material=25','material=26','if material==25||material==26','height-=evaporite_weathering*0.00045'])assert.ok(rust.includes(token),token);
 assert.ok(ts.includes('function evaporiteRetentionFactor(')&&rust.includes('fn evaporite_retention_factor('));
 assert.ok(ts.includes('does not expose measured sulfate, sodium or chloride abundances'));
 assert.ok(rust.includes('does not expose measured sulfate, sodium or chloride abundances'));
 assert.ok(profile.includes('algorithmVersion:59'));
});



test('tectonic rift grabens and horst shoulders are mirrored without extra noise sampling',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const riftActivity=boundary*generatorParams.crustalComplexity','const riftPhase=macro*8+regional*1.35','const grabenCore=1-smooth(.025,.12,riftOffset)','const horstShoulders=smooth(.12,.19,riftOffset)','height-=graben*.0042','height+=horst*.0021'])assert.ok(ts.includes(token),token);
 for(const token of ['let rift_activity=boundary*crustal_complexity','let rift_phase=macro_n*8.0+regional*1.35','let graben_core=1.0-smooth(0.025,0.12,rift_offset)','let horst_shoulders=smooth(0.12,0.19,rift_offset)','height-=graben*0.0042','height+=horst*0.0021'])assert.ok(rust.includes(token),token);
 const tsStart=ts.indexOf('// Extensional tectonic proxy:'),tsEnd=ts.indexOf('// Glacial geomorphology proxy:',tsStart);
 const rustStart=rust.indexOf('// Extensional tectonic proxy:'),rustEnd=rust.indexOf('// Glacial geomorphology proxy:',rustStart);
 assert.ok(tsStart>=0&&tsEnd>tsStart&&rustStart>=0&&rustEnd>rustStart);
 assert.ok(!ts.slice(tsStart,tsEnd).includes('fbm(')&&!rust.slice(rustStart,rustEnd).includes('fbm('));
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('glacial troughs and moraine ridges are mirrored in Rust and TypeScript and invalidate cached pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const glacialActivity=','const glacialTrough=','const moraineRidge=','height-=glacialScour*.0038','height+=moraine*.0015','const glacialTone:Vec3'])assert.ok(ts.includes(token),token);
 for(const token of ['let glacial_activity=','let glacial_trough=','let moraine_ridge=','height-=glacial_scour*0.0038','height+=moraine*0.0015','let glacial_tone='])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('coastal abrasion and sorted beach deposits are mirrored in Rust and TypeScript and invalidate cached pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const shorelineSignal=macro-.48+plate.elevation+tectonic*.09','const shorelineBand=smooth(-.025,.035,shorelineSignal)','const liquidWaterWindow=clamp(p.waterFraction*(1-p.iceFraction)','const coastalAbrasion=','const beachSorting=','height-=coastalAbrasion*.0016','height+=beachSorting*.0018','material=6'])assert.ok(ts.includes(token),token);
 for(const token of ['let shoreline_signal=macro_n-0.48+plate.elevation+tectonic*0.09','let shoreline_band=smooth(-0.025,0.035,shoreline_signal)','let liquid_water_window=clamp(p.water_fraction*(1.0-p.ice_fraction)','let coastal_abrasion=','let beach_sorting=','height-=coastal_abrasion*0.0016','height+=beach_sorting*0.0018','material=6'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('karst dolines, collapse rims and solution grooves are mirrored in Rust and TypeScript and invalidate cached pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const karstHost=material===24?1:0','const karstDoline=smooth(.08,.20,karstFraction)','const karstSolution=smooth(.72,.86,drainage)','height-=karstCollapse*.0042','height-=karstLapiaz*.0014'])assert.ok(ts.includes(token),token);
 for(const token of ['let karst_host=if material==24','let karst_doline=smooth(0.08,0.20,karst_fraction)','let karst_solution=smooth(0.72,0.86,drainage)','height-=karst_collapse*0.0042','height-=karst_lapiaz*0.0014'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('aeolian dune ridges and lee-side deposits are mirrored in Rust and TypeScript and invalidate cached pages',async()=>{
  const {readFile}=await import('node:fs/promises');
  const [ts,rust,profile]=await Promise.all([
   readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
   readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
   readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
  ]);
  for(const token of ['const duneActivity=generatorParams.windActivity*duneSource','const dunePhase=regional*7+macro*1.35','const duneLee=smooth(.72,.79,duneFraction)','height+=duneDeposit*.0032-duneDeflation*.0011','const duneTone:Vec3'])assert.ok(ts.includes(token),token);
  for(const token of ['let dune_activity=wind_activity*dune_source','let dune_phase=regional*7.0+macro_n*1.35','let dune_lee=smooth(0.72,0.79,dune_fraction)','height+=dune_deposit*0.0032-dune_deflation*0.0011','let dune_tone='])assert.ok(rust.includes(token),token);
  assert.ok(profile.includes('algorithmVersion:59'));
});

test('periglacial frost cracking and talus deposits are mirrored in Rust and TypeScript and invalidate cached pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const freezeThawWindow=smooth(238,258,p.temperatureK)','const frostWeatheringActivity=','const frostFractureBand=','const talusFoot=','height-=frostShatter*.0012','height+=talusDeposit*.00085','const frostTone:Vec3'])assert.ok(ts.includes(token),token);
 for(const token of ['let freeze_thaw_window=smooth(238.0,258.0,p.temperature_k)','let frost_weathering_activity=','let frost_fracture_band=','let talus_foot=','height-=frost_shatter*0.0012','height+=talus_deposit*0.00085','let frost_tone='])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('landslide scarps, downslope debris and rockfall aprons are mirrored in Rust and TypeScript and invalidate cached pages',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 for(const token of ['const gravityFactor=','const slopeDriver=','const massWastingActivity=','const headScarp=','const slideTrack=','const toeLobe=','height-=scarpCut*.00165+debrisTransport*.00042','height+=rockfallApron*.00175','const debrisTone:Vec3'])assert.ok(ts.includes(token),token);
 for(const token of ['let gravity_factor=','let slope_driver=','let mass_wasting_activity=','let head_scarp=','let slide_track=','let toe_lobe=','height-=scarp_cut*0.00165+debris_transport*0.00042','height+=rockfall_apron*0.00175','let debris_tone='])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('active surface renderer uses exactly twenty canonical faces per body',async()=>{
 const {readFile}=await import('node:fs/promises');
 const source=await readFile(new URL('../src/rendering/webgpu/webgpu-geodesic-surface-system.ts',import.meta.url),'utf8');
 const start=source.indexOf('private drawCanonicalRootFaces('),end=source.indexOf('afterSubmit(): void',start);
 assert.ok(start>=0&&end>start);const body=source.slice(start,end);
 assert.ok(body.includes('baseGeoTiles()')&&body.includes('selected:20'));
 assert.ok(!body.includes('selectGeodesicLod')&&!body.includes('childrenOf'));
});
test('gas giants and the Sun populate all five generated texture channels',()=>{
 const jupiter=createGeologicalProfile({id:'jupiter',massKg:1.8982e27,meanRadiusM:69911000,surfaceSeed:42} as never);
 const giant=generateSurfaceTile({planetId:'jupiter',seed:jupiter.seed,tile:tileId(0),resolution:32,gutter:2,profile:jupiter});
 assert.ok(giant.height.some(value=>value!==0));assert.ok(new Set(giant.roughness).size>1);
 assert.ok(new Set(giant.materialId).size>1);assert.ok(new Set(giant.normal).size>2);
 const sun=createGeologicalProfile({id:'sun',massKg:1.98847e30,meanRadiusM:696340000,surfaceSeed:2026} as never);
 const photosphere=generateSurfaceTile({planetId:'sun',seed:sun.seed,tile:tileId(0),resolution:32,gutter:2,profile:sun});
 assert.ok(photosphere.albedo.some((value,index)=>index%4===0&&value!==photosphere.albedo[0]));
 assert.ok(photosphere.height.some(value=>value!==0));assert.ok(new Set(photosphere.roughness).size>1);
 assert.ok(photosphere.materialId.every(value=>value===18));
});


test('material micro-relief distinguishes granular, icy, vegetated and volcanic surfaces in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 const tsStart=ts.indexOf('function materialRelief('),tsEnd=ts.indexOf('/** Material-specific micro-roughness',tsStart);
 const rustStart=rust.indexOf('fn material_relief('),rustEnd=rust.indexOf('/// Material-specific micro-roughness',rustStart);
 assert.ok(tsStart>=0&&tsEnd>tsStart&&rustStart>=0&&rustEnd>rustStart);
 const tsHelper=ts.slice(tsStart,tsEnd),rustHelper=rust.slice(rustStart,rustEnd);
 for(const id of [11,12,13,14,15,16,17,18,19,20,21,22,23]){
  assert.ok(tsHelper.includes(`case ${id}:`),`TypeScript relief is missing material ${id}`);
  assert.ok(rustHelper.includes(`  ${id}=>`),`Rust relief is missing material ${id}`);
 }
 assert.ok(ts.includes('height+=materialRelief(material,materialProvince,detail,frost,volcanic,micro)'));
 assert.ok(rust.includes('height+=material_relief(material,material_province,detail,frost,volcanic,micro)'));
 assert.ok(!tsHelper.includes('fbm(')&&!rustHelper.includes('fbm('),'material relief must reuse existing sampled fields');
 assert.ok(profile.includes('algorithmVersion:59'));
});

test('directional material relief uses deterministic world-space axes in Rust and TypeScript',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 const tsStart=ts.indexOf('function materialDirectionalRelief('),tsEnd=ts.indexOf('function geologicalSample(',tsStart);
 const rustStart=rust.indexOf('fn material_directional_relief('),rustEnd=rust.indexOf('fn geology(',rustStart);
 assert.ok(tsStart>=0&&tsEnd>tsStart&&rustStart>=0&&rustEnd>rustStart);
 const tsHelper=ts.slice(tsStart,tsEnd),rustHelper=rust.slice(rustStart,rustEnd);
 for(const token of ['case 12:','case 13:','case 15:','case 18:','case 19:','case 20:','case 24:','hash(0,0,0,axisSeed)','Math.sin(','height+=materialDirectionalRelief(d,seed,material)'])assert.ok(ts.includes(token),token);
 for(const token of ['12=>','13=>','15=>','18=>','19=>','20=>','24=>','hash(0,0,0,axis_seed)','d.dot(axis)','height+=material_directional_relief(d,seed,material)'])assert.ok(rust.includes(token),token);
 assert.ok(!tsHelper.includes('fbm(')&&!rustHelper.includes('fbm('),'directional relief must not add noise samples');
 assert.ok(tsHelper.includes('hash(')&&rustHelper.includes('hash('),'orientation must be deterministic from the body seed');
 const tsRelief=ts.indexOf('height+=materialDirectionalRelief(d,seed,material)');
 const rustRelief=rust.indexOf('height+=material_directional_relief(d,seed,material)');
 assert.ok(tsRelief>ts.indexOf('const veinField='),'TypeScript relief must use the final material after body-specific geology and mineral-vein overrides');
 assert.ok(rustRelief>rust.indexOf('let vein_field='),'Rust relief must use the final material after body-specific geology and mineral-vein overrides');
 assert.ok(tsRelief<ts.indexOf('rough=materialRoughness(material,rough,detail,frost,volcanic)'));
 assert.ok(rustRelief<rust.indexOf('rough=material_roughness(material,rough,detail,frost,volcanic)'));
 const tsGuard=ts.lastIndexOf("if(p.kind!=='gas-giant'&&p.kind!=='ice-giant'&&p.bodyId!=='moon'){",tsRelief);
 const rustGuard=rust.lastIndexOf('if p.kind!="gas-giant"&&p.kind!="ice-giant"&&p.body_id!="moon"{',rustRelief);
 assert.ok(tsGuard>=ts.indexOf('const veinField=')&&ts.indexOf('}',tsRelief)>tsRelief,'TypeScript directional relief must remain inside the non-Moon final-material block');
 assert.ok(rustGuard>=rust.indexOf('let vein_field=')&&rust.indexOf('}',rustRelief)>rustRelief,'Rust directional relief must remain inside the non-Moon final-material block');
 assert.ok(profile.includes('algorithmVersion:59'));
});


test('secondary mineral precipitation is mirrored in Rust and TypeScript and advances the surface algorithm',async()=>{
 const {readFile}=await import('node:fs/promises');
 const [ts,rust,profile]=await Promise.all([
  readFile(new URL('../src/rendering/geodesic/surface-tile.ts',import.meta.url),'utf8'),
  readFile(new URL('../crates/cosmo-core/src/surface.rs',import.meta.url),'utf8'),
  readFile(new URL('../src/rendering/geodesic/surface-profile.ts',import.meta.url),'utf8')
 ]);
 const tsStart=ts.indexOf('function secondaryPrecipitationFactor('),tsEnd=ts.indexOf('function geologicalSample(',tsStart);
 const rustStart=rust.indexOf('fn secondary_precipitation_factor('),rustEnd=rust.indexOf('fn geology(',rustStart);
 assert.ok(tsStart>=0&&tsEnd>tsStart&&rustStart>=0&&rustEnd>rustStart);
 const tsHelper=ts.slice(tsStart,tsEnd),rustHelper=rust.slice(rustStart,rustEnd);
 assert.ok(tsHelper.includes('weathering*environmentalWindow*source*lens*(.35+.65*transport)'));
 assert.ok(rustHelper.includes('weathering*environmental_window*source*lens*(0.35+0.65*transport)'));
 for(const token of ['carbonateReprecipitation','ironStaining','sulfateReprecipitation','material=24','material=22','material=25'])assert.ok(ts.includes(token),token);
 for(const token of ['carbonate_reprecipitation','iron_staining','sulfate_reprecipitation','material=24','material=22','material=25'])assert.ok(rust.includes(token),token);
 assert.ok(profile.includes('algorithmVersion:59'));
 assert.ok(ts.includes('secondaryHost=material===1||material===2||material===4||material===6||material===14||material===24'));
 assert.ok(rust.includes('secondary_host=material==1||material==2||material==4||material==6||material==14||material==24'));
});


test('geodesic mesh vertices and radial normals coincide along shared icosahedron edges', async () => {
 const { buildGeodesicTileMesh } = await import('../src/rendering/geodesic/tile-mesh.ts');
 const resolution = 32;
 const face = 0;
 const link = ICOSAHEDRON_ADJACENCY[face].edges[0];
 const tiles = baseGeoTiles();
 const left = buildGeodesicTileMesh(tiles[face], resolution, profile.meanRadiusM);
 const right = buildGeodesicTileMesh(tiles[link.face], resolution, profile.meanRadiusM);
 const vertexIndex = (row:number,column:number) => row*(resolution+1)-row*(row-1)/2+column;
 const edgeVertex = (edge:0|1|2,step:number):number => {
  if(edge===0)return vertexIndex(0,step);
  if(edge===1)return vertexIndex(step,resolution-step);
  return vertexIndex(resolution-step,0);
 };
 for (let step=0; step<=resolution; step++) {
  const matchingStep = link.reversed ? resolution-step : step;
  const leftIndex = edgeVertex(0,step);
  const rightIndex = edgeVertex(link.edge,matchingStep);
  for (let axis=0; axis<3; axis++) {
   assert.ok(Math.abs(left.directions[leftIndex*3+axis]-right.directions[rightIndex*3+axis])<1e-6,
    'neighboring faces must use the same body-local edge direction');
   assert.ok(Math.abs(left.positionsM[leftIndex*3+axis]-right.positionsM[rightIndex*3+axis])<0.1,
    'neighboring faces must place shared edge vertices at the same physical position');
   assert.ok(Math.abs(left.normals[leftIndex*3+axis]-right.normals[rightIndex*3+axis])<1e-6,
    'neighboring faces must start with the same radial vertex normal');
  }
 }
});


test('generated physical height pages remain continuous across adjacent icosahedron face edges', () => {
 const roots=baseGeoTiles(),face=0,edge=0,link=ICOSAHEDRON_ADJACENCY[face].edges[edge];
 const resolution=32,gutter=2,width=resolution+gutter*2;
 const left=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:roots[face].id,resolution,gutter,profile});
 const right=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:roots[link.face].id,resolution,gutter,profile});
 const edgePixel=(localEdge:0|1|2,step:number):number=>{
  const row=localEdge===0?0:localEdge===1?step:resolution-1-step;
  const column=localEdge===0?step:localEdge===1?resolution-1:0;
  return (row+gutter)*width+(column+gutter);
 };
 const edgeDirection=(faceIndex:number,localEdge:0|1|2,step:number)=>{
  const tile=roots[faceIndex];
  if(localEdge===0)return surfacePageSampleDirection(tile,step,0,resolution);
  if(localEdge===1)return surfacePageSampleDirection(tile,resolution-1,step,resolution);
  return surfacePageSampleDirection(tile,0,resolution-1-step,resolution);
 };
 for(let step=0;step<resolution;step++){
  const matchingStep=link.reversed?resolution-1-step:step;
  const leftIndex=edgePixel(edge,step),rightIndex=edgePixel(link.edge,matchingStep);
  const leftDirection=edgeDirection(face,edge,step);
  const rightDirection=edgeDirection(link.face,link.edge,matchingStep);
  assert.ok(Math.hypot(leftDirection[0]-rightDirection[0],leftDirection[1]-rightDirection[1],leftDirection[2]-rightDirection[2])<1e-10,
   'adjacent page edge texels must resolve to the same canonical body direction');
  assert.ok(Math.abs(left.height[leftIndex]-right.height[rightIndex])<1e-4,
   'adjacent virtual-texture pages must contain the same physical height at their shared edge');
 }
});


test('canonical seam normals remain continuous across adjacent root-face pages',()=>{
 const roots=baseGeoTiles(),face=0,resolution=32,gutter=2,width=resolution+gutter*2;
 const pages=new Map<number,ReturnType<typeof generateSurfaceTile>>();
 const pageFor=(faceIndex:number)=>{
  let page=pages.get(faceIndex);
  if(!page){page=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:roots[faceIndex].id,resolution,gutter,profile});pages.set(faceIndex,page);}
  return page;
 };
 const edgePixel=(localEdge:0|1|2,step:number):number=>{
  const row=localEdge===0?0:localEdge===1?step:resolution-1-step;
  const column=localEdge===0?step:localEdge===1?resolution-1:0;
  return(row+gutter)*width+(column+gutter);
 };
 const decode=(page:ReturnType<typeof generateSurfaceTile>,pixel:number):[number,number,number]=>{
  const offset=pixel*3;
  const x=page.normal[offset]/127.5-1,y=page.normal[offset+1]/127.5-1,z=page.normal[offset+2]/127.5-1;
  const length=Math.hypot(x,y,z)||1;
  return[x/length,y/length,z/length];
 };
 for(let edge=0;edge<3;edge++){
  const link=ICOSAHEDRON_ADJACENCY[face].edges[edge as 0|1|2];
  const left=pageFor(face),right=pageFor(link.face);
  for(let step=0;step<resolution;step++){
   const matchingStep=link.reversed?resolution-1-step:step;
   const a=decode(left,edgePixel(edge as 0|1|2,step));
   const b=decode(right,edgePixel(link.edge,matchingStep));
   const dot=a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
   assert.ok(dot>0.999,'adjacent page edge normals must agree after canonical fixed-footprint sampling; face='+face+', edge='+edge+', neighbor='+link.face+', neighborEdge='+link.edge+', step='+step+', reversed='+link.reversed+', dot='+dot);
  }
 }
});

 

test('canonical seam normals remain continuous across stitched fine/coarse LOD pages',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('lod-normal-continuity',{maxDepth:8,maxTiles:256});
 assert.equal(runtime.split(roots[0].id.key),true);
 const firstBoundary=runtime.neighborMap.links.find(link=>link.tile.id.face===roots[0].id.face&&link.tile.id.level===1&&link.neighbor.id.level===0);
 assert.ok(firstBoundary,'initial split must create a fine/coarse boundary');
 assert.equal(runtime.split(firstBoundary.tile.id.key),true,'nested split must create balanced 2:1 boundaries');
 const states=runtime.getTileStates(),stateByKey=new Map(states.map(state=>[state.tile.id.key,state]));
 const meshResolution=16,pageResolution=164,gutter=2,width=pageResolution+gutter*2;
 const pages=new Map<string,ReturnType<typeof generateSurfaceTile>>();
 const meshes=new Map<string,ReturnType<typeof buildGeodesicTileMesh>>();
 const pageFor=(tile:typeof roots[number])=>{
  let page=pages.get(tile.id.key);
  if(!page){page=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:tile.id,resolution:pageResolution,gutter,profile});pages.set(tile.id.key,page);}
  return page;
 };
 const meshFor=(tile:typeof roots[number],mask:number)=>{
  const key=tile.id.key+':'+mask;
  let mesh=meshes.get(key);
  if(!mesh){mesh=buildGeodesicTileMesh(tile,meshResolution,profile.meanRadiusM,mask);meshes.set(key,mesh);}
  return mesh;
 };
 const edgeVertex=(edge:0|1|2,step:number)=>edge===0
  ?triangleGridVertexIndex(meshResolution,0,step)
  :edge===1?triangleGridVertexIndex(meshResolution,step,meshResolution-step)
  :triangleGridVertexIndex(meshResolution,meshResolution-step,0);
 const sampleNormal=(page:ReturnType<typeof generateSurfaceTile>,u:number,v:number):[number,number,number]=>{
  const x=u*(pageResolution-1)+gutter,y=v*(pageResolution-1)+gutter;
  const x0=Math.floor(x),y0=Math.floor(y),x1=Math.min(x0+1,width-1),y1=Math.min(y0+1,width-1);
  const tx=x-x0,ty=y-y0;
  const channel=(component:number)=>{
   const at=(row:number,col:number)=>page.normal[(row*width+col)*3+component];
   const top=at(y0,x0)+(at(y0,x1)-at(y0,x0))*tx;
   const bottom=at(y1,x0)+(at(y1,x1)-at(y1,x0))*tx;
   return(top+(bottom-top)*ty)/127.5-1;
  };
  const nx=channel(0),ny=channel(1),nz=channel(2),length=Math.hypot(nx,ny,nz)||1;
  return[nx/length,ny/length,nz/length];
 };
 let checked=0;
 for(const state of states){
  for(const link of runtime.neighborMap.byTile.get(state.tile.id.key)??[]){
   const neighbor=stateByKey.get(link.neighbor.id.key);
   assert.ok(neighbor,'LOD seam must reference an active leaf');
   if(state.tile.id.level-neighbor.tile.id.level!==1)continue;
   const fineMesh=meshFor(state.tile,state.stitchMask),coarseMesh=meshFor(neighbor.tile,neighbor.stitchMask);
   const finePage=pageFor(state.tile),coarsePage=pageFor(neighbor.tile);
   const coarseEdge=Array.from({length:meshResolution+1},(_,step)=>{
    const index=edgeVertex(link.neighborEdge,step);
    return[coarseMesh.directions[index*3],coarseMesh.directions[index*3+1],coarseMesh.directions[index*3+2]] as const;
   });
   for(let step=0;step<=meshResolution;step+=2){
    const fineIndex=edgeVertex(link.edge,step);
    const direction=[fineMesh.directions[fineIndex*3],fineMesh.directions[fineIndex*3+1],fineMesh.directions[fineIndex*3+2]];
    let coarseStep=0,nearest=Infinity;
    for(let candidate=0;candidate<=meshResolution;candidate++){
     const point=coarseEdge[candidate];
     const distance=Math.hypot(direction[0]-point[0],direction[1]-point[1],direction[2]-point[2]);
     if(distance<nearest){nearest=distance;coarseStep=candidate;}
    }
    assert.ok(nearest<1e-6,'stitched fine mesh vertex must coincide with a coarse mesh edge vertex');
    const coarseIndex=edgeVertex(link.neighborEdge,coarseStep);
    const fineNormal=sampleNormal(finePage,fineMesh.textureCoordinates[fineIndex*2],fineMesh.textureCoordinates[fineIndex*2+1]);
    const coarseNormal=sampleNormal(coarsePage,coarseMesh.textureCoordinates[coarseIndex*2],coarseMesh.textureCoordinates[coarseIndex*2+1]);
    const dot=fineNormal[0]*coarseNormal[0]+fineNormal[1]*coarseNormal[1]+fineNormal[2]*coarseNormal[2];
    assert.ok(dot>0.999,'fine/coarse filtered seam normals must agree; tile='+state.tile.id.key+', edge='+link.edge+', neighbor='+neighbor.tile.id.key+', neighborEdge='+link.neighborEdge+', step='+step+', dot='+dot);
    checked++;
   }
  }
 }
 assert.ok(checked>0,'test must exercise real stitched fine/coarse LOD page boundaries');
});


test('WebGPU vertex UV sampling keeps displaced cross-face mesh edges continuous at a finer mesh resolution', async () => {
 const {buildGeodesicTileMesh}=await import('../src/rendering/geodesic/tile-mesh.ts');
 const roots=baseGeoTiles(),face=0,pageResolution=32,pageGutter=2,meshResolution=64;
 const pages=new Map<number,ReturnType<typeof generateSurfaceTile>>();
 const meshes=new Map<number,Awaited<ReturnType<typeof buildGeodesicTileMesh>>>();
 const pageFor=(faceIndex:number)=>{
  let page=pages.get(faceIndex);
  if(!page){page=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:roots[faceIndex].id,resolution:pageResolution,gutter:pageGutter,profile});pages.set(faceIndex,page);}
  return page;
 };
 const meshFor=async(faceIndex:number)=>{
  let mesh=meshes.get(faceIndex);
  if(!mesh){mesh=buildGeodesicTileMesh(roots[faceIndex],meshResolution,profile.meanRadiusM);meshes.set(faceIndex,mesh);}
  return mesh;
 };
 const edgeVertex=(edge:0|1|2,step:number):number=>{
  const row=edge===0?0:edge===1?step:meshResolution-step;
  const column=edge===0?step:edge===1?meshResolution-step:0;
  return row*(meshResolution+1)-row*(row-1)/2+column;
 };
 const shaderHeight=(page:ReturnType<typeof generateSurfaceTile>,uvX:number,uvY:number):number=>{
  const x=uvX*(pageResolution-1)+pageGutter,y=uvY*(pageResolution-1)+pageGutter;
  const x0=Math.floor(x),y0=Math.floor(y),x1=Math.min(x0+1,pageResolution+pageGutter*2-1),y1=Math.min(y0+1,pageResolution+pageGutter*2-1);
  const tx=x-x0,ty=y-y0,width=pageResolution+pageGutter*2;
  const a=page.height[y0*width+x0],b=page.height[y0*width+x1],c=page.height[y1*width+x0],d=page.height[y1*width+x1];
  return (a+(b-a)*tx)*(1-ty)+(c+(d-c)*tx)*ty;
 };
 for(let edge=0;edge<3;edge++){
  const link=ICOSAHEDRON_ADJACENCY[face].edges[edge as 0|1|2];
  const leftMesh=await meshFor(face),rightMesh=await meshFor(link.face);
  const leftPage=pageFor(face),rightPage=pageFor(link.face);
  for(let step=0;step<=meshResolution;step++){
   const matchingStep=link.reversed?meshResolution-step:step;
   const leftIndex=edgeVertex(edge as 0|1|2,step),rightIndex=edgeVertex(link.edge,matchingStep);
   const leftUvX=leftMesh.textureCoordinates[leftIndex*2],leftUvY=leftMesh.textureCoordinates[leftIndex*2+1];
   const rightUvX=rightMesh.textureCoordinates[rightIndex*2],rightUvY=rightMesh.textureCoordinates[rightIndex*2+1];
   const leftHeight=shaderHeight(leftPage,leftUvX,leftUvY),rightHeight=shaderHeight(rightPage,rightUvX,rightUvY);
   assert.ok(Math.abs(leftHeight-rightHeight)<1e-4,'vertex-shader bilinear height samples must match across every shared root-face edge');
   for(let axis=0;axis<3;axis++){
    const leftDirection=leftMesh.directions[leftIndex*3+axis],rightDirection=rightMesh.directions[rightIndex*3+axis];
    const leftPosition=leftDirection*(profile.meanRadiusM+leftHeight),rightPosition=rightDirection*(profile.meanRadiusM+rightHeight);
    assert.ok(Math.abs(leftPosition-rightPosition)<0.1,'height-displaced mesh positions must remain coincident across cross-face boundaries');
   }
  }
 }
});


test('height-displaced fine/coarse LOD edges keep filtered height error bounded',()=>{
 const roots=baseGeoTiles(),runtime=new GeodesicSurfaceRuntime('lod-height-continuity',{maxDepth:8,maxTiles:256});
 assert.equal(runtime.split(roots[0].id.key),true);
 const firstBoundary=runtime.neighborMap.links.find(link=>link.tile.id.face===roots[0].id.face&&link.tile.id.level===1&&link.neighbor.id.level===0);
 assert.ok(firstBoundary,'initial split must create a fine/coarse boundary');
 assert.equal(runtime.split(firstBoundary.tile.id.key),true,'nested split must create a balanced cross-face 2:1 boundary');
 const states=runtime.getTileStates(),stateByKey=new Map(states.map(state=>[state.tile.id.key,state]));
 const resolution=16,pageResolution=164,gutter=2,width=pageResolution+gutter*2,radiusM=profile.meanRadiusM;
 const pageCache=new Map<string,ReturnType<typeof generateSurfaceTile>>();
 const meshCache=new Map<string,ReturnType<typeof buildGeodesicTileMesh>>();
 const pageFor=(tile:typeof roots[number])=>{
  let page=pageCache.get(tile.id.key);
  if(!page){page=generateSurfaceTile({planetId:'earth',seed:profile.seed,tile:tile.id,resolution:pageResolution,gutter,profile});pageCache.set(tile.id.key,page);}
  return page;
 };
 const meshFor=(tile:typeof roots[number],mask:number)=>{
  const key=tile.id.key+':'+mask;
  let mesh=meshCache.get(key);
  if(!mesh){mesh=buildGeodesicTileMesh(tile,resolution,radiusM,mask);meshCache.set(key,mesh);}
  return mesh;
 };
 const edgeVertex=(edge:0|1|2,step:number)=>edge===0
  ?triangleGridVertexIndex(resolution,0,step)
  :edge===1?triangleGridVertexIndex(resolution,step,resolution-step)
  :triangleGridVertexIndex(resolution,resolution-step,0);
 const sampleShaderHeight=(page:ReturnType<typeof generateSurfaceTile>,uvX:number,uvY:number)=>{
  const x=uvX*(pageResolution-1)+gutter,y=uvY*(pageResolution-1)+gutter;
  const x0=Math.floor(x),y0=Math.floor(y),x1=Math.min(x0+1,width-1),y1=Math.min(y0+1,width-1);
  const tx=x-x0,ty=y-y0;
  const a=page.height[y0*width+x0],b=page.height[y0*width+x1],c=page.height[y1*width+x0],d=page.height[y1*width+x1];
  return (a+(b-a)*tx)*(1-ty)+(c+(d-c)*tx)*ty;
 };
 let checked=0;
 for(const state of states){
  for(const link of runtime.neighborMap.byTile.get(state.tile.id.key)??[]){
   const neighbor=stateByKey.get(link.neighbor.id.key);
   assert.ok(neighbor,'each fine/coarse edge must reference an active leaf');
   if(state.tile.id.level-neighbor.tile.id.level!==1)continue;
   const fineMesh=meshFor(state.tile,state.stitchMask),coarseMesh=meshFor(neighbor.tile,neighbor.stitchMask);
   const finePage=pageFor(state.tile),coarsePage=pageFor(neighbor.tile);
   const coarseEdge=Array.from({length:resolution+1},(_,step)=>{
    const index=edgeVertex(link.neighborEdge,step);
    return [coarseMesh.directions[index*3],coarseMesh.directions[index*3+1],coarseMesh.directions[index*3+2]] as const;
   });
   for(let step=0;step<=resolution;step+=2){
    const fineIndex=edgeVertex(link.edge,step);
    const direction=[fineMesh.directions[fineIndex*3],fineMesh.directions[fineIndex*3+1],fineMesh.directions[fineIndex*3+2]];
    let coarseStep=0,nearest=Infinity;
    for(let candidate=0;candidate<=resolution;candidate++){
     const point=coarseEdge[candidate];
     const distance=Math.hypot(direction[0]-point[0],direction[1]-point[1],direction[2]-point[2]);
     if(distance<nearest){nearest=distance;coarseStep=candidate;}
    }
    assert.ok(nearest<1e-6,'stitched fine vertex must coincide with a coarse edge vertex');
    const coarseIndex=edgeVertex(link.neighborEdge,coarseStep);
    const fineHeight=sampleShaderHeight(finePage,fineMesh.textureCoordinates[fineIndex*2],fineMesh.textureCoordinates[fineIndex*2+1]);
    const coarseHeight=sampleShaderHeight(coarsePage,coarseMesh.textureCoordinates[coarseIndex*2],coarseMesh.textureCoordinates[coarseIndex*2+1]);
    // Each LOD page has the same texel count but covers a different angular span.
    // Bilinear filtering therefore has a different sub-texel footprint even though
    // both pages sample the same canonical world-space height field. The
    // conservative bound includes the coarser page's larger texel footprint.
    assert.ok(Math.abs(fineHeight-coarseHeight)<12,'fine/coarse bilinear height error must stay below 12 m; delta='+Math.abs(fineHeight-coarseHeight));
    for(let axis=0;axis<3;axis++){
     const finePosition=direction[axis]*(radiusM+fineHeight);
     const coarsePosition=coarseEdge[coarseStep][axis]*(radiusM+coarseHeight);
     assert.ok(Math.abs(finePosition-coarsePosition)<12,'displaced fine/coarse boundary positions must stay within the filtered height error bound');
    }
    checked++;
   }
  }
 }
 assert.ok(checked>0,'test must exercise actual stitched fine/coarse LOD boundaries');
});
