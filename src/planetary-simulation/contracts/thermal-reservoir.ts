export type ThermalReservoirKind =
  | "surfaceSolid" | "surfaceLiquid" | "surfaceIce" | "atmosphere"
  | "subsurface" | "gasGiantAtmosphere" | "iceGiantAtmosphere";

export type ThermalScope =
  | { readonly kind: "global" }
  | { readonly kind: "regional"; readonly regionId: number };

export interface ThermalReservoir {
  readonly reservoirId: string;
  readonly kind: ThermalReservoirKind;
  readonly massKg: number;
  readonly specificHeatCapacityJPerKgK: number;
  readonly temperatureK: number;
  readonly referenceTemperatureK: number;
}

export interface ThermalReservoirSnapshot {
  readonly accountedAtGameMicros: string;
  readonly scope: ThermalScope;
  readonly reservoirs: readonly ThermalReservoir[];
}

export function sensibleEnergyChangeJ(r: ThermalReservoir): number {
  return r.massKg * r.specificHeatCapacityJPerKgK * (r.temperatureK - r.referenceTemperatureK);
}
