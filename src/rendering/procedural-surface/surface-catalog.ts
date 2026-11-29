import { stableSeed } from './noise.ts';
import type { SurfaceClass, SurfaceGenerationProfile, SurfaceMaterial } from './surface-types.ts';

export interface SurfacePalette {
 readonly id:string; readonly name:string; readonly families:readonly SurfaceClass[];
 readonly shadow:readonly [number,number,number]; readonly base:readonly [number,number,number];
 readonly accent:readonly [number,number,number]; readonly highlight:readonly [number,number,number];
 readonly saturation:number; readonly contrast:number;
}
export interface SurfaceMaterialDefinition {
 readonly id:SurfaceMaterial; readonly label:string; readonly category:'mineral'|'volcanic'|'sand'|'ice'|'liquid'|'atmosphere'|'organic'|'exotic';
 readonly roughness:number; readonly emissive:boolean; readonly solid:boolean; readonly requiresExtremeConditions?:boolean; readonly defaultEligible?:boolean;
}
const families:readonly SurfaceClass[]=['rocky','oceanic','desert','icy','volcanic','dense-atmosphere','gas-giant','ice-giant','airless-moon','icy-moon','volcanic-moon'];
export const SURFACE_PALETTES:readonly SurfacePalette[]=[
 {id:'basalt-charcoal',name:'Charcoal basalt',families:['rocky','airless-moon','volcanic-moon'],shadow:[.035,.04,.052],base:[.24,.25,.28],accent:[.48,.28,.19],highlight:[.72,.66,.56],saturation:1.18,contrast:1.16},
 {id:'iron-rust',name:'Iron oxide and rust',families:['rocky','desert','airless-moon'],shadow:[.09,.035,.025],base:[.48,.19,.095],accent:[.76,.34,.13],highlight:[.91,.62,.32],saturation:1.2,contrast:1.12},
 {id:'ochre-dunes',name:'Golden ochre dunes',families:['desert','rocky'],shadow:[.12,.065,.025],base:[.58,.34,.12],accent:[.82,.55,.22],highlight:[.96,.79,.46],saturation:1.18,contrast:1.1},
 {id:'white-salt',name:'White mineral salt',families:['desert','rocky','icy'],shadow:[.22,.23,.25],base:[.66,.67,.64],accent:[.83,.78,.63],highlight:[.98,.96,.87],saturation:1.08,contrast:1.12},
 {id:'black-sand',name:'Dark volcanic sand',families:['desert','volcanic','volcanic-moon'],shadow:[.018,.02,.025],base:[.12,.105,.095],accent:[.28,.17,.12],highlight:[.52,.39,.28],saturation:1.22,contrast:1.2},
 {id:'copper-mineral',name:'Copper minerals',families:['rocky','volcanic'],shadow:[.07,.035,.03],base:[.38,.17,.11],accent:[.68,.32,.17],highlight:[.88,.61,.34],saturation:1.22,contrast:1.15},
 {id:'red-desert',name:'Red desert',families:['desert','rocky'],shadow:[.11,.025,.025],base:[.55,.105,.065],accent:[.82,.24,.11],highlight:[.98,.55,.27],saturation:1.24,contrast:1.14},
 {id:'violet-mineral',name:'Violet mineral',families:['rocky','desert','icy'],shadow:[.055,.035,.09],base:[.27,.17,.39],accent:[.52,.3,.65],highlight:[.78,.62,.86],saturation:1.2,contrast:1.13},
 {id:'glacier-cyan',name:'Glacier cyan',families:['icy','icy-moon'],shadow:[.045,.13,.2],base:[.25,.55,.68],accent:[.42,.78,.86],highlight:[.84,.96,.98],saturation:1.17,contrast:1.14},
 {id:'nitrogen-frost',name:'Nitrogen frost',families:['icy','icy-moon'],shadow:[.14,.2,.29],base:[.49,.64,.78],accent:[.72,.83,.91],highlight:[.96,.98,1],saturation:1.1,contrast:1.12},
 {id:'hydrocarbon-dark',name:'Hydrocarbon dark',families:['icy','icy-moon','dense-atmosphere'],shadow:[.018,.025,.035],base:[.075,.09,.11],accent:[.18,.14,.095],highlight:[.42,.32,.2],saturation:1.12,contrast:1.22},
 {id:'ocean-teal',name:'Deep teal ocean',families:['oceanic','icy'],shadow:[.008,.035,.07],base:[.015,.22,.28],accent:[.025,.49,.52],highlight:[.24,.78,.72],saturation:1.24,contrast:1.18},
 {id:'sulfur-volcanic',name:'Sulfur volcanic',families:['volcanic','volcanic-moon'],shadow:[.1,.035,.012],base:[.52,.31,.025],accent:[.91,.66,.035],highlight:[1,.91,.22],saturation:1.25,contrast:1.2},
 {id:'lava-glow',name:'Molten lava',families:['volcanic','volcanic-moon'],shadow:[.035,.012,.012],base:[.42,.035,.008],accent:[.94,.18,.012],highlight:[1,.72,.08],saturation:1.28,contrast:1.24},
 {id:'gas-amber',name:'Gas giant amber',families:['gas-giant'],shadow:[.13,.065,.035],base:[.48,.27,.12],accent:[.78,.48,.23],highlight:[.96,.78,.48],saturation:1.18,contrast:1.16},
 {id:'gas-rose',name:'Gas giant rose',families:['gas-giant'],shadow:[.13,.045,.055],base:[.48,.19,.2],accent:[.76,.38,.36],highlight:[.94,.68,.57],saturation:1.16,contrast:1.15},
 {id:'ice-giant-blue',name:'Ice giant blue',families:['ice-giant'],shadow:[.015,.06,.14],base:[.045,.28,.52],accent:[.08,.55,.78],highlight:[.52,.86,.96],saturation:1.2,contrast:1.18},
 {id:'stellar-blue-white',name:'Stellar blue-white',families:[],shadow:[.18,.25,.42],base:[.56,.7,.94],accent:[.8,.88,1],highlight:[1,1,1],saturation:1.12,contrast:1.08},
 {id:'stellar-yellow',name:'Stellar yellow',families:[],shadow:[.28,.12,.025],base:[.86,.53,.13],accent:[1,.79,.32],highlight:[1,.96,.72],saturation:1.12,contrast:1.08},
 {id:'stellar-red',name:'Stellar red',families:[],shadow:[.22,.025,.012],base:[.68,.13,.035],accent:[.94,.34,.08],highlight:[1,.68,.32],saturation:1.16,contrast:1.1}
];
export const SURFACE_MATERIALS:readonly SurfaceMaterialDefinition[]=[
 {id:'silicate-rock',label:'Silicate rock',category:'mineral',roughness:.82,emissive:false,solid:true},
 {id:'iron-oxide',label:'Iron oxide',category:'mineral',roughness:.78,emissive:false,solid:true},
 {id:'metal-rich-rock',label:'Metal-rich rock',category:'mineral',roughness:.48,emissive:false,solid:true},
 {id:'sand',label:'Mineral sand and regolith',category:'sand',roughness:.94,emissive:false,solid:true},
 {id:'basalt',label:'Basalt',category:'mineral',roughness:.86,emissive:false,solid:true},
 {id:'water',label:'Liquid water / brine',category:'liquid',roughness:.08,emissive:false,solid:false},
 {id:'water-ice',label:'Water ice',category:'ice',roughness:.28,emissive:false,solid:true},
 {id:'volatile-ice',label:'Mixed volatile frost',category:'ice',roughness:.3,emissive:false,solid:true},
 {id:'lava',label:'Exposed lava flow',category:'volcanic',roughness:.52,emissive:true,solid:false},
 {id:'sulfur',label:'Sulfur / sulfur compounds',category:'exotic',roughness:.68,emissive:false,solid:true},
 {id:'hydrocarbon',label:'Liquid methane / ethane / hydrocarbons',category:'liquid',roughness:.12,emissive:false,solid:false},
 {id:'cloud',label:'Atmospheric cloud / condensate',category:'atmosphere',roughness:.72,emissive:false,solid:false},
 {id:'magma',label:'Exposed magma reservoir',category:'volcanic',roughness:.46,emissive:true,solid:false},
 {id:'obsidian',label:'Obsidian / glassy cooled lava',category:'volcanic',roughness:.18,emissive:false,solid:true},
 {id:'ammonia-ice',label:'Ammonia ice / hydrate',category:'ice',roughness:.32,emissive:false,solid:true},
 {id:'nitrogen-ice',label:'Nitrogen ice',category:'ice',roughness:.22,emissive:false,solid:true},
 {id:'methane-ice',label:'Methane ice',category:'ice',roughness:.24,emissive:false,solid:true},
 {id:'ethane-ice',label:'Ethane ice',category:'ice',roughness:.25,emissive:false,solid:true},
 {id:'dry-ice',label:'Dry ice (solid CO2)',category:'ice',roughness:.34,emissive:false,solid:true},
 {id:'liquid-hydrogen',label:'Liquid hydrogen (extreme-pressure/temperature preset only)',category:'liquid',roughness:.035,emissive:false,solid:false,requiresExtremeConditions:true,defaultEligible:false},
 {id:'liquid-helium',label:'Liquid helium (extreme cryogenic preset only)',category:'liquid',roughness:.025,emissive:false,solid:false,requiresExtremeConditions:true,defaultEligible:false},
 {id:'liquid-carbon-dioxide',label:'Liquid carbon dioxide (high-pressure preset)',category:'liquid',roughness:.11,emissive:false,solid:false,requiresExtremeConditions:true,defaultEligible:false},
 {id:'brine',label:'Saline liquid / brine',category:'liquid',roughness:.1,emissive:false,solid:false},
 {id:'ammonia-water',label:'Ammonia-water cryogenic liquid',category:'liquid',roughness:.12,emissive:false,solid:false},
 {id:'sulfur-melt',label:'Molten sulfur',category:'volcanic',roughness:.32,emissive:true,solid:false},
 {id:'sulfur-dioxide-frost',label:'Sulfur dioxide frost',category:'ice',roughness:.38,emissive:false,solid:true},
 {id:'organic-tholin',label:'Tholin / organic deposits',category:'organic',roughness:.76,emissive:false,solid:true},
 {id:'vegetation',label:'Vegetation / forest cover (life profile only)',category:'organic',roughness:.88,emissive:false,solid:true},
 {id:'salt-deposit',label:'Salt / evaporite deposits',category:'exotic',roughness:.7,emissive:false,solid:true},
 {id:'carbon-graphite',label:'Carbon / graphite',category:'exotic',roughness:.42,emissive:false,solid:true},
 {id:'crystal',label:'Crystalline mineral deposits',category:'exotic',roughness:.2,emissive:false,solid:true},
 {id:'metallic-crust',label:'Metallic crust',category:'exotic',roughness:.35,emissive:false,solid:true},
 {id:'fractured-crust',label:'Fractured crust / tectonic material',category:'mineral',roughness:.9,emissive:false,solid:true}
];
export function paletteForProfile(profile:SurfaceGenerationProfile):SurfacePalette{
 const candidates=SURFACE_PALETTES.filter(p=>p.families.includes(profile.class));
 const pool=candidates.length?candidates:SURFACE_PALETTES.filter(p=>!p.id.startsWith('stellar-'));
 const index=stableSeed(profile.seed^stableSeed(profile.id))%pool.length;
 return pool[index];
}
export function applySurfacePalette(color:readonly [number,number,number],profile:SurfaceGenerationProfile,material:SurfaceMaterial):[number,number,number]{
 const palette=paletteForProfile(profile),seed=stableSeed(profile.seed+':'+material),variation=((seed%1001)/1000-.5)*.12;
 const luma=color[0]*.2126+color[1]*.7152+color[2]*.0722;
 const ramp=(profile.class==='gas-giant'||profile.class==='ice-giant') ? .22 : .12;
 return color.map((channel,index)=>{
  const chroma=(channel-luma)*palette.saturation;
  const tint=(palette.base[index]-0.35)*ramp+variation*(index===0?1:index===1?.35:-.45);
  const contrasted=.5+(luma-.5)*palette.contrast;
  return clamp(contrasted+chroma+tint,0,1);
 }) as [number,number,number];
}
function clamp(v:number,min=0,max=1):number{return Math.max(min,Math.min(max,v));}

export interface AtmosphericComponentDefinition {
 readonly id:string; readonly formula:string; readonly role:'bulk-gas'|'greenhouse'|'cloud-precursor'|'photochemical-haze'|'trace-gas';
 readonly mayCondense:boolean; readonly visualNote:string;
}
/** Atmospheric composition metadata; these entries are not direct pigment colours. */
export const ATMOSPHERIC_COMPONENTS:readonly AtmosphericComponentDefinition[]=[
 {id:'hydrogen',formula:'H2',role:'bulk-gas',mayCondense:true,visualNote:'Nearly colourless gas; affects opacity and thermodynamics, not a blue pigment.'},
 {id:'helium',formula:'He',role:'bulk-gas',mayCondense:false,visualNote:'Nearly colourless gas; contributes to bulk composition and pressure.'},
 {id:'nitrogen',formula:'N2',role:'bulk-gas',mayCondense:true,visualNote:'Nearly colourless gas; nitrogen ice/frost may form under cold conditions.'},
 {id:'oxygen',formula:'O2',role:'trace-gas',mayCondense:true,visualNote:'Gas absorption depends on wavelength and pressure.'},
 {id:'carbon-dioxide',formula:'CO2',role:'greenhouse',mayCondense:true,visualNote:'Colourless gas; solid dry ice and cloud particles have separate phase appearance.'},
 {id:'carbon-monoxide',formula:'CO',role:'trace-gas',mayCondense:true,visualNote:'Colourless gas; can contribute to cold volatile condensates.'},
 {id:'methane',formula:'CH4',role:'greenhouse',mayCondense:true,visualNote:'Colourless gas; absorption bands and methane ice/clouds can influence blue/cyan appearance.'},
 {id:'ethane',formula:'C2H6',role:'cloud-precursor',mayCondense:true,visualNote:'Colourless gas; liquid/ice hydrocarbon reservoirs depend on temperature and pressure.'},
 {id:'ammonia',formula:'NH3',role:'cloud-precursor',mayCondense:true,visualNote:'Colourless gas; ammonia ice/cloud decks can contribute pale cream tones.'},
 {id:'water-vapour',formula:'H2O',role:'cloud-precursor',mayCondense:true,visualNote:'Cloud condensate appearance depends on particle size, phase and illumination.'},
 {id:'hydrogen-sulfide',formula:'H2S',role:'trace-gas',mayCondense:true,visualNote:'Atmospheric chemistry and condensates may affect cloud colour.'},
 {id:'sulfur-dioxide',formula:'SO2',role:'cloud-precursor',mayCondense:true,visualNote:'Can form sulfur-dioxide frost and aerosol/cloud layers.'},
 {id:'phosphine',formula:'PH3',role:'trace-gas',mayCondense:true,visualNote:'Trace absorber; not a direct surface colour.'},
 {id:'acetylene',formula:'C2H2',role:'photochemical-haze',mayCondense:true,visualNote:'Photochemical chemistry can contribute to upper-atmosphere haze.'},
 {id:'tholins',formula:'complex organics',role:'photochemical-haze',mayCondense:true,visualNote:'Complex aerosol particles can create orange, red-brown or dark haze.'}
];
