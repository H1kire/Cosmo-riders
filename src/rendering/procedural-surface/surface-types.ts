export type SurfaceClass =
 | 'rocky' | 'oceanic' | 'desert' | 'icy' | 'volcanic' | 'dense-atmosphere'
 | 'gas-giant' | 'ice-giant' | 'airless-moon' | 'icy-moon' | 'volcanic-moon';
export type SurfaceMaterial =
 | 'silicate-rock' | 'iron-oxide' | 'metal-rich-rock' | 'basalt' | 'sand' | 'water' | 'water-ice' | 'volatile-ice' | 'sulfur' | 'hydrocarbon' | 'cloud' | 'lava'
 | 'magma' | 'obsidian' | 'ammonia-ice' | 'nitrogen-ice' | 'methane-ice' | 'ethane-ice' | 'dry-ice' | 'brine' | 'ammonia-water' | 'sulfur-melt'
 | 'sulfur-dioxide-frost' | 'organic-tholin' | 'vegetation' | 'salt-deposit' | 'carbon-graphite' | 'crystal' | 'metallic-crust' | 'fractured-crust' | 'liquid-hydrogen' | 'liquid-helium' | 'liquid-carbon-dioxide';
export interface SurfaceMineralFlags { ironOxides:boolean; sulfides:boolean; silicates:boolean; organics:boolean; salts:boolean; carbon:boolean; }
export interface SurfaceGenerationProfile {
 id:string; seed:number; meanRadiusM?:number; class:SurfaceClass; gravityMS2:number; temperatureK:number; pressurePa:number;
 waterFraction:number; iceFraction:number; ironFraction:number; silicateFraction:number; metalFraction:number;
 volatileFraction:number; hydrocarbonFraction:number; sulfurFraction:number;
 tectonicActivity:number; volcanicActivity:number; impactAge:number; erosion:number; rotationFactor:number;
 mineralComposition:readonly string[]; mineralFlags:SurfaceMineralFlags;
}
