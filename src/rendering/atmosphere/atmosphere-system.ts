import type{Color3}from'../core/render-types.ts';
import { normalizeAerosolLayer, type AerosolLayer } from './aerosol-model.ts';
export interface AtmosphereProfile{bodyId:string;groundRadiusM:number;atmosphereHeightM:number;rayleigh:Color3;mie:number;rayleighScaleHeightM:number;mieScaleHeightM:number;mieAnisotropy:number;intensity?:number;aerosols?:readonly AerosolLayer[];}
export class AtmosphereSystem{
 private profiles=new Map<string,AtmosphereProfile>();
 setProfile(p:AtmosphereProfile){
  if(p.groundRadiusM<=0||p.atmosphereHeightM<=0)throw RangeError('Atmosphere radii must be positive');
  const aerosols=(p.aerosols??[]).map(normalizeAerosolLayer);
  this.profiles.set(p.bodyId,{...p,aerosols});
 }
 removeProfile(id:string){this.profiles.delete(id);}
 getProfile(id:string){
  const profile=this.profiles.get(id);
  return profile?{...profile,aerosols:profile.aerosols?.map(layer=>({...layer,tint:[...layer.tint] as Color3}))??[]}:null;
 }
 getProfiles(){return[...this.profiles.keys()].map(id=>this.getProfile(id)!);}
}
