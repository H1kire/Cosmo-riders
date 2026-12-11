import { stableSeed, fbm3, fbmPerlin3, ridged3, worley3, domainWarp3 } from './noise.ts';
import { applySurfacePalette } from './surface-catalog.ts';
import { mineralDepositStrength } from '../../planetary-simulation/solid-volume-generator.ts';

export type { SurfaceClass, SurfaceMaterial, SurfaceMineralFlags, SurfaceGenerationProfile } from './surface-types.ts';
import type { SurfaceClass, SurfaceMaterial, SurfaceGenerationProfile } from './surface-types.ts';
export interface SurfaceSample { height:number; albedo:[number,number,number]; roughness:number; material:SurfaceMaterial; }
export interface SurfaceBodyInput {
 id:string; massKg:number; meanRadiusM:number; surfaceSeed?:number|null;
 surface?:Partial<Omit<SurfaceGenerationProfile,'id'|'seed'|'gravityMS2'>> & {mineralComposition?:readonly string[]};
}
export interface SurfaceCubeMaps {
 resolution:number; heightResolution:number; roughnessResolution:number; normalResolution:number; seed:number; generationMs:number; albedo:Uint8Array; height:Uint8Array; roughness:Uint8Array; normal:Uint8Array;
}
export const MAX_SURFACE_MAP_RESOLUTION=2048;
export function resolveSurfaceMapResolution(resolution:number):number{
 if(!Number.isInteger(resolution)||resolution<8)throw new RangeError('Surface map resolution must be an integer of at least 8.');
 return Math.min(resolution,MAX_SURFACE_MAP_RESOLUTION);
}
const clamp=(v:number,a=0,b=1)=>Math.max(a,Math.min(b,v));
export function sedimentTransportFactor(runoff:number,wind:number,source:number,basin:number):number{
 return clamp((runoff*.65+wind*.35)*source*basin);
}
const smooth=(a:number,b:number,x:number)=>{const t=clamp((x-a)/(b-a));return t*t*(3-2*t);};
const KNOWN:Record<string,Partial<SurfaceGenerationProfile>>={
 earth:{class:'oceanic',temperatureK:288,pressurePa:101325,waterFraction:.71,iceFraction:.025,ironFraction:.32,silicateFraction:.62,metalFraction:.08,volatileFraction:.03,hydrocarbonFraction:0,sulfurFraction:.01,tectonicActivity:.8,volcanicActivity:.32,impactAge:.18,erosion:.78,rotationFactor:1,mineralComposition:['silicates','feldspar','quartz','iron-oxides','carbonates']},
 moon:{class:'airless-moon',temperatureK:220,pressurePa:0,waterFraction:.001,iceFraction:.025,ironFraction:.12,silicateFraction:.82,metalFraction:.04,volatileFraction:.005,hydrocarbonFraction:0,sulfurFraction:.002,tectonicActivity:.01,volcanicActivity:.02,impactAge:.92,erosion:0,rotationFactor:.07,mineralComposition:['plagioclase','pyroxene','olivine','ilmenite']},
 mars:{class:'desert',temperatureK:210,pressurePa:610,waterFraction:.015,iceFraction:.12,ironFraction:.28,silicateFraction:.67,metalFraction:.03,volatileFraction:.04,hydrocarbonFraction:0,sulfurFraction:.02,tectonicActivity:.08,volcanicActivity:.12,impactAge:.65,erosion:.14,rotationFactor:.24,mineralComposition:['basalt','hematite','magnetite','sulfates','perchlorates']},
 mercury:{class:'airless-moon',temperatureK:440,pressurePa:0,waterFraction:0,iceFraction:.01,ironFraction:.68,silicateFraction:.29,metalFraction:.22,volatileFraction:.005,hydrocarbonFraction:0,sulfurFraction:.01,tectonicActivity:.01,volcanicActivity:.01,impactAge:.85,erosion:0,rotationFactor:.04,mineralComposition:['silicates','iron','sulfides','graphite']},
 venus:{class:'dense-atmosphere',temperatureK:737,pressurePa:9.2e6,waterFraction:0,iceFraction:0,ironFraction:.3,silicateFraction:.68,metalFraction:.04,volatileFraction:.02,hydrocarbonFraction:0,sulfurFraction:.08,tectonicActivity:.24,volcanicActivity:.52,impactAge:.36,erosion:.3,rotationFactor:.01,mineralComposition:['basalt','ultramafic-rock','sulfur-compounds']},
 io:{class:'volcanic-moon',temperatureK:130,pressurePa:0,waterFraction:0,iceFraction:.0,ironFraction:.25,silicateFraction:.55,metalFraction:.03,volatileFraction:.08,hydrocarbonFraction:0,sulfurFraction:.42,tectonicActivity:.25,volcanicActivity:1,impactAge:.05,erosion:.02,rotationFactor:.41,mineralComposition:['sulfur','sulfur-dioxide-frost','silicates','basalt']},
 europa:{class:'icy-moon',temperatureK:102,pressurePa:0,waterFraction:.35,iceFraction:.8,ironFraction:.15,silicateFraction:.15,metalFraction:.02,volatileFraction:.12,hydrocarbonFraction:0,sulfurFraction:.02,tectonicActivity:.18,volcanicActivity:.02,impactAge:.3,erosion:.08,rotationFactor:.23,mineralComposition:['water-ice','hydrated-salts','silicates']},
 titan:{class:'dense-atmosphere',temperatureK:94,pressurePa:146000,waterFraction:.02,iceFraction:.7,ironFraction:.08,silicateFraction:.2,metalFraction:.01,volatileFraction:.2,hydrocarbonFraction:.32,sulfurFraction:.005,tectonicActivity:.12,volcanicActivity:.04,impactAge:.42,erosion:.55,rotationFactor:.09,mineralComposition:['water-ice','ammonia-ice','organic-tholins','methane','ethane']},
 jupiter:{class:'gas-giant',temperatureK:165,pressurePa:1e5,waterFraction:.08,iceFraction:0,ironFraction:0,silicateFraction:0,metalFraction:0,volatileFraction:.42,hydrocarbonFraction:.08,sulfurFraction:.02,tectonicActivity:0,volcanicActivity:0,impactAge:.1,erosion:.4,rotationFactor:1,mineralComposition:['molecular-hydrogen','helium','ammonia','ammonium-hydrosulfide','water-clouds']},
 saturn:{class:'gas-giant',temperatureK:134,pressurePa:1e5,waterFraction:.05,iceFraction:0,ironFraction:0,silicateFraction:0,metalFraction:0,volatileFraction:.38,hydrocarbonFraction:.12,sulfurFraction:.01,tectonicActivity:0,volcanicActivity:0,impactAge:.1,erosion:.4,rotationFactor:.92,mineralComposition:['molecular-hydrogen','helium','ammonia','phosphine','hydrocarbons']},
 uranus:{class:'ice-giant',temperatureK:76,pressurePa:1e5,waterFraction:.35,iceFraction:.5,ironFraction:0,silicateFraction:0,metalFraction:0,volatileFraction:.62,hydrocarbonFraction:.16,sulfurFraction:.005,tectonicActivity:0,volcanicActivity:0,impactAge:.1,erosion:.35,rotationFactor:.7,mineralComposition:['hydrogen','helium','methane','water','ammonia','hydrogen-sulfide']},
 neptune:{class:'ice-giant',temperatureK:72,pressurePa:1e5,waterFraction:.35,iceFraction:.5,ironFraction:0,silicateFraction:0,metalFraction:0,volatileFraction:.64,hydrocarbonFraction:.18,sulfurFraction:.008,tectonicActivity:0,volcanicActivity:0,impactAge:.1,erosion:.35,rotationFactor:.85,mineralComposition:['hydrogen','helium','methane','water','ammonia','hydrogen-sulfide']}
};
export function createSurfaceProfile(body:SurfaceBodyInput):SurfaceGenerationProfile {
 const seed=body.surfaceSeed??stableSeed(body.id),gravity=6.67430e-11*body.massKg/(body.meanRadiusM*body.meanRadiusM);
 const fallback:Partial<SurfaceGenerationProfile>={class:'rocky',temperatureK:gravity<2?160:260,pressurePa:0,waterFraction:.08,iceFraction:.08,ironFraction:.28,silicateFraction:.58,metalFraction:.05,volatileFraction:.04,hydrocarbonFraction:0,sulfurFraction:.01,tectonicActivity:.25,volcanicActivity:.18,impactAge:.48,erosion:.3,rotationFactor:.5,mineralComposition:['silicates','iron-oxides']};
 const inferred=pressureGuess(body,gravity);
 const base={...fallback,...inferred,...KNOWN[body.id.toLowerCase()],...body.surface};
 const fraction=(v:number,d:number)=>clamp(v??d);
 return {id:body.id,seed,meanRadiusM:body.meanRadiusM,class:base.class??'rocky',gravityMS2:gravity,temperatureK:base.temperatureK??260,pressurePa:base.pressurePa??0,
  waterFraction:fraction(base.waterFraction,.08),iceFraction:fraction(base.iceFraction,.08),ironFraction:fraction(base.ironFraction,.28),silicateFraction:fraction(base.silicateFraction,.58),
  metalFraction:fraction(base.metalFraction,.05),volatileFraction:fraction(base.volatileFraction,.04),hydrocarbonFraction:fraction(base.hydrocarbonFraction,0),sulfurFraction:fraction(base.sulfurFraction,.01),
  tectonicActivity:fraction(base.tectonicActivity,.25),volcanicActivity:fraction(base.volcanicActivity,.18),impactAge:fraction(base.impactAge,.48),erosion:fraction(base.erosion,.3),rotationFactor:fraction(base.rotationFactor,.5),
  mineralComposition:base.mineralComposition??['silicates','iron-oxides'],
  mineralFlags:{ironOxides:(base.mineralComposition??[]).some(name=>/hematite|magnetite|iron-oxide/i.test(name)),sulfides:(base.mineralComposition??[]).some(name=>/sulfur|sulfide|sulfate/i.test(name)),silicates:(base.mineralComposition??[]).some(name=>/silicate|basalt|plagioclase|pyroxene|olivine|feldspar|quartz/i.test(name)),organics:(base.mineralComposition??[]).some(name=>/organic|tholin|methane|ethane|hydrocarbon/i.test(name)),salts:(base.mineralComposition??[]).some(name=>/salt|chloride|carbonate/i.test(name)),carbon:(base.mineralComposition??[]).some(name=>/graphite|carbon/i.test(name))}};
}
function pressureGuess(body:SurfaceBodyInput,gravity:number):Partial<SurfaceGenerationProfile>{
 if(body.surface?.class)return {};
 const surface=body.surface??{},pressure=surface.pressurePa??0,temp=surface.temperatureK??(gravity<2?160:260);
 const density=body.massKg/(4*Math.PI*Math.pow(body.meanRadiusM,3)/3),earthRadii=body.meanRadiusM/6_371_000;
 const organicMinerals=(surface.mineralComposition??[]).some(name=>/organic|tholin|methane|ethane|hydrocarbon/i.test(name));
 if(pressure>1e6||((surface.hydrocarbonFraction??0)>.08||organicMinerals)&&pressure>=1e5&&temp>=90&&temp<=95)return {class:'dense-atmosphere'};
 if(earthRadii>=5.5&&density<2200)return {class:'gas-giant',temperatureK:surface.temperatureK??150,pressurePa:pressure||1e5,waterFraction:.08,iceFraction:0,ironFraction:0,silicateFraction:0,metalFraction:0,volatileFraction:.45,hydrocarbonFraction:.08,sulfurFraction:.02};
 if(earthRadii>=2.4&&earthRadii<5.5&&density<2600)return {class:'ice-giant',temperatureK:surface.temperatureK??80,pressurePa:pressure||1e5,waterFraction:.35,iceFraction:.5,ironFraction:0,silicateFraction:0,metalFraction:0,volatileFraction:.58,hydrocarbonFraction:.14,sulfurFraction:.005};
 if((surface.volcanicActivity??0)>.65)return {class:'volcanic'};
 if(temp<170&&(surface.iceFraction??.2)>.15)return {class:gravity<2?'icy-moon':'icy'};
 if(temp>=250&&temp<=350&&(surface.waterFraction??0)>.4&&pressure>=611)return {class:'oceanic'};
 if(temp>320&&(surface.waterFraction??0)<.1)return {class:'desert'};
 if(gravity<2)return {class:'airless-moon'};
 return {};
}
function atmosphereSample(x:number,y:number,z:number,p:SurfaceGenerationProfile):SurfaceSample{
 const latitude=y,seed=p.seed;
 const flow=domainWarp3(x*3.2,y*18,z*3.2,seed,.32);
 const broad=fbmPerlin3(flow[0]*2,flow[1],flow[2]*2,seed+211,6);
 const cloud=fbm3(x*14,y*36,z*14,seed+307,5);
 const turbulence=ridged3(x*11,y*22,z*11,seed+401,5);
 const rotation=clamp(p.rotationFactor),thermal=smooth(70,350,p.temperatureK);
 const bandFrequency=p.class==='ice-giant'?30+rotation*18:42+rotation*28;
 const bandWave=Math.sin((y*bandFrequency+broad*.11)*Math.PI*2);
 const belt=smooth(-.28,.38,bandWave+(broad-.5)*.55);
 const jet=fbmPerlin3(x*22,y*8,z*22,seed+503,4);
 const vortexField=worley3(x*5+jet*1.3,y*3,z*5,seed+601);
 const vortex=1-smooth(.12,.42,vortexField);
 const storm=smooth(.68,.94,cloud+turbulence*.22)*vortex;
 let base:[number,number,number];
 if(p.class==='gas-giant'){
  const warm=clamp((p.temperatureK-120)/65),pale=clamp(p.volatileFraction*.7+p.hydrocarbonFraction*.35);
  const dark:[number,number,number]=[.22+warm*.09,.105+warm*.035,.065+warm*.015];
  const light:[number,number,number]=[.69+pale*.13,.48+pale*.13,.29+pale*.1];
  base=dark.map((v,i)=>v+(light[i]-v)*belt) as [number,number,number];
  const stormTint=clamp(.45+rotation*.4+p.waterFraction*.3);
  base=[base[0]+storm*stormTint*.34,base[1]+storm*stormTint*.14,base[2]+storm*stormTint*.055];
  const haze=clamp(p.volatileFraction*.18+p.hydrocarbonFraction*.12);
  base=base.map((v,i)=>v*(1-haze*.16)+(i===0?.025:i===1?.018:.01)) as [number,number,number];
 }else if(p.class==='ice-giant'){
  const methane=clamp(p.hydrocarbonFraction*2.8),deepBlue=clamp((p.volatileFraction-.45)*2.2),dynamic=clamp(rotation*.8+(1-thermal)*.2);
  base=[
   .12+belt*.11+cloud*.055+deepBlue*.025,
   .34+belt*.2+cloud*.075-methane*.08,
   .49+belt*.23+cloud*.09+deepBlue*.13
  ];
  const stormContrast=storm*(.1+dynamic*.16);
  base=[base[0]+stormContrast*.55,base[1]+stormContrast*.8,base[2]+stormContrast];
  const haze=clamp(methane*.22+p.volatileFraction*.12);
  base=base.map((v,i)=>v*(1-haze*.12)+(i===0?.012:i===1?.025:.035)) as [number,number,number];
 }else{
  const methane=p.hydrocarbonFraction;
  base=[.25+belt*.32+cloud*.18+thermal*.08,.2+belt*.24+cloud*.13+thermal*.045,.12+belt*.12+cloud*.08+thermal*.025];
  base=[base[0]*(1-methane*.25),base[1]*(1-methane*.2),base[2]*(1-methane*.1)];
 }
 const polar=smooth(.72,.98,Math.abs(latitude));
 const haze=clamp(p.volatileFraction*.25+p.pressurePa/1e7*.15+thermal*.08);
 base=base.map((v,i)=>v*(1-haze*.12)+polar*(i===0?.12:.16)) as [number,number,number];
 return {height:0,albedo:applySurfacePalette(base,p,'cloud'),roughness:clamp(.72-cloud*.18,.35,.9),material:'cloud'};
}
export function sampleSurfaceHeight(direction:[number,number,number],profile:SurfaceGenerationProfile):number {
 const [x,y,z]=normalize(direction);
 if(profile.class==='gas-giant'||profile.class==='ice-giant')return 0;
 const seed=profile.seed;
 const broad=fbmPerlin3(x*2.6,y*2.6,z*2.6,seed+11,5);
 const regional=fbmPerlin3(x*8.5,y*8.5,z*8.5,seed+23,4);
 const detail=fbm3(x*27,y*27,z*27,seed+37,4);
 const warped=domainWarp3(x*5+regional*.8,y*5+regional*.35,z*5+regional*.8,seed+41,.42);
 const tectonic=ridged3(warped[0],warped[1],warped[2],seed+53,5)*profile.tectonicActivity;
 const volcanic=fbmPerlin3(x*12,y*12,z*12,seed+67,5)*profile.volcanicActivity;
 const impact=profile.impactAge;
 const craterCells=worley3(x*7.5,y*7.5,z*7.5,seed+79);
 const craterBasin=(1-smooth(.16,.52,craterCells))*impact;
 const craterRim=smooth(.16,.25,craterCells)*(1-smooth(.31,.48,craterCells))*impact;
 const gravityScale=clamp(1.15/Math.sqrt(Math.max(.12,profile.gravityMS2)),.5,1.65);
 const erosion=clamp(profile.erosion*(.65+Math.log10(1+profile.pressurePa)*.035));
 const latitude=Math.abs(y);
 let height=0;
 switch(profile.class){
  case 'airless-moon':
   height=(broad-.5)*.16+(regional-.5)*.12+ridged3(x*17,y*17,z*17,seed+91,5)*.13-craterBasin*.22+craterRim*.09;
   break;
  case 'oceanic': {
   const crust=fbmPerlin3(x*4,y*4,z*4,seed+101,4);
   const trench=ridged3(x*9+regional,y*9,z*9,seed+103,5)*profile.tectonicActivity;
   height=((crust-.5)*.075+(regional-.5)*.055+tectonic*.11-trench*.055+volcanic*.035)*(1-profile.waterFraction*.35);
   break;
  }
  case 'desert': {
   const duneWarp=domainWarp3(x*3+regional,y*11,z*3+regional,seed+113,.7);
   const dunes=ridged3(duneWarp[0]*5,duneWarp[1]*1.4,duneWarp[2]*5,seed+127,5);
   const yardang=ridged3(x*19+regional*2,y*5,z*19,seed+131,4);
   const wash=fbmPerlin3(x*23,y*23,z*23,seed+137,3);
   height=(broad-.5)*.08+(regional-.5)*.045+dunes*.105+yardang*.035-wash*erosion*.045;
   break;
  }
  case 'icy':
  case 'icy-moon': {
   const fracture=ridged3(x*13+regional*.8,y*13,z*13,seed+149,5);
   const plates=fbmPerlin3(x*4,y*4,z*4,seed+151,4);
   const ridge=smooth(.58,.84,fracture)*(1-profile.erosion*.6);
   const iceStrength=clamp(.65+profile.iceFraction*.4+profile.volatileFraction*.2,.65,1.15);
   height=((plates-.5)*.065+ridge*.095+tectonic*.055+volcanic*.025-craterBasin*impact*.045)*iceStrength;
   break;
  }
  case 'volcanic':
  case 'volcanic-moon': {
   const cones=worley3(x*8+regional,y*8,z*8,seed+163);
   const coneField=1-smooth(.08,.52,cones);
   const fissures=ridged3(x*24+regional,y*24,z*24,seed+167,4);
   const lavaPlain=fbmPerlin3(x*5,y*5,z*5,seed+173,4);
   height=(lavaPlain-.5)*.055+coneField*profile.volcanicActivity*.16+fissures*profile.tectonicActivity*.055+volcanic*.075;
   break;
  }
  case 'dense-atmosphere':
   if(profile.hydrocarbonFraction>.08||profile.mineralFlags.organics){
    const basin=fbmPerlin3(x*6,y*6,z*6,seed+181,4);
    const channels=ridged3(x*17,y*17,z*17,seed+191,4);
    height=(basin-.5)*.07+channels*.025-profile.erosion*.035;
   }else{
    const venusianPlains=fbmPerlin3(x*5,y*5,z*5,seed+197,5);
    const corona=worley3(x*6,y*6,z*6,seed+199);
    height=(venusianPlains-.5)*.09+(1-smooth(.08,.38,corona))*profile.volcanicActivity*.12+tectonic*.08-craterBasin*.025;
   }
   break;
  case 'rocky':
  default: {
   const mountains=ridged3(x*7+regional*.65,y*7+regional*.25,z*7+regional*.65,seed+211,6);
   const valleys=fbmPerlin3(x*16,y*16,z*16,seed+223,4);
   height=(broad-.5)*.13+(regional-.5)*.075+mountains*.16*profile.tectonicActivity+(tectonic*.12)+(volcanic*.045)-(valleys*erosion*.035)-craterBasin*.035+craterRim*.018;
   break;
  }
 }
 const frost=clamp(Math.max(profile.iceFraction,smooth(300,145,profile.temperatureK)*profile.volatileFraction));
 if(frost>.62&&profile.class!=='icy'&&profile.class!=='icy-moon')height+=(ridged3(x*48,y*48,z*48,seed+227,3)-.35)*frost*.025;
 const densityFactor=clamp(Math.sqrt(Math.max(.15,profile.gravityMS2)/9.81),.35,2.2);
 const silicateStrength=.78+profile.silicateFraction*.32;
 const metalDamping=1-profile.metalFraction*.18,ironDamping=1-profile.ironFraction*.06;
 const crustStrength=clamp(silicateStrength*metalDamping*ironDamping,.55,1.15);
 height*=gravityScale*(1-erosion*.48)*crustStrength/Math.sqrt(densityFactor);
 height+=(detail-.5)*.012;
 return clamp(height,-.45,.45);
}
function normalize(d:[number,number,number]):[number,number,number]{const m=Math.hypot(d[0],d[1],d[2])||1;return[d[0]/m,d[1]/m,d[2]/m];}
export function sampleSurface(direction:[number,number,number],profile:SurfaceGenerationProfile,includeHeight=true):SurfaceSample {
 const [x,y,z]=normalize(direction),seed=profile.seed;
 if(profile.class==='gas-giant'||profile.class==='ice-giant')return atmosphereSample(x,y,z,profile);
 const broad=fbm3(x*3.2,y*3.2,z*3.2,seed,5),regional=fbm3(x*13,y*13,z*13,seed+17,4);
 const mineral=fbm3(x*32,y*32,z*32,seed+131,4),fine=fbm3(x*72,y*72,z*72,seed+157,3);
 const cells=worley3(x*68,y*68,z*68,seed+47),craters=worley3(x*9,y*9,z*9,seed+71);
 const tectonic=ridged3(x*5+regional,y*5,z*5,seed+89,4)*profile.tectonicActivity;
 const lava=fbm3(x*11,y*11,z*11,seed+103,4)*profile.volcanicActivity;
 const latitude=Math.abs(y),polar=smooth(.78,.98,latitude),cold=smooth(300,145,profile.temperatureK);
 const liquidAllowed=profile.temperatureK>=273.15&&profile.temperatureK<=373.15&&profile.pressurePa>=611;
 const methaneLiquid=profile.temperatureK>=90&&profile.temperatureK<=95&&profile.pressurePa>=1e5;
 const liquid=liquidAllowed?profile.waterFraction:0;
 const ice=clamp(Math.max(profile.iceFraction,cold*profile.volatileFraction));
 const iron=profile.ironFraction,metal=profile.metalFraction,silicate=profile.silicateFraction;
 const craterRim=smooth(.18,.28,craters)*(1-smooth(.32,.5,craters))*profile.impactAge;
 let albedo:[number,number,number]=[.3,.28,.24],roughness=.88,material:SurfaceMaterial='silicate-rock';
 let height=includeHeight?sampleSurfaceHeight([x,y,z],profile):0;
 if(profile.class==='icy'||profile.class==='icy-moon'||(profile.class!=='dense-atmosphere'&&ice>.62)){
  const crack=smooth(.72,.91,cells)*(1-profile.erosion*.55);
  const salt=profile.volatileFraction*.12+(profile.mineralFlags.salts ? 0.05 : 0);
  albedo=[.52+polar*.25+salt-crack*.16,.67+polar*.22+salt-crack*.13,.76+polar*.18+salt-crack*.09];
  roughness=.3+profile.erosion*.25;material='water-ice';
 }else if(profile.class==='volcanic'||profile.class==='volcanic-moon'){
  const sulfur=clamp(profile.sulfurFraction+(profile.mineralFlags.sulfides ? 0.18 : 0));
  const sulfurField=fbm3(x*19,y*19,z*19,seed+311,4);
  const sulfurPatch=smooth(.35,.72,sulfurField)*sulfur;
  albedo=[.055+lava*.2+sulfurPatch*.55,.035+lava*.09+sulfurPatch*.34,.025+lava*.035+sulfurPatch*.08];
  material=sulfur>.18?'sulfur':'lava';roughness=.58;
 }else if(profile.class==='desert'){
  const ironOxide=clamp(iron*.75+mineral*.3+(profile.mineralFlags.ironOxides ? 0.18 : 0));
  const dune=fbm3(x*8+regional,y*8,z*8,seed+271,5);
  albedo=[.24+ironOxide*.34+dune*.16,.105+ironOxide*.12+dune*.1,.045+ironOxide*.06+dune*.07];
  material='iron-oxide';roughness=.91;
 }else if(profile.class==='dense-atmosphere'){
  if(profile.hydrocarbonFraction>.08||profile.mineralFlags.organics){
   const drainage=fbm3(x*15,y*15,z*15,seed+331,5),lake=methaneLiquid?smooth(.54,.68,drainage):0;
   albedo=[.24+drainage*.24,.16+drainage*.17,.07+drainage*.09];
   if(lake>.15){albedo=[.045,.035,.018];material='hydrocarbon';roughness=.12;}
   else {material='water-ice';roughness=.72;}
   height+=ridged3(x*18,y*18,z*18,seed+341,4)*.018;
  }else{
   const volcanicField=fbm3(x*12,y*12,z*12,seed+351,4);
   albedo=[.2+mineral*.16+volcanicField*.08,.16+mineral*.1,.12+mineral*.07];
   material='basalt';roughness=.86;
  }
 }else{
  const ironOxide=iron*.38+metal*.18+mineral*.22+(profile.mineralFlags.ironOxides ? 0.08 : 0);
  const silicateTone=silicate*.22*(profile.mineralFlags.silicates?1:.45);
  albedo=[.19+silicateTone+ironOxide*.28+fine*.09,.18+silicateTone*.72+ironOxide*.12+fine*.07,.16+silicateTone*.48+fine*.05];
  if(profile.mineralFlags.carbon)albedo=[albedo[0]*.92,albedo[1]*.94,albedo[2]*.98];
  albedo=[albedo[0]*(1-profile.erosion*.08),albedo[1]*(1-profile.erosion*.08),albedo[2]*(1-profile.erosion*.08)];
  if(liquid>.08&&broad<.48){albedo=[.012,.055,.12];material='water';roughness=.08;}
  if(ice>.08&&polar>.12){albedo=[.72,.81,.88];material='water-ice';roughness=.28;}
  if(lava>.58){albedo=[.12+lava*.22,.065+lava*.06,.035+lava*.025];material='lava';roughness=.55;}
  if(profile.class==='airless-moon'||profile.impactAge>.72){albedo=albedo.map(v=>v*(.76+craterRim*.3)) as [number,number,number];}
  if(profile.class==='rocky'&&profile.pressurePa>1e4){const weather=profile.erosion*.12;albedo=albedo.map(v=>v*(1-weather)) as [number,number,number];}
 }
 const sedimentHost=(profile.class==='rocky'||profile.class==='oceanic'||profile.class==='desert')
  &&profile.silicateFraction>.35&&profile.iceFraction<.45&&profile.volcanicActivity<.58;
 if(sedimentHost){
  const atmosphericWeathering=clamp(Math.log10(1+profile.pressurePa)/7);
  const runoff=clamp(profile.waterFraction*(1-profile.iceFraction*.8)*smooth(245,330,profile.temperatureK)*smooth(611,12000,profile.pressurePa));
  const wind=clamp(profile.erosion*(.25+atmosphericWeathering*.75)*(1-profile.iceFraction*.55));
  const lowland=1-smooth(.035,.24,Math.abs(height));
  // Match Rust's canonical world-space macro and regional fields exactly.
  const transportMacro=fbm3(x*3.1,y*3.1,z*3.1,seed,5);
  const transportRegional=fbm3(x*11,y*11,z*11,seed+31,4);
  const drainage=1-Math.abs(transportRegional-.5)*2;
  const basin=smooth(.38,.7,transportMacro)*(.3+.7*lowland)*(.28+.72*smooth(.48,.82,drainage));
  const source=clamp(profile.silicateFraction*.72+profile.ironFraction*.18+profile.volatileFraction*.1);
  const activity=clamp((profile.waterFraction*.48+atmosphericWeathering*.3+profile.erosion*.22)
   *clamp((profile.silicateFraction-.25)/.65));
  const alluvial=sedimentTransportFactor(runoff,wind,source,basin)*activity;
  if(alluvial>.035){
   const blend=clamp(alluvial*.34,0,.24);
   const sedimentTone:[number,number,number]=[.46+iron*.1,.34+profile.waterFraction*.035,.23+profile.volatileFraction*.035];
   albedo=albedo.map((v,i)=>v*(1-blend)+sedimentTone[i]*blend) as [number,number,number];
   height+=alluvial*.0022*(.65+lowland*.35);
   roughness=clamp(roughness+alluvial*.09-blend*.025);
   // Match Rust's protected material IDs when converting a strong deposit to sand.
   const protectedDeposit=['water','water-ice','metal-rich-rock','lava','sulfur','hydrocarbon','volatile-ice','vegetation','magma','obsidian'];
   if(alluvial>.16&&!protectedDeposit.includes(material))material='sand';
  }
 }
 const mineralContrast=clamp(profile.mineralComposition.length/8,.15,1);
 albedo=albedo.map(v=>clamp(v*(.92+mineralContrast*.12))) as [number,number,number];
 const deposit=fbm3(x*21,y*21,z*21,seed+907,4);
 // Sample the same seeded body-local XYZ deposit field used by the subsurface
 // generator. This makes exposed veins line up with the mineralized crust.
 const bodyRadiusM=profile.meanRadiusM??6_371_000;
 const mineralVein=mineralDepositStrength([x*bodyRadiusM,y*bodyRadiusM,z*bodyRadiusM],bodyRadiusM,seed);
 const frostType=profile.temperatureK<65?'nitrogen-ice':profile.temperatureK<110?(profile.hydrocarbonFraction>.08?'methane-ice':'ammonia-ice'):'dry-ice';
 if(profile.sulfurFraction>.12&&deposit>.68&&material==='sulfur')material='sulfur-dioxide-frost';
 else if(profile.hydrocarbonFraction>.12&&methaneLiquid&&deposit>.58&&material==='water-ice')material='hydrocarbon';
 else if(profile.mineralFlags.salts&&deposit>.72)material='salt-deposit';
 else if(profile.mineralFlags.carbon&&deposit>.78)material='carbon-graphite';
 else if(profile.iceFraction>.35&&profile.temperatureK<180&&deposit>.76)material=frostType;
 else if(profile.volcanicActivity>.72&&lava>.72)material='magma';
 else if(profile.volcanicActivity>.35&&lava>.58&&material==='lava')material='obsidian';
 else if(profile.tectonicActivity>.55&&cells>.78)material='fractured-crust';
 // Mineralized XYZ veins break through only on compatible solid terrain;
 // water, ice, liquid hydrocarbons and active lava keep their dominant material.
 if(mineralVein>.24&&!['water','water-ice','volatile-ice','hydrocarbon','lava','magma','cloud'].includes(material)){
  const veinStrength=clamp((mineralVein-.24)/.48);
  const mineralName=profile.mineralComposition.join(' ').toLowerCase();
  let veinMaterial:SurfaceMaterial='fractured-crust';
  let veinColor:[number,number,number]=[.58,.55,.48];
  if(/quartz|feldspar|silicate|plagioclase|pyroxene|olivine/.test(mineralName)){
   veinMaterial='crystal';veinColor=[.72,.76,.78];
  }
  if(/hematite|magnetite|iron-oxide|iron/.test(mineralName)){
   veinMaterial=profile.metalFraction>.12?'metallic-crust':'iron-oxide';
   veinColor=profile.metalFraction>.12?[.48,.49,.47]:[.62,.27,.13];
  }
  if(/sulfur|sulfide|sulfate/.test(mineralName)){
   veinMaterial='sulfur';veinColor=[.76,.59,.16];
  }
  const blend=clamp(veinStrength*.78,0,.68);
  albedo=albedo.map((value,index)=>value*(1-blend)+veinColor[index]*blend) as [number,number,number];
  roughness=clamp(roughness*(1-blend)+.34*blend,.12,.96);
  height+=veinStrength*.0018;
  material=veinMaterial;
 }
 albedo=applySurfacePalette(albedo,profile,material);
 height=clamp(height,-.45,.45);
 return {height,albedo,roughness,material};
}
export const SURFACE_GENERATION_VERSION='4.3.0';
export function surfaceProfileKey(profile:SurfaceGenerationProfile):string{const {id: _bodyId,...generationProfile}=profile;const fingerprint=JSON.stringify(generationProfile);return SURFACE_GENERATION_VERSION+':'+stableSeed(fingerprint).toString(16)+':'+fingerprint;}
export function surfaceResolutionForProjectedRadius(projectedRadius:number,surfaceClass:SurfaceClass='rocky'):number {
 if(!Number.isFinite(projectedRadius)||projectedRadius<0)throw new RangeError('Projected radius must be finite and non-negative.');
 const giant=surfaceClass==='gas-giant'||surfaceClass==='ice-giant';
 const px=projectedRadius*(giant?.85:1);
 return px>560?2048:px>280?1024:px>120?512:px>36?256:px>12?128:64;
}
const FACE_DIRECTIONS=[
 (u:number,v:number):[number,number,number]=>[1,-v,-u],(u:number,v:number):[number,number,number]=>[-1,-v,u],
 (u:number,v:number):[number,number,number]=>[u,1,v],(u:number,v:number):[number,number,number]=>[u,-1,-v],
 (u:number,v:number):[number,number,number]=>[u,-v,1],(u:number,v:number):[number,number,number]=>[-u,-v,-1]
];
export function cubeFaceDirection(face:number,u:number,v:number):[number,number,number]{
 if(!Number.isInteger(face)||face<0||face>=6)throw new RangeError('Cube face index must be in [0, 5].');
 return normalize(FACE_DIRECTIONS[face](u,v));
}
type CubeChannelSampler=(direction:[number,number,number],u:number,v:number,face:number)=>number[];
async function generateCubeChannel(resolution:number,components:number,sampler:CubeChannelSampler,yieldFace?:()=>Promise<void>):Promise<Uint8Array>{
 const output=new Uint8Array(6*resolution*resolution*components);
 for(let face=0;face<6;face++){
  for(let y=0;y<resolution;y++){
   const v=y/(resolution-1)*2-1;
   for(let x=0;x<resolution;x++){
    const u=x/(resolution-1)*2-1,values=sampler(cubeFaceDirection(face,u,v),u,v,face);
    const index=(face*resolution*resolution+y*resolution+x)*components;
    for(let channel=0;channel<components;channel++)output[index+channel]=Math.round(clamp(values[channel]??0)*255);
   }
   if(yieldFace&&(y&7)===7)await yieldFace();
  }
 }
 return output;
}
export async function generateSurfaceCubeMaps(profile:SurfaceGenerationProfile,resolution=128,yieldFace?:()=>Promise<void>):Promise<SurfaceCubeMaps>{
 resolution=resolveSurfaceMapResolution(resolution);
 const generationStarted=performance.now();
 // Высокочастотная цветовая карта получает полный LOD; геометрические и scalar-карты ограничены независимо.
 const heightResolution=Math.min(resolution,512),roughnessResolution=Math.min(resolution,512),normalResolution=Math.min(resolution,1024);
 const gas=profile.class==='gas-giant'||profile.class==='ice-giant';
 const albedo=await generateCubeChannel(resolution,4,direction=>{
  const sample=sampleSurface(direction,profile,false);return [sample.albedo[0],sample.albedo[1],sample.albedo[2],1];
 },yieldFace);
 const height=await generateCubeChannel(heightResolution,1,direction=>[sampleSurfaceHeight(direction,profile)+.5],yieldFace);
 const roughness=await generateCubeChannel(roughnessResolution,1,direction=>{
  if(gas)return [0.62];
  const seed=profile.seed,[x,y,z]=normalize(direction);
  const variation=fbm3(x*17,y*17,z*17,seed+401,3)*0.08;
  const base=profile.class==='icy'||profile.class==='icy-moon'?0.42:profile.class==='volcanic'||profile.class==='volcanic-moon'?0.58:profile.class==='desert'?0.91:profile.class==='dense-atmosphere'?0.76:0.82;
  return [clamp(base+variation,0.06,0.98)];
 },yieldFace);
 const normal=await generateCubeChannel(normalResolution,3,direction=>{
  if(gas)return [direction[0]*.5+.5,direction[1]*.5+.5,direction[2]*.5+.5];
  const eps=1/normalResolution;
  const up:[number,number,number]=Math.abs(direction[1])<.9?[0,1,0]:[1,0,0];
  const cross=(a:[number,number,number],b:[number,number,number]):[number,number,number]=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
  const tangent=normalize(cross(direction,up)),bitangent=cross(direction,tangent);
  const offset=(axis:[number,number,number],sign:number)=>normalize([direction[0]+axis[0]*eps*sign,direction[1]+axis[1]*eps*sign,direction[2]+axis[2]*eps*sign]);
  const du=(sampleSurfaceHeight(offset(tangent,1),profile)-sampleSurfaceHeight(offset(tangent,-1),profile))/(2*eps);
  const dv=(sampleSurfaceHeight(offset(bitangent,1),profile)-sampleSurfaceHeight(offset(bitangent,-1),profile))/(2*eps);
  const n=normalize([direction[0]-tangent[0]*du*.045-bitangent[0]*dv*.045,direction[1]-tangent[1]*du*.045-bitangent[1]*dv*.045,direction[2]-tangent[2]*du*.045-bitangent[2]*dv*.045]);
  return [n[0]*.5+.5,n[1]*.5+.5,n[2]*.5+.5];
 },yieldFace);
 return {resolution,heightResolution,roughnessResolution,normalResolution,seed:profile.seed,generationMs:performance.now()-generationStarted,albedo,height,roughness,normal};
}
