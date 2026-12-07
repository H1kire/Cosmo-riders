export type SurfaceKind='rocky'|'oceanic'|'desert'|'icy'|'volcanic'|'gas-giant'|'ice-giant'|'unknown';

export interface SurfaceProfile {
 readonly bodyId:string; readonly seed:number; readonly kind:SurfaceKind;
 readonly massKg:number; readonly meanRadiusM:number; readonly gravityMS2:number;
 readonly temperatureK:number; readonly pressurePa:number; readonly waterFraction:number;
 readonly iceFraction:number; readonly ironFraction:number; readonly silicateFraction:number;
 readonly volatileFraction:number; readonly sulfurFraction:number;
 readonly tectonicActivity:number; readonly volcanicActivity:number; readonly erosion:number;
 readonly age:number; readonly lifeEnabled:boolean; readonly rotationPeriodSeconds:number|null;
 readonly algorithmVersion:number;
}
