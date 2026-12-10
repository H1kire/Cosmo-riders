import { barycentricDirection, resolveGeoTile, type GeoTile, type GeoTileId, type Vec3 } from './icosphere.ts';
import { createSurfaceGeometryModel, surfaceHeightToMeters } from './surface-geometry.ts';

export type { SurfaceProfile, SurfaceKind } from './surface-profile-types.ts';
import type { SurfaceProfile } from './surface-profile-types.ts';
export interface SurfaceTileRequest { readonly planetId:string; readonly seed:number; readonly tile:GeoTileId; readonly resolution:number; readonly gutter?:number; readonly profile:SurfaceProfile; }
export interface SurfaceTileData {
 readonly key:string; readonly resolution:number; readonly gutter:number;
 readonly albedo:Uint8Array; readonly normal:Uint8Array; readonly height:Float32Array;
 readonly roughness:Uint8Array; readonly materialId:Uint8Array; readonly generationMs:number;
}
const clamp=(x:number,a=0,b=1)=>Math.max(a,Math.min(b,x));

/** Відображає квадратну сторінку на трикутник із лінійною параметризацією всіх трьох ребер.
 * Три ребра трикутника відповідають нижньому, лівому та правому ребрам сторінки.
 * Це гарантує однакові координати семплювання на спільному ребрі сусідніх геодезичних граней.
 */
export function squareToTriangleBarycentric(x:number,y:number):readonly [number,number]{
 return [x*(1-y),y];
}

/** Обернене відображення барицентричної точки всередині трикутника у UV сторінки. */
export function triangleToSquareUv(u:number,v:number):readonly [number,number]{
 const remaining=1-v;
 return [Math.abs(remaining)>1e-12?u/remaining:.5,v];
}

/** Сэмпл сторінки розміщується в тих самих вузлах, які vertex shader використовує для displacement. */
export function surfacePageSampleDirection(tile:GeoTile,col:number,row:number,resolution:number):Vec3{
 if(!Number.isInteger(col)||!Number.isInteger(row))throw new RangeError('Surface page sample coordinates must be integers.');
 if(!Number.isInteger(resolution)||resolution<2)throw new RangeError('Surface page resolution must be at least two.');
 const pageX=col/(resolution-1),pageY=row/(resolution-1);
 const [u,v]=squareToTriangleBarycentric(pageX,pageY);
 return barycentricDirection(tile.triangle,u,v);
}
const smooth=(a:number,b:number,x:number)=>{const t=clamp((x-a)/(b-a));return t*t*(3-2*t);};
function hash(x:number,y:number,z:number,seed:number):number{
 let h=(Math.imul(x|0,374761393)+Math.imul(y|0,668265263)+Math.imul(z|0,2147483647)+Math.imul(seed|0,1274126177))|0;
 h=Math.imul(h^(h>>>13),1274126177);h^=h>>>16;return(h>>>0)/4294967295;
}
function valueNoise(p:Vec3,seed:number):number{
 const ix=Math.floor(p[0]),iy=Math.floor(p[1]),iz=Math.floor(p[2]);
 const fx=p[0]-ix,fy=p[1]-iy,fz=p[2]-iz;
 const sx=fx*fx*(3-2*fx),sy=fy*fy*(3-2*fy),sz=fz*fz*(3-2*fz);
 const a=hash(ix,iy,iz,seed),b=hash(ix+1,iy,iz,seed),c=hash(ix,iy+1,iz,seed),d=hash(ix+1,iy+1,iz,seed);
 const e=hash(ix,iy,iz+1,seed),f=hash(ix+1,iy,iz+1,seed),g=hash(ix,iy+1,iz+1,seed),h=hash(ix+1,iy+1,iz+1,seed);
 const low=(a+(b-a)*sx)+((c+(d-c)*sx)-(a+(b-a)*sx))*sy;
 const high=(e+(f-e)*sx)+((g+(h-g)*sx)-(e+(f-e)*sx))*sy;
 return low+(high-low)*sz;
}
function fbm(p:Vec3,seed:number,octaves:number):number{
 let sum=0,amp=.5,norm=0,q:[number,number,number]=[...p];
 for(let i=0;i<octaves;i++){sum+=valueNoise(q,seed+i*101)*amp;norm+=amp;q=[q[0]*2.03+17.1,q[1]*2.03+9.2,q[2]*2.03+13.7];amp*=.5;}
 return sum/norm;
}

/** Adds coherent colour structure at macro, regional, mineral, grain and fine-speck scales.
 * Every layer is sampled in body-space direction, so adjacent geodesic pages share identical fields.
 */
function enrichTerrainDetail(input:[number,number,number],d:Vec3,p:SurfaceProfile,material:number):[number,number,number]{
 const seed=p.seed>>>0;
 const macro=fbm([d[0]*3.6,d[1]*3.6,d[2]*3.6],seed+2003,4);
 const regional=fbm([d[0]*17,d[1]*17,d[2]*17],seed+2011,4);
 const mineral=fbm([d[0]*41,d[1]*41,d[2]*41],seed+2027,3);
 const grain=fbm([d[0]*103,d[1]*103,d[2]*103],seed+2039,3);
 const speck=fbm([d[0]*211,d[1]*211,d[2]*211],seed+2053,2);
 const striation=1-Math.abs(fbm([d[0]*34,d[1]*34,d[2]*34],seed+2063,4)-.5)*2;
 const broad=(macro-.5)*.24+(regional-.5)*.18;
 const fine=(mineral-.5)*.14+(grain-.5)*.07+(speck-.5)*.035;
 const contrast=1+broad+fine;
 const tint=(striation-.5)*.035;
 const accent:Vec3=material===2||material===6?[.012,.006,-.004]
  :material===3||material===9?[-.003,.004,.015]
  :material===4?[.012,.016,.026]
  :material===5||material===11||material===18||material===20?[.02,.008,-.006]
  :material===14?[.018,.01,-.004]:[.004,.003,.002];
 return[
  clamp(input[0]*contrast+tint*.7+(regional-.5)*.012+accent[0]*fine*4),
  clamp(input[1]*contrast-tint*.12+(grain-.5)*.012+accent[1]*fine*4),
  clamp(input[2]*contrast-tint*.5+(mineral-.5)*.012+accent[2]*fine*4)
 ];
}

/** Shared seeded palette transform mirrored by the active Rust/WASM tile generator. */
function enrichPalette(input:[number,number,number],d:Vec3,p:SurfaceProfile,material:number):[number,number,number]{
 const seed=p.seed>>>0,palette=hash((seed|0)+17,31,73,seed);
 const regional=fbm([d[0]*2.7,d[1]*2.7,d[2]*2.7],seed+1709,3);
 const detail=fbm([d[0]*13,d[1]*13,d[2]*13],seed+1741,3);
 const shift:Vec3=palette<.2?[.085,.018,-.035]
  :palette<.4?[.07,.035,-.045]
  :palette<.6?[.012,.022,.018]
  :palette<.8?[-.035,.018,.085]
  :[.045,-.025,.085];
 const saturation=1.16+palette*.2,luma=input[0]*.2126+input[1]*.7152+input[2]*.0722;
 let color:[number,number,number]=[0,1,2].map(i=>luma+(input[i]-luma)*saturation+shift[i]*(.35+regional*.65)) as [number,number,number];
 if(material===2||material===6){color[0]+=.025+detail*.035;color[1]+=detail*.018;}
 else if(material===3||material===9){color[2]+=.025+regional*.035;}
 else if(material===4){color[1]+=.018;color[2]+=.035;}
 else if(material===5){color[0]+=.035;color[1]+=.012;}
 else if(material===7){color[0]+=.025;color[1]+=.018;}
 else if(material===10){color[1]+=.012;color[2]+=.025;}
 else if(material===11){color[0]+=.075+detail*.035;color[1]+=.045+detail*.025;color[2]-=.025;}
 else if(material===12){color[0]-=.035;color[1]-=.015;color[2]+=.012;}
 else if(material===13){color[1]+=.035+detail*.02;color[2]+=.075+regional*.025;}
 else if(material===14){color[0]+=.075+detail*.025;color[1]+=.018;color[2]-=.018;}
 else if(material===15){color[0]-=.005;color[1]+=.045+detail*.02;color[2]+=.075+regional*.02;}
 else if(material===16){color[0]-=.025;color[1]-=.018;color[2]-=.012;}
 else if(material===17){color[0]-=.018;color[1]+=.045+detail*.02;color[2]-=.012;}
 else if(material===18){color[0]+=.085+detail*.025;color[1]+=.025;color[2]-=.025;}
 else if(material===19){color[0]-=.055;color[1]-=.05;color[2]-=.04;}
 else if(material===20){color[0]+=.018;color[1]+=.006;color[2]-=.008;}
 else if(material===21){color[0]+=.045+detail*.025;color[1]+=.055+detail*.025;color[2]+=.075+regional*.025;} // quartz silica
 else if(material===22){color[0]+=.085+detail*.035;color[1]+=.035+detail*.018;color[2]-=.018;} // iron oxide
 else if(material===23){color[0]+=.035+detail*.02;color[1]+=.045+detail*.02;color[2]+=.055+regional*.025;} // sulfide mineral
 else if(material===24){color[0]+=.095+detail*.025;color[1]+=.075+detail*.02;color[2]+=.035+regional*.018;} // carbonate limestone
 else if(material===25){color[0]+=.105+detail*.02;color[1]+=.095+regional*.018;color[2]+=.065+detail*.012;} // sulfate evaporite
 else if(material===26){color[0]+=.12+detail*.018;color[1]+=.13+regional*.02;color[2]+=.15+detail*.025;} // mixed salt crust
 return color.map(value=>clamp(value)) as [number,number,number];
}
function terrainVariation(d:Vec3,p:SurfaceProfile,seed:number,baseHeight:number):{height:number;rough:number;mask:number}{
 const macro=fbm([d[0]*2.1,d[1]*2.1,d[2]*2.1],seed+1801,4);
 const regional=fbm([d[0]*6.8,d[1]*6.8,d[2]*6.8],seed+1811,4);
 const ridges=1-Math.abs(fbm([d[0]*12,d[1]*12,d[2]*12],seed+1823,4)*2-1);
 const fine=fbm([d[0]*31,d[1]*31,d[2]*31],seed+1831,3);
 const cells=fbm([d[0]*8.5,d[1]*8.5,d[2]*8.5],seed+1847,4);
 const crater=1-smooth(.27,.53,cells),rim=smooth(.43,.66,cells)*(1-smooth(.72,.9,cells));
 const giantField=fbm([d[0]*1.35,d[1]*1.35,d[2]*1.35],seed+1861,5);
 const giantEvent=smooth(.62,.91,hash(37,41,43,seed));
 const giantBasin=(1-smooth(.34,.56,giantField))*giantEvent*p.age;
 const dunes=fbm([d[0]*42,d[1]*10,d[2]*42],seed+1877,3);
 const cracks=1-Math.abs(fbm([d[0]*27,d[1]*27,d[2]*27],seed+1889,4)-.5)*2;
 const activity=clamp(p.tectonicActivity),volcanic=clamp(p.volcanicActivity);
 const relief=(macro-.5)*.035+(regional-.5)*.025+ridges*activity*.045-crater*p.age*.055+rim*p.age*.022
  -giantBasin*.075+giantBasin*rim*.035+(dunes-.5)*.018+cracks*activity*.012+fine*.006
  +volcanic*(1-smooth(.55,.82,regional))*.035;
 return{height:baseHeight+relief*.4,rough:clamp((dunes-.5)*.16+(cracks-.5)*.12+.5),mask:clamp(crater*.42+giantBasin*.35+volcanic*.23)};
}

interface Plate { direction:Vec3; oceanic:boolean; elevation:number; }
function plates(seed:number,profile:SurfaceProfile):Plate[]{
 const count=10+Math.round(profile.tectonicActivity*10),out:Plate[]=[];
 for(let i=0;i<count;i++){
  const y=1-2*(i+.5)/count,angle=i*2.399963229728653+hash(i,3,7,seed)*.7,r=Math.sqrt(1-y*y);
  out.push({direction:[Math.cos(angle)*r,y,Math.sin(angle)*r],oceanic:hash(i,11,5,seed)<clamp(.55-profile.silicateFraction*.2),elevation:(hash(i,19,13,seed)-.5)*.12});
 }
 return out;
}
/** Material-specific micro-relief derived only from fields already sampled by geologicalSample. */
function materialRelief(material:number,province:number,detail:number,frost:number,volcanic:number,micro:number):number{
 switch(material){
  case 11:return(province-.5)*.010+(detail-.5)*.003; // sulfur crust
  case 12:return(detail-.5)*.009+(micro-.5)*.003; // hydrocarbon dune grains
  case 13:return(frost-.5)*.012+(detail-.5)*.004; // fractured water ice
  case 14:return(province-.5)*.010+(detail-.5)*.005; // iron-rich crust
  case 15:return(frost-.5)*.009+(micro-.5)*.003; // volatile frost crust
  case 16:return(detail-.5)*.014+(micro-.5)*.005; // granular impact regolith
  case 17:return(province-.5)*.006+(micro-.5)*.003; // dense vegetation mat
  case 18:return(volcanic-.5)*.016+(micro-.5)*.003; // molten flow ridges
  case 19:return(volcanic-.5)*.004+(micro-.5)*.002; // smooth glassy obsidian
  case 20:return(volcanic-.5)*.014+(detail-.5)*.008+(micro-.5)*.004; // fractured cooled basalt crust
  case 21:return(detail-.5)*.003+(micro-.5)*.001; // hydrothermal quartz silica
  case 22:return(province-.5)*.012+(detail-.5)*.006; // hydrothermal iron oxide
  case 23:return(detail-.5)*.011+(micro-.5)*.002; // hydrothermal sulfide fracture relief
  case 24:return(province-.5)*.007+(detail-.5)*.004+(micro-.5)*.0015; // layered carbonate beds
  case 25:return(province-.5)*.004+(detail-.5)*.003+(micro-.5)*.001; // sulfate crust plates
  case 26:return(province-.5)*.002+(detail-.5)*.002+(micro-.5)*.001; // salt-pan crust polygons
  default:return 0;
 }
}

/** Material-specific micro-roughness reuses existing geological fields; direction-space inputs keep seams stable. */
function materialRoughness(material:number,base:number,detail:number,frost:number,volcanic:number):number{
 let target:number|undefined,variation=0;
 switch(material){
  case 11:target=.78;variation=(detail-.5)*.12;break; // sulfur deposits
  case 12:target=.2;variation=(detail-.5)*.08;break; // hydrocarbon-rich surface
  case 13:target=.16;variation=(frost-.5)*.08;break; // water ice
  case 14:target=.86;variation=(detail-.5)*.06;break; // iron oxide crust
  case 15:target=.12;variation=(frost-.5)*.06;break; // volatile frost
  case 16:target=.94;variation=(detail-.5)*.08;break; // impact-broken regolith
  case 17:target=.82;variation=(detail-.5)*.1;break; // vegetation cover
  case 18:target=.28;variation=(volcanic-.5)*.1;break; // molten lava
  case 19:target=.12;variation=(detail-.5)*.025;break; // glassy obsidian
  case 20:target=.80;variation=(detail-.5)*.14+(volcanic-.5)*.04;break; // fractured cooled basalt
  case 21:target=.18;variation=(detail-.5)*.035;break; // silica-rich quartz veins
  case 22:target=.72;variation=(detail-.5)*.09;break; // iron oxide crust
  case 23:target=.88;variation=(detail-.5)*.08;break; // sulfide mineral crust
  case 24:target=.62;variation=(detail-.5)*.07;break; // weathered carbonate limestone
  case 25:target=.78;variation=(detail-.5)*.06;break; // granular sulfate evaporite
  case 26:target=.42;variation=(detail-.5)*.055;break; // compact mixed salt crust
  default:return base;
 }
 return clamp(base*.35+target*.65+variation);
}

/** Directional ridges are derived from a seeded world-space axis, never tile UVs or extra noise samples. */
function materialDirectionalRelief(d:Vec3,seed:number,material:number):number{
 let frequency=0,amplitude=0,mode=0;
 switch(material){
  case 12:frequency=18;amplitude=.006;mode=1;break; // hydrocarbon dune ridges
  case 13:frequency=13;amplitude=.008;mode=2;break; // long ice fracture troughs
  case 15:frequency=20;amplitude=.004;mode=1;break; // volatile frost bands
  case 18:frequency=11;amplitude=.007;mode=1;break; // lava-flow bands
  case 19:frequency=0;amplitude=0;mode=0;break; // smooth obsidian surface
  case 20:frequency=16;amplitude=.006;mode=3;break; // aligned basalt ridges
  case 21:frequency=0;amplitude=0;mode=0;break; // compact quartz veins
  case 22:frequency=12;amplitude=.003;mode=2;break; // iron alteration bands
  case 23:frequency=19;amplitude=.004;mode=3;break; // sulfide fracture bands
  case 24:frequency=14;amplitude=.003;mode=2;break; // carbonate bedding and solution grooves
  case 25:frequency=11;amplitude=.0025;mode=2;break; // sulfate crust plates and shrinkage cracks
  case 26:frequency=17;amplitude=.0018;mode=3;break; // compact salt-pan polygons
  default:return 0;
 }
 const axisSeed=(seed+material*37)|0;
 const raw:[number,number,number]=[
  hash(0,0,0,axisSeed)*2-1,hash(1,0,0,axisSeed)*2-1,hash(0,1,0,axisSeed)*2-1
 ];
 const length=Math.hypot(raw[0],raw[1],raw[2]);
 const axis:[number,number,number]=length>1e-9?[raw[0]/length,raw[1]/length,raw[2]/length]:[0,1,0];
 const phase=hash(3,5,7,axisSeed)*Math.PI*2;
 const wave=Math.sin((d[0]*axis[0]+d[1]*axis[1]+d[2]*axis[2])*frequency*Math.PI+phase);
 if(mode===2){const ridge=smooth(.82,.98,1-Math.abs(wave));return(.12-ridge)*amplitude;}
 if(mode===3){const ridge=smooth(.78,.97,1-Math.abs(wave));return(ridge-.1)*amplitude;}
 return wave*amplitude;
}

// Secondary alteration changes carbonate, iron-rich and sulfide-rich surface deposits.
function mineralWeatheringFactor(waterExposure:number,atmosphericWeathering:number,windActivity:number,iceFraction:number):number{
 const moisture=clamp(waterExposure*.65+atmosphericWeathering*.35);
 const exposure=clamp((1-iceFraction*.75)*(.35+atmosphericWeathering*.35+windActivity*.30));
 return clamp(moisture*exposure);
}

// Evaporite crusts dissolve under residual liquid water and abrade under wind exposure.
function evaporiteRetentionFactor(wetExposure:number,windActivity:number,iceFraction:number):number{
 const ice=clamp(iceFraction);
 const wetDissolution=clamp(wetExposure*(1-ice*.7));
 const aeolianAbrasion=clamp(windActivity*(1-ice*.55));
 return clamp(1-wetDissolution*.48-aeolianAbrasion*.58,.18,1);
}

// Bounded secondary precipitation from transported weathering products.
function secondaryPrecipitationFactor(weathering:number,environmentalWindow:number,source:number,lens:number,transport:number):number{
 return clamp(weathering*environmentalWindow*source*lens*(.35+.65*transport));
}

/** Seeded volcanic edifice with a summit caldera and raised collapse rim; no extra noise sampling. */
function volcanicEdificeRelief(d:Vec3,seed:number):{relief:number;caldera:number;rim:number;flank:number}{
 const axisSeed=(seed+2029)>>>0,y=hash(0,0,0,axisSeed)*1.4-.7,angle=hash(1,0,0,axisSeed)*Math.PI*2;
 const radial=Math.sqrt(1-y*y),axis:Vec3=[Math.cos(angle)*radial,y,Math.sin(angle)*radial];
 const distance=Math.sqrt(Math.max(0,2-2*(d[0]*axis[0]+d[1]*axis[1]+d[2]*axis[2])));
 const normalized=distance/.24,flank=Math.pow(Math.max(0,1-normalized),1.4);
 const caldera=1-smooth(.015,.09,normalized),rim=smooth(.045,.075,normalized)*(1-smooth(.10,.14,normalized));
 return{relief:flank*.055-caldera*.018+rim*.012,caldera,rim,flank};
}

/** Seeded impact crater with terraced walls, central uplift, raised rim and ejecta blanket; hash-only geometry. */
function impactCraterRelief(d:Vec3,seed:number):{basin:number;terrace:number;rim:number;ejecta:number;centralPeak:number}{
 const axisSeed=(seed+2053)>>>0,y=hash(0,0,0,axisSeed)*1.3-.65,angle=hash(1,0,0,axisSeed)*Math.PI*2;
 const radial=Math.sqrt(1-y*y),axis:Vec3=[Math.cos(angle)*radial,y,Math.sin(angle)*radial];
 const distance=Math.sqrt(Math.max(0,2-2*(d[0]*axis[0]+d[1]*axis[1]+d[2]*axis[2])));
 const radius=.12+hash(2,0,0,axisSeed)*.08,normalized=distance/radius;
 const basin=1-smooth(.52,.96,normalized),terrace=smooth(.55,.66,normalized)*(1-smooth(.80,.92,normalized));
 const rim=smooth(.88,.96,normalized)*(1-smooth(1.03,1.14,normalized));
 const ejecta=smooth(1.02,1.18,normalized)*(1-smooth(1.75,2.35,normalized));
 const centralPeak=1-smooth(0,.18,normalized);
 return{basin,terrace,rim,ejecta,centralPeak};
}

function geologicalSample(d:Vec3,p:SurfaceProfile,plateSet:Plate[]):{color:[number,number,number];height:number;rough:number;material:number}{
 const seed=p.seed,macro=fbm([d[0]*3.1,d[1]*3.1,d[2]*3.1],seed,5),regional=fbm([d[0]*11,d[1]*11,d[2]*11],seed+31,4);
 let nearest=2,second=2,first:Plate|undefined;
 for(const plate of plateSet){const q=1-(d[0]*plate.direction[0]+d[1]*plate.direction[1]+d[2]*plate.direction[2]);if(q<nearest){second=nearest;nearest=q;first=plate;}else if(q<second)second=q;}
 const boundary=1-smooth(.006,.055,second-nearest),plate=first!;
 const ioLikeVolcanism=p.volcanicActivity>.85&&p.sulfurFraction>.25;
 let lavaFlow=0,lavaFlowEdge=0;
 const volcanicFrequency=ioLikeVolcanism?9:19;
 const volcanic=fbm([d[0]*volcanicFrequency,d[1]*volcanicFrequency,d[2]*volcanicFrequency],seed+71,4)*p.volcanicActivity;
 const latitude=Math.abs(d[1]);
 const coldRetention=1-smooth(235,360,p.temperatureK);
 const volatileRetention=1-smooth(150,320,p.temperatureK)*(1-clamp(p.volatileFraction));
 const frost=clamp(smooth(.68,.96,latitude)*(p.iceFraction*(.28+.72*coldRetention)+p.waterFraction*.06*coldRetention+p.volatileFraction*.04*volatileRetention));
 const atmosphericWeathering=clamp(Math.log10(1+Math.max(0,p.pressurePa))/7);
 // Composition-derived generator controls reuse existing fields/noise; no extra FBM work.
 // Moon keeps the exact prior values and its dedicated impact-weathering path.
 const generatorParams={
  impactRetention:p.bodyId==='moon'?p.age:clamp(p.age*(1-p.erosion*.55)*(1-atmosphericWeathering*.25)),
  crustalComplexity:p.bodyId==='moon'?p.tectonicActivity:clamp(p.tectonicActivity*(.55+p.silicateFraction*.3+p.ironFraction*.15)),
  mineralDiversity:p.bodyId==='moon'?0:clamp(p.ironFraction*.35+p.sulfurFraction*.8+p.volatileFraction*.4+p.silicateFraction*.25),
  windActivity:p.bodyId==='moon'?0:clamp(p.erosion*(.25+atmosphericWeathering*.75)*(1-p.iceFraction*.55)),
  cryovolcanicActivity:p.bodyId==='moon'?p.volcanicActivity:clamp(p.volcanicActivity*.25+p.tectonicActivity*p.iceFraction*.6+p.volatileFraction*.18)
 };
 const tectonic=boundary*generatorParams.crustalComplexity;
 const detail=fbm([d[0]*47,d[1]*47,d[2]*47],seed+97,3);
 const materialProvince=fbm([d[0]*4.2,d[1]*4.2,d[2]*4.2],seed+1981,4)*.78+fbm([d[0]*8.4,d[1]*8.4,d[2]*8.4],seed+1983,3)*.22;
 // Додаткові мікродеталі відкриваються поступово разом із геодезичним LOD.
 // The geological field must be identical at every LOD. Varying octave count by tile level
 // changes shared-edge heights and opens geometric cracks between parent/child patches.
 const micro=fbm([d[0]*24,d[1]*24,d[2]*24],seed+401,3);
 let height=0,color:[number,number,number]=[.35,.34,.31],rough=.88,material=1;
 if(p.kind==='oceanic'){
  const continental=smooth(-.08,.13,macro-.48+plate.elevation+tectonic*.09);
  const trench=boundary*boundary*p.tectonicActivity*.11;
  const mountains=Math.pow(boundary,.7)*p.tectonicActivity*.16;
  height=(macro-.5)*.18+(regional-.5)*.065+mountains-trench+volcanic*.035;
  const land=[.12+detail*.12,.22+detail*.14,.075+detail*.05],ocean=[.006+regional*.012,.035+regional*.035,.12+regional*.075];
  color=[0,1,2].map(i=>ocean[i]+(land[i]-ocean[i])*continental) as [number,number,number];
  rough=.12+continental*.76;material=continental>.5?2:3;
 }else if(p.kind==='icy'||p.kind==='ice-giant'){
  const fracture=1-Math.abs(fbm([d[0]*24,d[1]*24,d[2]*24],seed+151,4)-.5)*2;
  // One world-space contour network remains continuous across every geodesic face.
  const crackNoise=fbm([d[0]*52,d[1]*52,d[2]*52],seed+157,3);
  const crackContour=1-Math.abs(crackNoise-.5)*2;
  const crackNetwork=smooth(.72,.94,crackContour)*clamp(p.iceFraction)*(.25+generatorParams.crustalComplexity*.75);
  const craterField=fbm([d[0]*7.5,d[1]*7.5,d[2]*7.5],seed+163,5);
  const craterBasin=1-smooth(.28,.62,craterField),craterRim=smooth(.48,.72,craterField)*(1-smooth(.76,.94,craterField));
  const ridge=1-Math.abs(fbm([d[0]*38,d[1]*38,d[2]*38],seed+173,4)*2-1);
  const cryovolcanic=fbm([d[0]*16,d[1]*16,d[2]*16],seed+181,4)*(p.volcanicActivity+generatorParams.cryovolcanicActivity*.2);
  const ice=clamp(p.iceFraction),rock=clamp(p.silicateFraction*.72+p.ironFraction*.55);
  height=(macro-.5)*(.045+rock*.05)+fracture*generatorParams.crustalComplexity*.045+ridge*generatorParams.crustalComplexity*.035
   -craterBasin*generatorParams.impactRetention*.055+craterRim*generatorParams.impactRetention*.018+cryovolcanic*.04-crackNetwork*.009;
  const iceTone=.24+ice*.48+detail*.1;
  color=[iceTone*(.78+rock*.22),iceTone*(.9-rock*.18),iceTone*(1.02-rock*.3)];
  color=color.map((value,index)=>value*(1-rock*.38)+(index===0?.075:index===1?.085:.095)*rock) as [number,number,number];
  const fractureShade=clamp(fracture*generatorParams.crustalComplexity*.42);
  color=color.map(value=>value*(1-fractureShade*.3)+.035*fractureShade) as [number,number,number];
  color=color.map(value=>value*(1-crackNetwork*.58)+.035*crackNetwork) as [number,number,number];
  color=color.map((value,index)=>value+((index===0?.72:index===1?.82:.94)-value)*clamp(cryovolcanic*.16)) as [number,number,number];
  rough=clamp(.24+(1-ice)*.58+generatorParams.impactRetention*.08+generatorParams.windActivity*.04+crackNetwork*.18);
  // Cryovolcanic domes and frozen flow lobes are limited to ice-rich solid worlds.
  if(p.kind==='icy'&&p.iceFraction>.25){
   const cryoActivity=clamp(generatorParams.cryovolcanicActivity*(.35+.65*ice)*(.45+.55*p.volatileFraction+.35*p.tectonicActivity));
   const cryoPhase=regional*5.2+macro*1.4,cryoFraction=cryoPhase-Math.floor(cryoPhase);
   const cryoDome=smooth(.035,.13,cryoFraction)*(1-smooth(.24,.32,cryoFraction));
   const cryoFlank=smooth(.12,.22,cryoFraction)*(1-smooth(.32,.42,cryoFraction));
   const cryoVent=smooth(.27,.31,cryoFraction)*(1-smooth(.34,.39,cryoFraction));
   const cryoFlow=smooth(.46,.56,cryoFraction)*(1-smooth(.72,.84,cryoFraction));
   const cryoToe=smooth(.82,.88,cryoFraction)*(1-smooth(.94,.99,cryoFraction));
   const domeRelief=cryoActivity*(cryoDome*.0062+cryoFlank*.0024-cryoVent*.0011);
   const flowRelief=cryoActivity*(cryoFlow*.0028+cryoToe*.0014);
   height+=domeRelief+flowRelief;
   const domeBlend=clamp(cryoActivity*(cryoDome+cryoFlank*.55)*.16),flowBlend=clamp(cryoActivity*(cryoFlow+cryoToe*.6)*.18);
   const domeTone:Vec3=[.72,.83,.94],flowTone:Vec3=[.62,.76,.89];
   color=[0,1,2].map(i=>color[i]*(1-domeBlend)+domeTone[i]*domeBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-flowBlend)+flowTone[i]*flowBlend) as [number,number,number];
   rough=clamp(rough+cryoActivity*(cryoDome*.055+cryoFlow*.075+cryoToe*.045));
  }
  material=4;
 }else if(p.kind==='volcanic'){
  const lavaFrequency=ioLikeVolcanism?7:13;
  const lava=smooth(.62,.86,fbm([d[0]*lavaFrequency,d[1]*lavaFrequency,d[2]*lavaFrequency],seed+181,5)+volcanic*.4);
  const flowNoise=fbm([d[0]*lavaFrequency*2.4,d[1]*lavaFrequency*2.4,d[2]*lavaFrequency*2.4],seed+189,3);
  const flowChannel=1-Math.abs(flowNoise-.5)*2,flow=smooth(.42,.82,flowChannel+volcanic*.28)*volcanic,sulfur=clamp(p.sulfurFraction*1.4);
  const flowSignal=flowChannel+volcanic*.28;
  lavaFlow=smooth(.62,.84,flowSignal)*volcanic;
  lavaFlowEdge=smooth(.38,.54,flowSignal)*(1-smooth(.54,.7,flowSignal))*volcanic;
  height=(macro-.5)*.08+volcanic*.16+boundary*.035+flow*.012;
  color=[.13+lava*.48+flow*.22+sulfur*.12,.09+lava*.17+flow*.12+sulfur*.11,.055+lava*.04+flow*.025+sulfur*.02];
  const edifice=volcanicEdificeRelief(d,seed),edificeActivity=clamp(p.volcanicActivity);
   height+=lavaFlow*.006-lavaFlowEdge*.0015+edifice.relief*edificeActivity;
   color[0]=clamp(color[0]-edifice.caldera*edificeActivity*.075+edifice.rim*edificeActivity*.055);
   color[1]=clamp(color[1]-edifice.caldera*edificeActivity*.065+edifice.rim*edificeActivity*.028);
   color[2]=clamp(color[2]-edifice.caldera*edificeActivity*.055+edifice.rim*edificeActivity*.012);
   rough=clamp(.58-flow*.22+lavaFlowEdge*.12-lavaFlow*.08+edifice.rim*.12+edifice.flank*.035);material=5;
 }else{
  const mountains=Math.pow(1-Math.abs(fbm([d[0]*8,d[1]*8,d[2]*8],seed+211,5)-.5)*2,2);
  const crater=1-smooth(.18,.42,fbm([d[0]*9,d[1]*9,d[2]*9],seed+223,4));
  height=(macro-.5)*.13+mountains*generatorParams.crustalComplexity*.16-crater*generatorParams.impactRetention*(.075-.018*atmosphericWeathering)+volcanic*.035;
  const oxide=clamp(p.ironFraction*.75+detail*.2),hydration=clamp(p.waterFraction*.16+p.volatileFraction*.12);
  color=[.22+oxide*.35+regional*.08+hydration*.035,.19+oxide*.12+detail*.05+hydration*.045,.16+detail*.04+hydration*.055];rough=clamp(.82-atmosphericWeathering*.18);material=1;
 }
 if(p.kind==='desert'){const dune=fbm([d[0]*55,d[1]*13,d[2]*55],seed+241,3);height+=(dune-.5)*(.04+generatorParams.windActivity*.06);color=[.48+dune*(.16+generatorParams.windActivity*.08),.27+dune*(.11+generatorParams.windActivity*.04),.12+dune*.07];rough=clamp(.90+generatorParams.windActivity*.1);material=6;}
 if(p.kind!=='gas-giant'&&p.kind!=='ice-giant'&&frost>.02){color=color.map((v,i)=>v+((i===0?.84:i===1?.9:.96)-v)*frost) as [number,number,number];height*=1-frost*.3;rough=rough*(1-frost)+.32*frost;material=4;}
 height*=clamp(1-p.erosion*.55,.2,1.2)*clamp(1-atmosphericWeathering*.12,.75,1)*clamp(Math.sqrt(9.81/Math.max(.15,p.gravityMS2)),.45,1.7);
 // Мікрорельєф має фізичний масштаб і не перевищує частку допустимого перепаду висот.
 height+=(micro-.5)*.003;
 const microTone=(micro-.5)*.055;
 color=color.map(value=>clamp(value*(1+microTone))) as [number,number,number];
 rough=clamp(rough+(micro-.5)*.045);
 height+=(detail-.5)*.006;
 const varied=terrainVariation(d,p,seed,height);
 height=varied.height;rough=clamp(rough*(1-varied.mask*.22)+varied.rough*varied.mask*.22);
 // Non-Moon airless rocky and icy bodies retain prominent impact structures.
 if(p.bodyId!=='moon'&&(p.kind==='rocky'||p.kind==='icy'||p.kind==='desert')){
  const impactActivity=clamp(generatorParams.impactRetention*(1-smooth(500,50000,p.pressurePa))*(1-p.erosion*.45));
  if(impactActivity>.025){
   const impact=impactCraterRelief(d,seed);
   height+=impactActivity*(-impact.basin*.010+impact.terrace*.0016+impact.rim*.0035+impact.ejecta*.0018+impact.centralPeak*.0028);
   const icyCrust=p.kind==='icy';
   const floorTone:Vec3=icyCrust?[.24,.29,.36]:[.20,.17,.14],rimTone:Vec3=icyCrust?[.68,.76,.86]:[.48,.39,.30],ejectaTone:Vec3=icyCrust?[.56,.65,.76]:[.39,.31,.24];
   const floorBlend=clamp(impactActivity*impact.basin*.12),rimBlend=clamp(impactActivity*(impact.rim+impact.terrace*.55+impact.centralPeak*.35)*.16),ejectaBlend=clamp(impactActivity*impact.ejecta*.18);
   color=[0,1,2].map(i=>color[i]*(1-floorBlend)+floorTone[i]*floorBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-rimBlend)+rimTone[i]*rimBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-ejectaBlend)+ejectaTone[i]*ejectaBlend) as [number,number,number];
   rough=clamp(rough+impactActivity*(impact.basin*.045+impact.terrace*.035+impact.rim*.065+impact.ejecta*.035));
  }
 }
 // Sedimentary beds are restricted to weathered, silicate-rich rocky hosts.
 // Broad body-space contours create exposed layers without tile-local or extra FBM sampling.
 const sedimentaryHost=(p.kind==='rocky'||p.kind==='oceanic'||p.kind==='desert')
  &&p.silicateFraction>.35&&p.iceFraction<.45&&p.volcanicActivity<.58;
 if(sedimentaryHost){
  const sedimentActivity=clamp((p.waterFraction*.48+atmosphericWeathering*.30+p.erosion*.22)
   *clamp((p.silicateFraction-.25)/.65));
  // Existing body-space fields vary bed thickness and resistance without tile-local noise.
  const strataThickness=clamp(.82+(macro-.5)*.34+(regional-.5)*.22+(varied.mask-.5)*.16,.62,1.18);
  const strataStrength=clamp(.84+(regional-.5)*.24+(varied.mask-.5)*.18+p.tectonicActivity*.12,.68,1.12);
  const strataPhase=macro*7+regional*.85,strataFraction=strataPhase-Math.floor(strataPhase);
  const strataRidge=1-Math.abs(strataFraction-.5)*2;
  const strataBand=smooth(.805-.105*strataThickness,.805+.105*strataThickness,strataRidge),strataStep=smooth(.43,.57,strataFraction);
  const strataRiser=smooth(.44,.49,strataFraction)*(1-smooth(.51,.56,strataFraction));
  const strataLens=smooth(.54,.76,regional)*(.35+.65*smooth(.22,.58,macro));
  const strataExposure=sedimentActivity*(.08+strataLens*.92)*(.12+smooth(.12,.52,varied.mask+p.erosion*.28)*.88);
  // Iron/sulfur-rich beds read warmer; hydrated and volatile-rich beds stay cooler.
  // Pigment contrast is stronger on exposed strata without introducing new noise samples.
  const ironOxide=clamp(p.ironFraction*.85),sulfurMineral=clamp(p.sulfurFraction*1.8),silicateMineral=clamp(p.silicateFraction*.75);
  const bedTone:Vec3=[.075+p.ironFraction*.11+p.sulfurFraction*.075+ironOxide*.045+sulfurMineral*.025,
   .045+p.waterFraction*.075+p.silicateFraction*.025+sulfurMineral*.045+silicateMineral*.012,
   .028+p.volatileFraction*.075+p.waterFraction*.025+silicateMineral*.025-ironOxide*.012];
  // Silicate/iron/sulfur-rich beds resist erosion; hydrated/volatile-rich beds weather faster.
  // The smooth alternating layer term represents compacted versus weaker sediment packages.
  const strataHardness=clamp(.28+p.silicateFraction*.34+p.ironFraction*.22
   +p.sulfurFraction*.16-p.waterFraction*.18-p.volatileFraction*.14);
  const layerHardness=clamp(strataHardness+(strataStep-.5)*.32+(strataStrength-1)*.18);
  const resistanceScale=.55+layerHardness*.9;
  // Erosion rounds weak beds first; compact, iron-rich layers preserve sharper scarps.
  const strataErosion=clamp(p.erosion*(1-layerHardness));
  const scarpPersistence=1-strataErosion*.72;
  const strataScarp=strataRiser*strataExposure*smooth(.18,.62,varied.mask+p.erosion*.36)*resistanceScale*scarpPersistence;
  height+=(strataStep-.5)*.0018*strataExposure*resistanceScale*strataThickness*scarpPersistence
   +strataScarp*.0032*strataStrength;
  const strataPigment=strataBand*strataExposure*(.22+(1-layerHardness)*.08)*(.9+strataThickness*.1);
  color=[0,1,2].map(i=>color[i]*(1-strataPigment)+bedTone[i]*strataPigment) as [number,number,number];
  // Weak, moisture-exposed beds fade toward a muted weathered mineral tone.
  const weatheringMoisture=clamp(p.waterFraction*.65+atmosphericWeathering*.35);
  const strataWeathering=clamp(strataErosion*(.35+weatheringMoisture*.65));
  const weatheredTone:Vec3=[.38-weatheringMoisture*.06,.31-weatheringMoisture*.015,.23+weatheringMoisture*.025];
  const weatheringBlend=strataBand*strataExposure*strataWeathering*.24;
  color=[0,1,2].map(i=>color[i]*(1-weatheringBlend)+weatheredTone[i]*weatheringBlend) as [number,number,number];
  color=color.map(value=>value*(1-strataScarp*.12*strataStrength)) as [number,number,number];
  rough=clamp(rough+strataExposure*(strataBand*.15-.02)
   +(1-layerHardness)*strataBand*strataExposure*.08+strataErosion*strataExposure*.035+strataScarp*.14*strataStrength+weatheringBlend*.12);
  // Alluvial and aeolian sediment gathers in broad lowlands and convergent drainage bands.
  const runoff=clamp(p.waterFraction*(1-p.iceFraction*.8)*smooth(245,330,p.temperatureK)
   *smooth(611,12000,p.pressurePa));
  const lowland=1-smooth(.035,.24,Math.abs(height));
  const drainage=1-Math.abs(regional-.5)*2;
  const basinLens=smooth(.38,.7,macro)*(.3+.7*lowland)*(.28+.72*smooth(.48,.82,drainage));
  const sedimentSource=clamp(p.silicateFraction*.72+p.ironFraction*.18+p.volatileFraction*.10);
  const alluvial=clamp((runoff*.65+generatorParams.windActivity*.35)*sedimentSource*basinLens)*sedimentActivity;
  if(alluvial>.035){
   const depositBlend=clamp(alluvial*.34,0,.24);
   const sedimentTone:Vec3=[.46+p.ironFraction*.10,.34+p.waterFraction*.035,.23+p.volatileFraction*.035];
   color=[0,1,2].map(i=>color[i]*(1-depositBlend)+sedimentTone[i]*depositBlend) as [number,number,number];
   height+=alluvial*.0022*(.65+lowland*.35);
   rough=clamp(rough+alluvial*.09-depositBlend*.025);
   if(alluvial>.16&&material!==3&&material!==4&&material!==5&&material!==11&&material!==12&&material!==13&&material!==17&&material!==18&&material!==19)material=6;
  }
  // Fluvial landform proxy: continuous body-space channel bands, not a simulated flow network.
  const channelCore=smooth(.72,.90,drainage)*(1-smooth(.96,.995,drainage));
  const channelBanks=smooth(.50,.72,drainage)*(1-smooth(.90,.97,drainage));
  const fluvialActivity=runoff*sedimentActivity*clamp(.35+p.erosion*.65);
  const channel=channelCore*fluvialActivity*(.25+.75*lowland);
  if(channel>.012){
   const incision=channel*.0034;
   height-=incision;
   height+=channelBanks*fluvialActivity*.00065;
   const channelBlend=clamp(channel*.22,0,.16);
   const channelTone:Vec3=[.16+p.ironFraction*.035,.145+p.waterFraction*.025,.12+p.volatileFraction*.025];
   color=[0,1,2].map(i=>color[i]*(1-channelBlend)+channelTone[i]*channelBlend) as [number,number,number];
   rough=clamp(rough+channel*.035-channelBanks*fluvialActivity*.018);
  }
  // Low-gradient channel mouths broaden into depositional delta fans.
  const deltaFan=channelCore*basinLens*fluvialActivity*(.20+.80*lowland);
  if(deltaFan>.018){
   const deltaBlend=clamp(deltaFan*.18,0,.12);
   const deltaTone:Vec3=[.48+p.ironFraction*.08,.36+p.waterFraction*.04,.25+p.volatileFraction*.03];
   color=[0,1,2].map(i=>color[i]*(1-deltaBlend)+deltaTone[i]*deltaBlend) as [number,number,number];
   height+=deltaFan*.0015;
   rough=clamp(rough+deltaFan*.045-deltaBlend*.02);
  }
  // Alluvial fans form at slope breaks away from permanent shoreline mouths.
  const fanSource=sedimentSource*runoff*sedimentActivity*(.25+.75*clamp(p.erosion+tectonic*.25))*(1-p.iceFraction*.8);
  const fanPhase=regional*4.9+macro*1.3,fanFraction=fanPhase-Math.floor(fanPhase);
  const fanApex=smooth(.05,.16,fanFraction)*(1-smooth(.20,.28,fanFraction));
  const fanLobe=smooth(.24,.34,fanFraction)*(1-smooth(.58,.68,fanFraction));
  const fanToe=smooth(.66,.76,fanFraction)*(1-smooth(.90,.98,fanFraction));
  const alluvialFan=fanSource*(.25+.75*lowland)*(fanApex*.55+fanLobe*.85+fanToe*.45);
  if(alluvialFan>.014){
   height+=alluvialFan*(fanApex*.0010+fanLobe*.0028+fanToe*.0012);
   const fanBlend=clamp(alluvialFan*.20),fanTone:Vec3=[.47+p.ironFraction*.09,.35+p.waterFraction*.035,.24+p.volatileFraction*.035];
   color=[0,1,2].map(i=>color[i]*(1-fanBlend)+fanTone[i]*fanBlend) as [number,number,number];
   rough=clamp(rough+alluvialFan*.065-fanBlend*.025);
  }
  // Coastal abrasion and sorted beach sediment use the same global continental contour.
  // This is a bounded shoreline proxy, not a wave or tide simulation.
  const shorelineSignal=macro-.48+plate.elevation+tectonic*.09;
  const shorelineBand=smooth(-.025,.035,shorelineSignal)*(1-smooth(.13,.24,shorelineSignal));
  const liquidWaterWindow=clamp(p.waterFraction*(1-p.iceFraction)*smooth(245,278,p.temperatureK)
   *(1-smooth(360,390,p.temperatureK))*smooth(611,8000,p.pressurePa));
  const waveExposure=clamp(.25+.75*generatorParams.windActivity);
  const coastalSource=clamp(p.silicateFraction*.58+p.ironFraction*.18+p.volatileFraction*.08);
  const coastalAbrasion=shorelineBand*liquidWaterWindow*clamp(p.erosion)*(.3+.7*waveExposure);
  const beachSorting=shorelineBand*liquidWaterWindow*sedimentActivity*coastalSource
   *(.3+.7*smooth(.42,.78,drainage))*(1-waveExposure*.35);
  if(coastalAbrasion>.008||beachSorting>.008){
   height-=coastalAbrasion*.0016;
   height+=beachSorting*.0018;
   const abrasionBlend=clamp(coastalAbrasion*.12,0,.09),beachBlend=clamp(beachSorting*.22,0,.16);
   const beachTone:Vec3=[.49+p.ironFraction*.07,.38+p.waterFraction*.035,.27+p.volatileFraction*.03];
   color=[0,1,2].map(i=>color[i]*(1-abrasionBlend)+[.34,.36,.37][i]*abrasionBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-beachBlend)+beachTone[i]*beachBlend) as [number,number,number];
   rough=clamp(rough+coastalAbrasion*.045-beachSorting*.055);
   if(beachSorting>.12&&material!==3&&material!==4&&material!==5&&material!==11&&material!==12&&material!==13&&material!==17&&material!==18&&material!==19)material=6;
  }
  // Карст: замкнутые понижения, ободки провалов и растворённые борозды в карбонатных породах.
  // Интенсивность зависит от жидкой воды, стока и уже существующего известнякового материала.
  const karstHost=material===24?1:0;
  const karstWater=runoff*p.waterFraction*(1-p.iceFraction*.75)*smooth(248,278,p.temperatureK)
   *(1-smooth(355,390,p.temperatureK))*smooth(611,8000,p.pressurePa);
  const karstActivity=karstHost*karstWater*clamp(p.erosion)*(.35+.65*sedimentActivity);
  const karstPhase=regional*5+macro*1.7,karstFraction=karstPhase-Math.floor(karstPhase);
  const karstDoline=smooth(.08,.20,karstFraction)*(1-smooth(.42,.58,karstFraction));
  const karstRim=smooth(.48,.56,karstFraction)*(1-smooth(.66,.76,karstFraction));
  const karstSolution=smooth(.72,.86,drainage)*(1-smooth(.94,.99,drainage));
  const karstBasin=karstDoline*(.35+.65*basinLens);
  const karstCollapse=karstActivity*karstBasin,karstRimDeposit=karstActivity*karstRim*(.25+.75*lowland);
  const karstLapiaz=karstActivity*karstSolution*(.25+.75*p.erosion);
  if(karstActivity>.018){
   height-=karstCollapse*.0042;
   height+=karstRimDeposit*.0011;
   height-=karstLapiaz*.0014;
   const karstBlend=clamp((karstCollapse+karstLapiaz)*.12,0,.14);
   const karstTone:Vec3=[.38+p.ironFraction*.045,.39+p.silicateFraction*.035,.36+p.volatileFraction*.025];
   color=[0,1,2].map(i=>color[i]*(1-karstBlend)+karstTone[i]*karstBlend) as [number,number,number];
   rough=clamp(rough+karstCollapse*.075+karstLapiaz*.095-karstRimDeposit*.025);
  }
 }
 // Extensional tectonic proxy: rift grabens and paired horst shoulders follow plate-boundary stress.
 // This is a deterministic relief accent, not a full plate-kinematics solver.
 if(p.kind==='rocky'||p.kind==='oceanic'||p.kind==='desert'){
  const riftActivity=boundary*generatorParams.crustalComplexity*clamp(p.tectonicActivity)*(.35+.65*clamp(p.silicateFraction));
  const riftPhase=macro*8+regional*1.35,riftFraction=riftPhase-Math.floor(riftPhase);
  const riftOffset=Math.abs(riftFraction-.5);
  const grabenCore=1-smooth(.025,.12,riftOffset);
  const horstShoulders=smooth(.12,.19,riftOffset)*(1-smooth(.22,.31,riftOffset));
  const graben=grabenCore*riftActivity,horst=horstShoulders*riftActivity;
  if(riftActivity>.025){
   height-=graben*.0042;
   height+=horst*.0021;
   const riftBlend=clamp(graben*.16,0,.12),horstBlend=clamp(horst*.12,0,.09);
   const riftTone:Vec3=[.19+p.ironFraction*.025,.17+p.silicateFraction*.02,.15+p.volatileFraction*.02];
   const horstTone:Vec3=[.43+p.ironFraction*.045,.35+p.silicateFraction*.035,.27+p.volatileFraction*.025];
   color=[0,1,2].map(i=>color[i]*(1-riftBlend)+riftTone[i]*riftBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-horstBlend)+horstTone[i]*horstBlend) as [number,number,number];
   rough=clamp(rough+graben*.055+horst*.035);
  }
 }
 // Glacial geomorphology proxy: broad ice-scoured troughs and marginal moraine ridges.
 // It reuses the global drainage contour and climate/composition fields; no flow solver is implied.
 if((p.kind==='rocky'||p.kind==='oceanic'||p.kind==='desert')&&p.iceFraction>.08){
  const glacialDrainage=1-Math.abs(regional-.5)*2,glacialLowland=1-smooth(.035,.24,Math.abs(height));
  const glacialActivity=clamp(p.iceFraction*coldRetention*(.25+p.erosion*.75)*(.35+.65*clamp(p.silicateFraction)));
  const glacialTrough=smooth(.38,.66,glacialDrainage)*(1-smooth(.90,.98,glacialDrainage));
  const moraineRidge=smooth(.25,.43,glacialDrainage)*(1-smooth(.52,.66,glacialDrainage));
  const glacialScour=glacialTrough*glacialActivity*(.35+.65*glacialLowland);
  const moraine=moraineRidge*glacialActivity*(.3+.7*glacialLowland);
  if(glacialActivity>.035){
   height-=glacialScour*.0038;
   height+=moraine*.0015;
   const scourBlend=clamp(glacialScour*.18,0,.14),moraineBlend=clamp(moraine*.20,0,.16);
   const glacialTone:Vec3=[.47,.52,.56],moraineTone:Vec3=[.40+p.ironFraction*.035,.38+p.silicateFraction*.025,.34+p.volatileFraction*.02];
   color=[0,1,2].map(i=>color[i]*(1-scourBlend)+glacialTone[i]*scourBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-moraineBlend)+moraineTone[i]*moraineBlend) as [number,number,number];
   rough=clamp(rough+glacialScour*.045+moraine*.065);
  }
 }
 // Periglacial frost-weathering proxy: freeze-thaw cracking and downslope talus reuse existing global fields.
 // It is strongest near the seasonal freezing window, not on permanently frozen ice-sheet surfaces.
 if(p.kind==='rocky'||p.kind==='oceanic'||p.kind==='desert'){
  const freezeThawWindow=smooth(238,258,p.temperatureK)*(1-smooth(278,292,p.temperatureK));
  const availableMoisture=clamp(p.waterFraction*.72+p.iceFraction*.28);
  const iceSheetSuppression=1-smooth(.58,.90,p.iceFraction)*.55;
  const frostWeatheringActivity=freezeThawWindow*availableMoisture*clamp(p.erosion)*clamp(p.silicateFraction)*iceSheetSuppression;
  const frostFractureBand=smooth(.36,.68,1-Math.abs(regional-.5)*2);
  const frostDrainage=1-Math.abs(regional-.5)*2,frostLowland=1-smooth(.035,.24,Math.abs(height));
  const talusFoot=smooth(.22,.44,frostDrainage)*(1-smooth(.58,.76,frostDrainage));
  const frostShatter=frostFractureBand*frostWeatheringActivity*(.35+.65*varied.mask);
  const talusDeposit=talusFoot*frostWeatheringActivity*(.25+.75*frostLowland);
  if(frostWeatheringActivity>.018){
   height-=frostShatter*.0012;
   height+=talusDeposit*.00085;
   const fractureBlend=clamp(frostShatter*.16,0,.12),talusBlend=clamp(talusDeposit*.18,0,.13);
   const frostTone:Vec3=[.43,.45,.44],talusTone:Vec3=[.37+p.ironFraction*.04,.34+p.silicateFraction*.04,.30+p.volatileFraction*.03];
   color=[0,1,2].map(i=>color[i]*(1-fractureBlend)+frostTone[i]*fractureBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-talusBlend)+talusTone[i]*talusBlend) as [number,number,number];
   rough=clamp(rough+frostShatter*.055+talusDeposit*.045);
  }
 }
 // Еоловые дюны: пологий наветренный склон и узкая подветренная грань используют общие поля планеты.
 // Перенос ограничен существующим windActivity; дополнительные шумовые выборки не нужны.
 if((p.kind==='rocky'||p.kind==='oceanic'||p.kind==='desert')&&p.bodyId!=='moon'){
  const duneSource=clamp(p.silicateFraction*.72+p.ironFraction*.18+p.volatileFraction*.10);
  const duneActivity=generatorParams.windActivity*duneSource*(1-p.waterFraction*.65)*(1-p.iceFraction*.65);
  const dunePhase=regional*7+macro*1.35,duneFraction=dunePhase-Math.floor(dunePhase);
  const duneStoss=smooth(.06,.72,duneFraction);
  const duneLee=smooth(.72,.79,duneFraction)*(1-smooth(.88,.97,duneFraction));
  const duneSwale=smooth(.08,.22,duneFraction)*(1-smooth(.34,.48,duneFraction));
  const duneCrest=duneLee*(.35+.65*duneStoss);
  const duneDeposit=duneActivity*(duneCrest*.85+duneStoss*.15),duneDeflation=duneActivity*duneSwale;
  if(duneActivity>.025){
   height+=duneDeposit*.0032-duneDeflation*.0011;
   const duneBlend=clamp(duneDeposit*.24,0,.18);
   const duneTone:Vec3=[.56+p.ironFraction*.08,.43+p.volatileFraction*.06,.29+p.silicateFraction*.035];
   color=[0,1,2].map(i=>color[i]*(1-duneBlend)+duneTone[i]*duneBlend) as [number,number,number];
   rough=clamp(rough+duneActivity*.055-duneCrest*duneActivity*.025);
   if(duneDeposit>.16&&material!==3&&material!==4&&material!==5&&material!==11&&material!==12&&material!==13&&material!==17&&material!==18&&material!==19)material=6;
  }
 }
 // Yardangs: wind-aligned abrasion ridges and intervening deflation grooves on dry rocky terrain.
 if((p.kind==='rocky'||p.kind==='desert')&&p.bodyId!=='moon'){
  const yardangSource=clamp(p.silicateFraction*.72+p.ironFraction*.18+p.volatileFraction*.10);
  const yardangActivity=generatorParams.windActivity*yardangSource*clamp(p.erosion)*(1-p.waterFraction*.75)*(1-p.iceFraction*.85);
  const windAngle=hash(3,1,7,seed+2063)*Math.PI*2,crosswind=d[0]*Math.cos(windAngle)+d[2]*Math.sin(windAngle);
  const windWave=Math.abs(Math.sin(crosswind*58+regional*2.1+macro*.8));
  const yardangRidge=smooth(.84,.99,1-windWave),yardangSwale=smooth(.84,.99,windWave);
  if(yardangActivity>.018){
   height+=yardangActivity*(yardangRidge*.0026-yardangSwale*.0011);
   const ridgeBlend=clamp(yardangActivity*yardangRidge*.16),swaleBlend=clamp(yardangActivity*yardangSwale*.12);
   const ridgeTone:Vec3=[.57+p.ironFraction*.07,.43+p.volatileFraction*.05,.29+p.silicateFraction*.035],swaleTone:Vec3=[.27+p.ironFraction*.045,.24+p.silicateFraction*.035,.21+p.volatileFraction*.025];
   color=[0,1,2].map(i=>color[i]*(1-ridgeBlend)+ridgeTone[i]*ridgeBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-swaleBlend)+swaleTone[i]*swaleBlend) as [number,number,number];
   rough=clamp(rough+yardangRidge*yardangActivity*.055+yardangSwale*yardangActivity*.025);
  }
 }
 // Mass wasting: slope-failure scarps, downslope slide tracks and rockfall aprons.
 // This bounded geomorphic proxy reuses terrain, tectonic, climate and gravity fields.
 if((p.kind==='rocky'||p.kind==='oceanic'||p.kind==='desert')&&p.bodyId!=='moon'){
  const gravityFactor=clamp(Math.sqrt(Math.max(.15,p.gravityMS2)/9.81),.45,1.7);
  const slopeDriver=clamp(varied.mask*.52+tectonic*.28+p.erosion*.20);
  const waterWeakening=clamp(p.waterFraction*.55+p.iceFraction*.18);
  const massWastingActivity=clamp(slopeDriver*(.25+.75*p.erosion)*gravityFactor
   *(.72+waterWeakening*.55)*(.55+.45*p.silicateFraction));
  const failurePhase=regional*6+macro*1.1,failureFraction=failurePhase-Math.floor(failurePhase);
  const headScarp=smooth(.08,.18,failureFraction)*(1-smooth(.24,.34,failureFraction));
  const slideTrack=smooth(.30,.40,failureFraction)*(1-smooth(.62,.72,failureFraction));
  const toeLobe=smooth(.74,.83,failureFraction)*(1-smooth(.92,.98,failureFraction));
  const slopeExposure=smooth(.34,.68,slopeDriver+tectonic*.12);
  const failure=massWastingActivity*slopeExposure;
  const scarpCut=failure*headScarp,debrisTransport=failure*slideTrack*(.35+.65*waterWeakening);
  const rockfallApron=failure*toeLobe*(.35+.65*clamp(p.erosion+p.iceFraction*.25));
  if(failure>.018){
   height-=scarpCut*.00165+debrisTransport*.00042;
   height+=rockfallApron*.00175;
   const scarpBlend=clamp(scarpCut*.16,0,.12),debrisBlend=clamp((debrisTransport+rockfallApron)*.15,0,.14);
   const scarpTone:Vec3=[.30+p.ironFraction*.06,.29+p.silicateFraction*.05,.27+p.volatileFraction*.035];
   const debrisTone:Vec3=[.39+p.ironFraction*.045,.35+p.silicateFraction*.045,.31+p.volatileFraction*.03];
   color=[0,1,2].map(i=>color[i]*(1-scarpBlend)+scarpTone[i]*scarpBlend) as [number,number,number];
   color=[0,1,2].map(i=>color[i]*(1-debrisBlend)+debrisTone[i]*debrisBlend) as [number,number,number];
   rough=clamp(rough+scarpCut*.07+debrisTransport*.045+rockfallApron*.085);
  }
 }
 const sulfurDepositFrequency=ioLikeVolcanism?7:17;
 if(p.sulfurFraction>.12&&materialProvince*.72+fbm([d[0]*sulfurDepositFrequency,d[1]*sulfurDepositFrequency,d[2]*sulfurDepositFrequency],seed+1901,3)*.28>.62)material=11;
 else if(p.volatileFraction>.12&&p.temperatureK>=88&&p.temperatureK<=100&&materialProvince*.72+fbm([d[0]*9,d[1]*9,d[2]*9],seed+1913,3)*.28>.58)material=12;
 else if(p.iceFraction>.35&&p.temperatureK<180&&materialProvince*.72+fbm([d[0]*22,d[1]*22,d[2]*22],seed+1921,3)*.28>.68)material=13;
 else if(p.ironFraction>.35&&materialProvince*.72+fbm([d[0]*25,d[1]*25,d[2]*25],seed+1931,3)*.28>.72)material=14;
 else if(p.volatileFraction>.3&&p.temperatureK<120&&materialProvince*.72+fbm([d[0]*14,d[1]*14,d[2]*14],seed+1949,3)*.28>.66)material=15;
 else if(varied.mask>.78)material=16;
 else if(p.volcanicActivity>.75&&materialProvince*.72+fbm([d[0]*(ioLikeVolcanism?6:11),d[1]*(ioLikeVolcanism?6:11),d[2]*(ioLikeVolcanism?6:11)],seed+1951,4)*.28>.7)material=18;
 let coolingFlowEdge=lavaFlowEdge;
 if(p.kind!=='volcanic'&&p.volcanicActivity>.22){
  const flowChannel=1-Math.abs(regional-.5)*2,flowSignal=flowChannel+volcanic*.28;
  coolingFlowEdge=smooth(.38,.54,flowSignal)*(1-smooth(.54,.7,flowSignal))*volcanic;
 }
 if(p.kind==="volcanic"&&lavaFlow>.24){
  const blend=clamp(lavaFlow*.72,0,.72);color=[color[0]+(.98-color[0])*blend,color[1]+(.24-color[1])*blend,color[2]+(.035-color[2])*blend];material=18;
 }else if(coolingFlowEdge>.10){
  const blend=clamp(coolingFlowEdge*.82,0,.68);
  const glassMask=smooth(.58,.82,micro)*(.65+.35*smooth(.18,.62,p.silicateFraction));
  const coolingCrack=smooth(.82,.96,1-Math.abs(detail-.5)*2);
  const obsidianColor:[number,number,number]=[.025,.022,.028],basaltColor:[number,number,number]=[.075,.045,.04];
  const cooledColor=basaltColor.map((value,index)=>value+(obsidianColor[index]-value)*glassMask) as [number,number,number];
  color=color.map((value,index)=>value+(cooledColor[index]-value)*blend) as [number,number,number];
  height+=coolingFlowEdge*.0025-coolingCrack*.0012;rough=clamp(rough+coolingCrack*.12);material=glassMask>.58?19:20;
 }
 if(p.lifeEnabled&&p.waterFraction>.2&&p.temperatureK>=240&&p.temperatureK<=330&&p.pressurePa>=1000){
  const vegetation=fbm([d[0]*5.5,d[1]*5.5,d[2]*5.5],seed+1973,4);
  const forestMask=smooth(.54,.72,vegetation)*smooth(.2,.65,p.waterFraction);
  if(forestMask>.35){color=[color[0]*(1-forestMask)+.035*forestMask,color[1]*(1-forestMask)+.22*forestMask,color[2]*(1-forestMask)+.055*forestMask];material=17;rough=clamp(rough*(1-forestMask*.25)+forestMask*.88);}
 }
 if(p.bodyId==='moon'){
  // Body-space impact weathering is shared by every geodesic face and LOD.
  const impactScale=clamp(520000/Math.max(1,p.meanRadiusM),2.5,72);
  const impactField=fbm([d[0]*impactScale,d[1]*impactScale,d[2]*impactScale],seed+2203,5);
  const impactBasin=1-smooth(.28,.52,impactField);
  const impactRim=smooth(.43,.61,impactField)*(1-smooth(.70,.88,impactField));
  const ejectaField=fbm([d[0]*impactScale*2.3,d[1]*impactScale*2.3,d[2]*impactScale*2.3],seed+2213,3);
  const ejectaRays=clamp((ejectaField-.43)*2.1);
  const fractureField=1-Math.abs(fbm([d[0]*impactScale*1.65,d[1]*impactScale*1.65,d[2]*impactScale*1.65],seed+2221,4)-.5)*2;
  const fractureMask=smooth(.70,.91,fractureField);
  const resurfacing=clamp(p.tectonicActivity*.62+p.volcanicActivity*.9+p.erosion*.18);
  const impactStrength=clamp(p.age)*(1-resurfacing*.72);
  const icyCrust=p.kind==='icy';
  const basinShade=impactBasin*impactStrength*(icyCrust?.12:.22);
  const rimLift=impactRim*impactStrength*(icyCrust?.14:.105);
  const ejectaTint=ejectaRays*impactStrength*(icyCrust?.035:.075);
  color=[
   clamp(color[0]*(1-basinShade)+rimLift*.82+ejectaTint*.9),
   clamp(color[1]*(1-basinShade*.78)+rimLift*.9+ejectaTint*.82),
   clamp(color[2]*(1-basinShade*.55)+rimLift+ejectaTint*.72)
  ];
  const fractureStrength=impactStrength*(p.iceFraction*.48+p.tectonicActivity*.52);
  height+=-impactBasin*impactStrength*(icyCrust?.052:.068)+impactRim*impactStrength*(icyCrust?.036:.046)
   +(ejectaField-.5)*impactStrength*.012+fractureMask*fractureStrength*(icyCrust?.028:.009);
  if(icyCrust){
   color=color.map((value,index)=>clamp(value+fractureMask*fractureStrength*(index===0?.012:index===1?.025:.04))) as [number,number,number];
  }else{
   const regolith=fbm([d[0]*impactScale*4.1,d[1]*impactScale*4.1,d[2]*impactScale*4.1],seed+2243,3);
   const weatheredTone=(regolith-.5)*impactStrength*.075;
   color=color.map(value=>clamp(value+weatheredTone)) as [number,number,number];
  }
  rough=clamp(rough+impactStrength*(icyCrust?.08:.12)+impactBasin*impactStrength*.06);
  color=enrichTerrainDetail(color,d,p,material);
 
 }else{
  // Reuse the crater/erosion mask already computed for this body.
  const agedPatina=clamp(varied.mask*p.age*.16);
  const agedTone:Vec3=p.kind==='icy'?[.035,.045,.06]:p.kind==='volcanic'?[.04,.018,.008]:[.035,.024,.016];
  color=[0,1,2].map(index=>clamp(color[index]*(1-agedPatina*.18)+agedTone[index]*agedPatina)) as [number,number,number];
 }
 if(p.bodyId!=='moon'){
  // Shared multi-scale visual detail reuses fields already sampled above.
  // It enriches every non-Moon body without adding per-texel FBM work or relief spikes.
  const regionalContrast=(regional-.5)*.16;
  const grainContrast=(detail-.5)*.075+(micro-.5)*.045;
  const mineralContrast=(materialProvince-.5)*generatorParams.mineralDiversity*.12;
  color=[
   clamp(color[0]*(1+regionalContrast+grainContrast)+mineralContrast*.82+grainContrast*.018),
   clamp(color[1]*(1+regionalContrast*.68+grainContrast*.78)+mineralContrast*.34+grainContrast*.012),
   clamp(color[2]*(1+regionalContrast*.42+grainContrast*.58)-mineralContrast*.26+grainContrast*.02)
  ];
  rough=clamp(rough+(detail-.5)*.06+(micro-.5)*.025+generatorParams.windActivity*.035);
 }
 // Pan's broad equatorial ice-and-dust ridge is formed by ring accretion.
 if(p.bodyId==='pan'){
  const ridge=Math.exp(-Math.pow(d[1]/.11,2));
  const ringDust=Math.exp(-Math.pow((Math.abs(d[1])-.19)/.055,2));
  height+=ridge*.55-ringDust*.025;
  const ridgeBlend=clamp(ridge*.34);
  color=[color[0]+(.68-color[0])*ridgeBlend,color[1]+(.59-color[1])*ridgeBlend,color[2]+(.47-color[2])*ridgeBlend];
  color=color.map(value=>clamp(value*(1-ringDust*.06))) as [number,number,number];
  rough=clamp(rough+ridge*.04);
  material=4;
 }
 // Named Solar-System geology signatures mirrored with crates/cosmo-core/src/surface.rs.
 // All fields are sampled in body-space direction coordinates for seam/LOD consistency.
 switch(p.bodyId.toLowerCase()){
  case 'mercury':{
   const hollows=smooth(.68,.9,fbm([d[0]*31,d[1]*31,d[2]*31],seed+2301,4));
   const ejecta=smooth(.58,.86,fbm([d[0]*13,d[1]*13,d[2]*13],seed+2303,4));
   height+=hollows*.012-ejecta*generatorParams.impactRetention*.018;
   color=[color[0]*.68+detail*.035,color[1]*.7+detail*.03,color[2]*.72+detail*.025];
   color=[color[0]+ejecta*.12,color[1]+ejecta*.105,color[2]+ejecta*.085];
   material=hollows>.72?14:ejecta>.68?16:1;rough=.88;break;
  }
  case 'venus':{
   const tesserae=1-Math.abs(fbm([d[0]*8,d[1]*8,d[2]*8],seed+2311,5)-.5)*2;
   const corona=smooth(.64,.9,fbm([d[0]*4,d[1]*4,d[2]*4],seed+2317,4));
   const lavaFlow=smooth(.62,.88,fbm([d[0]*17,d[1]*17,d[2]*17],seed+2321,4)*.72+volcanic*.28);
   height+=tesserae*.035+corona*.045-lavaFlow*.012;
   color=[.34+regional*.12+corona*.12,.19+regional*.075+corona*.075,.09+regional*.045+corona*.035];
   color=[color[0]+lavaFlow*.08,color[1]+lavaFlow*.035,color[2]+lavaFlow*.012];
   material=lavaFlow>.7?19:5;rough=.78+tesserae*.12;break;
  }
  case 'mars':{
   const dust=fbm([d[0]*6.5,d[1]*6.5,d[2]*6.5],seed+2341,4);
   const basalt=1-smooth(.62,.84,fbm([d[0]*15,d[1]*15,d[2]*15],seed+2347,4));
   const polar=smooth(.78,.97,Math.abs(d[1]))*clamp((190-p.temperatureK)/90);
   const hematite=clamp(p.ironFraction*.72+dust*.28);
   height+=(dust-.5)*.018+basalt*tectonic*.012;
   color=[.19+hematite*.31+dust*.08,.075+hematite*.12+dust*.035,.035+hematite*.045+dust*.02];
   color=[color[0]+polar*.48,color[1]+polar*.48,color[2]+polar*.46];
   material=polar>.35?15:basalt>.72?19:14;rough=.86;break;
  }
  case 'io':{
   const sulfur=smooth(.34,.72,fbm([d[0]*12,d[1]*12,d[2]*12],seed+2351,4));
   const hot=smooth(.7,.91,fbm([d[0]*22,d[1]*22,d[2]*22],seed+2357,4)),silicate=1-sulfur;
   height+=hot*.055+volcanic*.025;
   color=[.52+.32*sulfur+.28*hot,.24+.48*sulfur+.12*hot,.045+.12*sulfur+.025*hot];
   color=[color[0]*silicate+.08*silicate,color[1]*silicate+.055*silicate,color[2]*silicate+.04*silicate];
   material=hot>.7?18:sulfur>.58?11:5;rough=.62;break;
  }
  case 'europa':{
   const lineae=smooth(.62,.86,1-Math.abs(fbm([d[0]*28,d[1]*28,d[2]*28],seed+2363,4)-.5)*2);
   const chaos=smooth(.61,.88,fbm([d[0]*7,d[1]*7,d[2]*7],seed+2369,4));
   const salt=smooth(.55,.82,fbm([d[0]*18,d[1]*18,d[2]*18],seed+2371,3));
   height+=lineae*.018+chaos*.028;
   color=[.64+chaos*.13+salt*.08,.78-lineae*.14+salt*.025,.88-lineae*.18+salt*.015];
   color=[color[0]+lineae*.12,color[1]-lineae*.045,color[2]-lineae*.025];
   material=lineae>.58?16:salt>.65?11:4;rough=.28;break;
  }
  case 'ganymede':{
   const grooved=smooth(.48,.78,1-Math.abs(fbm([d[0]*19,d[1]*19,d[2]*19],seed+2381,4)-.5)*2);
   const darkTerrain=smooth(.42,.7,fbm([d[0]*5,d[1]*5,d[2]*5],seed+2383,4));
   height+=grooved*.035-generatorParams.impactRetention*.012;
   color=[.52+grooved*.16-darkTerrain*.2,.57+grooved*.17-darkTerrain*.19,.62+grooved*.18-darkTerrain*.17];
   material=grooved>.6?16:4;rough=.42+darkTerrain*.18;break;
  }
  case 'callisto':{
   const cratered=smooth(.32,.68,fbm([d[0]*9,d[1]*9,d[2]*9],seed+2391,5));
   const basin=smooth(.62,.86,fbm([d[0]*2.8,d[1]*2.8,d[2]*2.8],seed+2393,4));
   height-=cratered*generatorParams.impactRetention*.035;height+=basin*.012;
   color=[.25+cratered*.12,.23+cratered*.11,.21+cratered*.1];
   material=basin>.68?16:4;rough=.86;break;
  }
  case 'titan':{
   const tholin=smooth(.34,.7,fbm([d[0]*4.5,d[1]*4.5,d[2]*4.5],seed+2401,4));
   const dune=fbm([d[0]*39,d[1]*12,d[2]*39],seed+2407,4);
   const lake=smooth(.72,.91,fbm([d[0]*8,d[1]*8,d[2]*8],seed+2411,4))*(1-smooth(96,110,p.temperatureK));
   height+=(dune-.5)*.025-lake*.008;
   color=[.31+tholin*.22+dune*.06,.19+tholin*.12+dune*.045,.085+tholin*.055+dune*.025];
   color=[color[0]*(1-lake*.82),color[1]*(1-lake*.76),color[2]*(1-lake*.62)];
   material=lake>.35?12:tholin>.58?13:6;rough=lake>.35?.08:.82;break;
  }
  case 'enceladus':{
   const tiger=smooth(.68,.9,1-Math.abs(fbm([d[0]*34,d[1]*34,d[2]*34],seed+2421,4)-.5)*2);
   const plumeDeposit=smooth(.56,.82,fbm([d[0]*11,d[1]*11,d[2]*11],seed+2423,4));
   height+=tiger*.032+generatorParams.cryovolcanicActivity*.018;
   color=[.78+plumeDeposit*.15,.84+plumeDeposit*.12,.91+plumeDeposit*.08];
   color=[color[0]-tiger*.1,color[1]-tiger*.035,color[2]+tiger*.015];
   material=tiger>.55?16:15;rough=.24;break;
  }
  case 'iapetus':{
   const darkLeading=smooth(.08,.82,d[0]*.5+d[2]*.5+fbm([d[0]*3,d[1]*3,d[2]*3],seed+2431,3)*.18);
   const ridge=Math.exp(-Math.pow(d[1]/.12,2));
   height+=ridge*.035;
   color=[.72-darkLeading*.54+ridge*.05,.74-darkLeading*.55+ridge*.045,.78-darkLeading*.57+ridge*.035];
   material=darkLeading>.55?13:4;rough=.58;break;
  }
  case 'miranda':{
   const corona=smooth(.55,.82,fbm([d[0]*5,d[1]*5,d[2]*5],seed+2441,4));
   const chevron=1-Math.abs(fbm([d[0]*22,d[1]*22,d[2]*22],seed+2447,4)-.5)*2;
   height+=corona*.065+chevron*tectonic*.025;
   color=[.42+corona*.24,.44+corona*.25,.49+corona*.27];
   material=corona>.62?16:4;rough=.48;break;
  }
  case 'triton':{
   const nitrogenFrost=smooth(.62,.9,fbm([d[0]*4,d[1]*4,d[2]*4],seed+2451,4));
   const cantaloupe=1-Math.abs(fbm([d[0]*13,d[1]*13,d[2]*13],seed+2453,4)-.5)*2;
   height+=cantaloupe*.018-nitrogenFrost*.012;
   color=[.42+nitrogenFrost*.38,.34+nitrogenFrost*.39,.31+nitrogenFrost*.4];
   material=nitrogenFrost>.55?15:16;rough=.32;break;
  }
 }
 // Earth-specific ocean, vegetation and arid-region signature; mirrored in Rust/WASM.
 if(p.bodyId.toLowerCase()==='earth'){
  const ocean=1-smooth(.43,.57,macro+regional*.12);
  const vegetation=p.lifeEnabled&&p.waterFraction>.2&&p.temperatureK>=240&&p.temperatureK<=330&&p.pressurePa>=1000
   ?smooth(.42,.68,fbm([d[0]*5.7,d[1]*5.7,d[2]*5.7],seed+2333,4))*(1-frost):0;
  const arid=smooth(.58,.78,fbm([d[0]*9,d[1]*9,d[2]*9],seed+2339,4));
  color=[color[0]*(1-ocean*.72),color[1]*(1-ocean*.62),color[2]*(1-ocean*.28)];
  color=[color[0]*(1-vegetation*.42)+vegetation*.035,color[1]*(1-vegetation*.28)+vegetation*.19,color[2]*(1-vegetation*.48)+vegetation*.055];
  color=[color[0]+arid*.13,color[1]+arid*.075,color[2]+arid*.025];
  if(ocean>.55){material=3;rough=.16;}else if(vegetation>.42){material=17;rough=.82;}else{material=arid>.62?6:2;}
 }
 // One body-space mineral-vein field stays continuous across all geodesic faces and LODs.
 const veinField=fbm([d[0]*33,d[1]*33,d[2]*33],seed+1987,4);
 const veinContour=1-Math.abs(veinField-.5)*2;
 const veinNetwork=smooth(.78,.96,veinContour);
 const mineralExposure=.35+boundary*.65;
 const ironVein=veinNetwork*clamp((p.ironFraction-.16)*2.2)*(.3+generatorParams.crustalComplexity*.7)*mineralExposure;
 const sulfurVein=veinNetwork*clamp((p.sulfurFraction-.06)*3)*(.3+volcanic*.45+generatorParams.cryovolcanicActivity*.25)*mineralExposure;
 // Water-rock alteration forms broad halos around active mineralized fractures.
 const alterationActivity=clamp(p.waterFraction*(.25+p.tectonicActivity*.55+p.volcanicActivity*.2)*(1-p.iceFraction*.85));
 const alterationHalo=smooth(.42,.78,veinContour)*alterationActivity;
 const hydrothermalActivity=clamp(alterationActivity*(.35+p.tectonicActivity*.35+p.volcanicActivity*.3));
 const quartzDeposit=veinNetwork*hydrothermalActivity*clamp((p.silicateFraction-.28)*2.2)*clamp((p.waterFraction-.08)*2.4);
 const ironHydrothermal=veinNetwork*hydrothermalActivity*clamp((p.ironFraction-.18)*2.4)*clamp((.72-p.sulfurFraction)*1.8);
 const sulfideHydrothermal=veinNetwork*hydrothermalActivity*clamp((p.sulfurFraction-.035)*4.2)*clamp((p.ironFraction-.08)*1.8);
 color=[
  clamp(color[0]+ironVein*.105+sulfurVein*.16),
  clamp(color[1]+ironVein*.045+sulfurVein*.105),
  clamp(color[2]+ironVein*.012-sulfurVein*.035)
 ];
 const alterationBlend=alterationHalo*.14;
 color=[color[0]+(.62-color[0])*alterationBlend,color[1]+(.43-color[1])*alterationBlend,color[2]+(.22-color[2])*alterationBlend];
 height-=alterationHalo*alterationActivity*.0015;
 height+=ironVein*.004+sulfurVein*.003+quartzDeposit*.002+ironHydrothermal*.003+sulfideHydrothermal*.003;
 rough=clamp(rough+ironVein*.18+sulfurVein*.12+alterationHalo*.035);
 if(sulfideHydrothermal>.24&&(material===1||material===5||material===11)){material=23;color=[color[0]+sulfideHydrothermal*.13,color[1]+sulfideHydrothermal*.105,color[2]+sulfideHydrothermal*.035];}
 else if(quartzDeposit>.26&&(material===1||material===14)){material=21;color=[color[0]+quartzDeposit*.17,color[1]+quartzDeposit*.18,color[2]+quartzDeposit*.19];}
 else if(ironHydrothermal>.24&&(material===1||material===14)){material=22;color=[color[0]+ironHydrothermal*.16,color[1]+ironHydrothermal*.075,color[2]+ironHydrothermal*.025];}
 // Carbonate is a bounded geological proxy, not a measured calcium/carbonate abundance.
 // Liquid-water availability, silicate host potential, volatile supply and exposure gate deposits.
 const liquidWaterAvailability=p.waterFraction*(1-p.iceFraction*.9)*smooth(245,330,p.temperatureK)*(.35+smooth(1000,100000,p.pressurePa)*.65);
 const carbonateSourceProxy=clamp((p.silicateFraction-.28)*1.8)*clamp(.25+p.volatileFraction*2.5);
 const carbonateExposure=.3+p.erosion*.45+p.tectonicActivity*.25;
 const carbonatePotential=clamp(liquidWaterAvailability*carbonateSourceProxy*carbonateExposure);
 const carbonateLens=smooth(.48,.76,regional)*(.35+.65*smooth(.25,.62,macro));
 const carbonateDeposit=carbonatePotential*carbonateLens;
 if(carbonateDeposit>.045&&(material===1||material===2||material===4||material===6||material===14)){
  material=24;
  color=[color[0]+(.78-color[0])*carbonateDeposit*.42,color[1]+(.72-color[1])*carbonateDeposit*.42,color[2]+(.56-color[2])*carbonateDeposit*.42];
  height+=carbonateDeposit*.0028-carbonateDeposit*p.erosion*.00045;
  rough=clamp(rough+carbonateDeposit*.12);
 }
 // Evaporites require surface liquid water followed by net evaporation; species are proxies,
 // because the current body catalogue does not expose measured sulfate, sodium or chloride abundances.
 const evaporativeStress=smooth(270,330,p.temperatureK)*(1-smooth(1e6,1e7,p.pressurePa));
 const evaporationPotential=clamp(liquidWaterAvailability*evaporativeStress*(.35+.65*p.erosion));
 // Residual wet exposure dissolves salts; wind activity abrades exposed crusts.
 // This is an environmental preservation proxy, not a time-stepped geology simulation.
 const evaporiteWetExposure=liquidWaterAvailability*(1-evaporativeStress*.72);
 const evaporiteRetention=evaporiteRetentionFactor(evaporiteWetExposure,generatorParams.windActivity,p.iceFraction);
 const evaporiteWeathering=1-evaporiteRetention;
 const evaporiteLens=smooth(.43,.73,regional)*(.4+.6*smooth(.22,.58,macro));
 const sulfateSourceProxy=clamp(p.sulfurFraction*4+p.volatileFraction*1.8);
 const mixedSaltSourceProxy=clamp(p.volatileFraction*2.2+p.silicateFraction*.45);
 const sulfateDeposit=evaporationPotential*sulfateSourceProxy*evaporiteLens*evaporiteRetention;
 const mixedSaltDeposit=evaporationPotential*mixedSaltSourceProxy*evaporiteLens*evaporiteRetention;
 const evaporiteHost=material===1||material===2||material===4||material===6||material===14||material===24;
 if(evaporiteHost&&sulfateDeposit>.0025){
  material=25;
  color=[color[0]+(.82-color[0])*sulfateDeposit*.65,color[1]+(.78-color[1])*sulfateDeposit*.65,color[2]+(.66-color[2])*sulfateDeposit*.65];
  height+=sulfateDeposit*.0022-sulfateDeposit*p.erosion*.00025;
  rough=clamp(rough+sulfateDeposit*.16);
 }else if(evaporiteHost&&mixedSaltDeposit>.006){
  material=26;
  color=[color[0]+(.84-color[0])*mixedSaltDeposit*.58,color[1]+(.88-color[1])*mixedSaltDeposit*.58,color[2]+(.94-color[2])*mixedSaltDeposit*.58];
  height+=mixedSaltDeposit*.0015-mixedSaltDeposit*p.erosion*.00018;
  rough=clamp(rough-mixedSaltDeposit*.08);
 }
 if(material===25||material===26){
  // Weathered deposits become thinner, duller and more granular before the host is exposed.
  color=[color[0]*(1-evaporiteWeathering*.10),color[1]*(1-evaporiteWeathering*.14),color[2]*(1-evaporiteWeathering*.18)];
  height-=evaporiteWeathering*.00045;
  rough=clamp(rough+evaporiteWeathering*.075);
 }
 // Carbonate dissolution and iron/sulfide oxidation use a bounded environmental proxy.
 const mineralWeathering=mineralWeatheringFactor(liquidWaterAvailability,atmosphericWeathering,generatorParams.windActivity,p.iceFraction);
 if(material===24){
  const blend=mineralWeathering*.14;
  color=[color[0]+(.38-color[0])*blend,color[1]+(.34-color[1])*blend,color[2]+(.28-color[2])*blend];
  height-=mineralWeathering*.00065;
  rough=clamp(rough+mineralWeathering*.06);
 }else if(material===22){
  const blend=mineralWeathering*.12;
  color=[color[0]+(.52-color[0])*blend,color[1]+(.24-color[1])*blend,color[2]+(.10-color[2])*blend];
  height-=mineralWeathering*.00022;
  rough=clamp(rough+mineralWeathering*.04);
 }else if(material===23){
  const blend=mineralWeathering*.16;
  color=[color[0]+(.48-color[0])*blend,color[1]+(.36-color[1])*blend,color[2]+(.19-color[2])*blend];
  height-=mineralWeathering*.00038;
  rough=clamp(rough+mineralWeathering*.07);
 }
 // Weathering products can migrate and reprecipitate as thin secondary mineral coatings.
 // These are bounded visual proxies; no unmodelled dissolved-ion chemistry is assumed.
 const secondaryHost=material===1||material===2||material===4||material===6||material===14||material===24;
 const carbonateReprecipitation=secondaryPrecipitationFactor(mineralWeathering,evaporativeStress,carbonateSourceProxy,carbonateLens,generatorParams.windActivity);
 if(secondaryHost&&material!==25&&material!==26&&carbonateReprecipitation>.0018){
  const blend=clamp(carbonateReprecipitation*7,0,.16);
  color=[color[0]+(.78-color[0])*blend,color[1]+(.74-color[1])*blend,color[2]+(.62-color[2])*blend];
  height+=carbonateReprecipitation*.002;
  rough=clamp(rough+carbonateReprecipitation*.06);
  material=24;
 }
 const ironSourceProxy=clamp(p.ironFraction*1.4),ironLens=smooth(.38,.68,regional)*(.45+.55*smooth(.28,.62,macro));
 const ironStaining=secondaryPrecipitationFactor(mineralWeathering,atmosphericWeathering,ironSourceProxy,ironLens,generatorParams.windActivity);
 if(secondaryHost&&material!==25&&material!==26&&ironStaining>.004){
  const blend=clamp(ironStaining*7,0,.18);
  color=[color[0]+(.58-color[0])*blend,color[1]+(.28-color[1])*blend,color[2]+(.12-color[2])*blend];
  height+=ironStaining*.0008;
  rough=clamp(rough+ironStaining*.035);
  if(ironStaining>.018&&material!==24)material=22;
 }
 const sulfateReprecipitation=secondaryPrecipitationFactor(mineralWeathering,evaporativeStress,sulfateSourceProxy,evaporiteLens,generatorParams.windActivity);
 if(secondaryHost&&material!==25&&material!==26&&sulfateReprecipitation>.0022){
  const blend=clamp(sulfateReprecipitation*8,0,.22);
  color=[color[0]+(.84-color[0])*blend,color[1]+(.80-color[1])*blend,color[2]+(.69-color[2])*blend];
  height+=sulfateReprecipitation*.0018;
  rough=clamp(rough+sulfateReprecipitation*.08);
  material=25;
 }
 if(p.kind!=='gas-giant'&&p.kind!=='ice-giant'&&p.bodyId!=='moon'){
  // Material relief shares the height field used to derive normals, preserving page/LOD seams.
  height+=materialRelief(material,materialProvince,detail,frost,volcanic,micro);
  height+=materialDirectionalRelief(d,seed,material);
 }
 rough=materialRoughness(material,rough,detail,frost,volcanic);
 color=enrichPalette(color,d,p,material);
 return{color,height,rough,material};
}
function atmosphereSample(d:Vec3,p:SurfaceProfile):{color:[number,number,number];height:number;rough:number;material:number}{
 const latitude=d[1],seed=p.seed;
 if(p.bodyId.toLowerCase()==='sun'){
  const granulation=fbm([d[0]*92,d[1]*92,d[2]*92],seed+701,3),cellDetail=fbm([d[0]*218,d[1]*218,d[2]*218],seed+733,2),plume=fbm([d[0]*13,d[1]*13,d[2]*13],seed+761,4);
  const brightness=clamp(.58+granulation*.34+cellDetail*.08+plume*.05),color:[number,number,number]=[brightness,clamp(brightness*(.72+granulation*.12)),clamp(brightness*(.36+cellDetail*.12))];
  return{color,height:(granulation-.5)*.012+(cellDetail-.5)*.003,rough:clamp(.22+cellDetail*.28),material:18};
 }
 const flow=fbm([d[0]*5,d[1]*17,d[2]*5],seed+301,5);
 const cloud=fbm([d[0]*19,d[1]*39,d[2]*19],seed+331,4);
 const vortex=fbm([d[0]*8+flow,d[1]*5,d[2]*8-flow],seed+367,5);
 const jet=Math.sin((latitude*(p.kind==='gas-giant'?38:25)+flow*.13)*Math.PI*2);
 const bands=smooth(-.4,.55,jet+(flow-.5)*.8),storm=smooth(.67,.9,cloud+vortex*.18);
 let color:[number,number,number],rough:number;
 if(p.bodyId==='saturn'){color=[.48+bands*.22+storm*.08,.36+bands*.18+storm*.04,.22+bands*.12];rough=.76;}
 else if(p.bodyId==='jupiter'){color=[.28+bands*.42+storm*.22,.16+bands*.28+storm*.08,.09+bands*.17];rough=.72;}
 else if(p.bodyId==='uranus'){color=[.12+bands*.08+cloud*.08,.36+bands*.2+cloud*.08,.48+bands*.24+cloud*.1];rough=.7;}
 else{color=[.045+bands*.1+storm*.12,.12+bands*.18+storm*.14,.32+bands*.3+storm*.2];rough=.68;}
 const compositionBlue=clamp(p.volatileFraction*.42),compositionHaze=clamp(p.sulfurFraction*.35+p.volatileFraction*.18);
 color=[color[0]*(1-compositionBlue*.18)+compositionHaze*.035,color[1]*(1-compositionHaze*.08)+compositionBlue*.045,color[2]*(1-compositionBlue*.12)+compositionBlue*.075];
 const cloudTop=(bands-.5)*.01+(storm-.35)*.02+(flow-.5)*.004,stormRoughness=clamp(rough+storm*.18-cloud*.12),material=storm>.42?12:bands>.5?11:10;
 return{color:enrichPalette(color,d,p,material),height:cloudTop,rough:stormRoughness,material};
}
function atmosphericAltitudeLimitM(p:SurfaceProfile):number{
 return Math.max(10,Math.min(50000,p.meanRadiusM*.003));
}

/** Conservative solid-surface relief envelope shared by global sampling and tile generation. */
export function surfaceHeightEnvelope(profile:SurfaceProfile):{readonly minHeightM:number;readonly maxHeightM:number}{
 const model=createSurfaceGeometryModel(profile);
 return Object.freeze({minHeightM:-model.negativeReliefLimitM,maxHeightM:model.positiveReliefLimitM});
}

export interface GlobalSurfaceSample {
 readonly albedo:readonly [number,number,number];
 readonly heightM:number;
 readonly roughness:number;
 readonly materialId:number;
}

function sampleGlobalSurfaceWithContext(direction:Vec3,profile:SurfaceProfile,plateSet:Plate[],geometry:ReturnType<typeof createSurfaceGeometryModel>):GlobalSurfaceSample{
 const d=normalize3(direction);
 const sample=geometry.hasSolidSurface?geologicalSample(d,profile,plateSet):atmosphereSample(d,profile);
 const heightM=geometry.hasSolidSurface
  ?surfaceHeightToMeters(sample.height,geometry)
  :clamp(sample.height*atmosphericAltitudeLimitM(profile),-atmosphericAltitudeLimitM(profile),atmosphericAltitudeLimitM(profile));
 return{albedo:sample.color,heightM,roughness:clamp(sample.rough),materialId:sample.material};
}

/** Canonical body-space height/material sampler shared with the geodesic tile generator. */
export function sampleGlobalSurfaceDirection(direction:Vec3,profile:SurfaceProfile):GlobalSurfaceSample{
 if(!direction.every(Number.isFinite)||Math.hypot(...direction)<1e-12)throw new RangeError('Global surface direction must be finite and non-zero.');
 const geometry=createSurfaceGeometryModel(profile);
 const plateSet=geometry.hasSolidSurface?plates(profile.seed,profile):[];
 return sampleGlobalSurfaceWithContext(direction,profile,plateSet,geometry);
}

export function surfaceTileKey(request:SurfaceTileRequest):string{
 const p=request.profile,t=request.tile;
 // Канонічний порядок полів робить ключ стабільним і враховує всі параметри генерації.
 // JSON-структура використовується без lossy-хешування: різні профілі не зливаються в один ключ.
 return JSON.stringify({
  planetId:request.planetId,
  requestSeed:request.seed,
  profile:{
   bodyId:p.bodyId,seed:p.seed,kind:p.kind,massKg:p.massKg,meanRadiusM:p.meanRadiusM,
   gravityMS2:p.gravityMS2,temperatureK:p.temperatureK,pressurePa:p.pressurePa,
   waterFraction:p.waterFraction,iceFraction:p.iceFraction,ironFraction:p.ironFraction,
   silicateFraction:p.silicateFraction,volatileFraction:p.volatileFraction,sulfurFraction:p.sulfurFraction,
   tectonicActivity:p.tectonicActivity,volcanicActivity:p.volcanicActivity,erosion:p.erosion,
   age:p.age,lifeEnabled:p.lifeEnabled,rotationPeriodSeconds:p.rotationPeriodSeconds,algorithmVersion:p.algorithmVersion
  },
  tile:{face:t.face,path:t.path,level:t.level},
  resolution:request.resolution,
  gutter:request.gutter??2
 });
}
export function generateSurfaceTile(request:SurfaceTileRequest):SurfaceTileData{
 const started=performanceNow(),{tile,resolution,profile}=request,gutter=request.gutter??2;
 if(!Number.isInteger(resolution)||resolution<8||resolution>1024)throw new RangeError('Surface tile resolution must be in [8, 1024].');
 if(!Number.isInteger(gutter)||gutter<0||gutter>16)throw new RangeError('Surface tile gutter must be in [0, 16].');
 const width=resolution+2*gutter,count=width*width;
 const albedo=new Uint8Array(count*4),normal=new Uint8Array(count*3),height=new Float32Array(count),roughness=new Uint8Array(count),materialId=new Uint8Array(count);
 const resolved=resolveGeoTile(tile),geometry=createSurfaceGeometryModel(profile);
 const plateSet=geometry.hasSolidSurface?plates(request.seed,profile):[];
 // Each texel resolves through the same canonical global sampler used by direct queries.
 // Normals are then derived from the completed physical height field without resampling geology.
 const directions=new Float64Array(count*3);
 const displacedPositions=new Float64Array(count*3);
 let index=0;
 for(let row=-gutter;row<resolution+gutter;row++){
  for(let col=-gutter;col<resolution+gutter;col++){
   // Gutter продовжує глобальне сферичне поле за межі сторінки.
   const direction=surfacePageSampleDirection(resolved,col,row,resolution);
   const sample=sampleGlobalSurfaceWithContext(direction,profile,plateSet,geometry);
   const physicalHeight=sample.heightM;
   directions.set(direction,index*3);
   const radiusScale=1+physicalHeight/profile.meanRadiusM;
   displacedPositions[index*3]=direction[0]*radiusScale;
   displacedPositions[index*3+1]=direction[1]*radiusScale;
   displacedPositions[index*3+2]=direction[2]*radiusScale;
   albedo.set([Math.round(clamp(sample.albedo[0])*255),Math.round(clamp(sample.albedo[1])*255),Math.round(clamp(sample.albedo[2])*255),255],index*4);
   height[index]=physicalHeight;
   roughness[index]=Math.round(clamp(sample.roughness)*255);
   materialId[index]=sample.materialId;
   index++;
  }
 }
 // Нормаль отримується з похідних уже зміщеної геометрії, а не з повторної генерації шуму.
 // Такий підхід зберігає узгодженість Height/Normal і зменшує вартість генерації сторінки.
 for(let row=0;row<width;row++){
  for(let col=0;col<width;col++){
   const left=row*width+Math.max(0,col-1),right=row*width+Math.min(width-1,col+1);
   const up=Math.max(0,row-1)*width+col,down=Math.min(width-1,row+1)*width+col;
   const dx=[displacedPositions[right*3]-displacedPositions[left*3],displacedPositions[right*3+1]-displacedPositions[left*3+1],displacedPositions[right*3+2]-displacedPositions[left*3+2]];
   const dy=[displacedPositions[down*3]-displacedPositions[up*3],displacedPositions[down*3+1]-displacedPositions[up*3+1],displacedPositions[down*3+2]-displacedPositions[up*3+2]];
   let nx=dx[1]*dy[2]-dx[2]*dy[1],ny=dx[2]*dy[0]-dx[0]*dy[2],nz=dx[0]*dy[1]-dx[1]*dy[0];
   const offset=(row*width+col)*3,rx=directions[offset],ry=directions[offset+1],rz=directions[offset+2];
   if(nx*rx+ny*ry+nz*rz<0){nx=-nx;ny=-ny;nz=-nz;}
   const length=Math.hypot(nx,ny,nz);
   if(length<1e-12){nx=rx;ny=ry;nz=rz;}else{nx/=length;ny/=length;nz/=length;}
   normal.set([Math.round((nx*.5+.5)*255),Math.round((ny*.5+.5)*255),Math.round((nz*.5+.5)*255)],row*width*3+col*3);
  }
 }
 // Normalize normals in a narrow seam band with a fixed body-space footprint.
 // Per-page finite differences otherwise use different physical texel spacing at each LOD,
 // producing a lighting discontinuity even when both pages share the same height field.
 const seamNormalStep=1/4096;
 const seamPosition=(direction:Vec3):[number,number,number]=>{
  const sample=sampleGlobalSurfaceWithContext(direction,profile,plateSet,geometry);
  const scale=1+sample.heightM/profile.meanRadiusM;
  return[direction[0]*scale,direction[1]*scale,direction[2]*scale];
 };
 const canonicalSeamNormal=(direction:Vec3):[number,number,number]=>{
  // Adjacent face parameterizations can differ by a few floating-point ulps at
  // mathematically identical edge points. Snap more coarsely than those differences
  // before constructing the tangent frame, so both pages choose the same stencil origin.
  const canonicalDirection=normalize3([
   Math.round(direction[0]*1e6)/1e6,
   Math.round(direction[1]*1e6)/1e6,
   Math.round(direction[2]*1e6)/1e6
  ]);
  const reference:Vec3=Math.abs(canonicalDirection[1])<.9?[0,1,0]:[1,0,0];
  const tangent=normalize3(cross3(reference,canonicalDirection));
  const bitangent=normalize3(cross3(canonicalDirection,tangent));
  const offset=(axis:Vec3,sign:number):[number,number,number]=>normalize3([
   canonicalDirection[0]+axis[0]*seamNormalStep*sign,
   canonicalDirection[1]+axis[1]*seamNormalStep*sign,
   canonicalDirection[2]+axis[2]*seamNormalStep*sign
  ]);
  const plusT=seamPosition(offset(tangent,1)),minusT=seamPosition(offset(tangent,-1));
  const plusB=seamPosition(offset(bitangent,1)),minusB=seamPosition(offset(bitangent,-1));
  const dx=[plusT[0]-minusT[0],plusT[1]-minusT[1],plusT[2]-minusT[2]];
  const dy=[plusB[0]-minusB[0],plusB[1]-minusB[1],plusB[2]-minusB[2]];
  let n:[number,number,number]=[dx[1]*dy[2]-dx[2]*dy[1],dx[2]*dy[0]-dx[0]*dy[2],dx[0]*dy[1]-dx[1]*dy[0]];
  if(n[0]*canonicalDirection[0]+n[1]*canonicalDirection[1]+n[2]*canonicalDirection[2]<0)n=[-n[0],-n[1],-n[2]];
  const length=Math.hypot(...n)||1;
  return[n[0]/length,n[1]/length,n[2]/length];
 };
 const coreMax=gutter+resolution-1;
 for(let row=0;row<width;row++){
  for(let col=0;col<width;col++){
   if(col>gutter+1&&col<coreMax-1&&row>gutter+1&&row<coreMax-1)continue;
   const pixel=row*width+col,direction:[number,number,number]=[
    directions[pixel*3],directions[pixel*3+1],directions[pixel*3+2]
   ];
   const n=canonicalSeamNormal(direction);
   normal.set([Math.round((n[0]*.5+.5)*255),Math.round((n[1]*.5+.5)*255),Math.round((n[2]*.5+.5)*255)],pixel*3);
  }
 }
 return{key:surfaceTileKey(request),resolution,gutter,albedo,normal,height,roughness,materialId,generationMs:Math.max(0,performanceNow()-started)};
}
function normalize3(v:Vec3):[number,number,number]{const length=Math.sqrt(v[0]*v[0]+v[1]*v[1]+v[2]*v[2])||1;return[v[0]/length,v[1]/length,v[2]/length];}
function cross3(a:Vec3,b:Vec3):[number,number,number]{return[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];}

function performanceNow():number{return typeof performance!=='undefined'?performance.now():Date.now();}
