import type { ThermalReservoirSnapshot, ThermalReservoirKind } from "../../planetary-simulation/contracts/thermal-reservoir.ts";
import { thermalEmissionForSurface, type ThermalEmission } from "./thermal-emission.ts";

/** Explicit link between a persisted thermal region and stable geodesic tile keys. */
export interface RegionalThermalSurfaceBinding {
  readonly regionId: number;
  readonly tileKeys: readonly string[];
}

export interface RegionalThermalEmissionResult {
  readonly emissions: ReadonlyMap<string, ThermalEmission>;
  readonly mappedRegions: number;
  readonly unmappedRegions: number;
  readonly regionsWithoutSurfaceReservoirs: number;
  readonly ignoredReservoirs: number;
}

const SURFACE_RESERVOIRS = new Set<ThermalReservoirKind>([
  "surfaceSolid", "surfaceLiquid", "surfaceIce", "gasGiantAtmosphere", "iceGiantAtmosphere",
]);

/**
 * Resolves authoritative Regional snapshots into per-tile blackbody emission.
 *
 * Region IDs are never inferred from tile IDs: callers must provide an explicit,
 * stable binding. Surface reservoirs are capacity-weighted; atmosphere and
 * subsurface reservoirs do not directly color the visible geodesic surface.
 */
export function resolveRegionalThermalEmissions(
  snapshots: readonly ThermalReservoirSnapshot[],
  bindings: readonly RegionalThermalSurfaceBinding[],
  emissivity = 1,
): RegionalThermalEmissionResult {
  if (!Number.isFinite(emissivity) || emissivity < 0 || emissivity > 1) {
    throw new RangeError("Regional thermal emissivity must be within [0, 1].");
  }

  const snapshotByRegion = new Map<number, ThermalReservoirSnapshot>();
  for (const snapshot of snapshots) {
    if (snapshot.scope.kind !== "regional"
        || !Number.isSafeInteger(snapshot.scope.regionId) || snapshot.scope.regionId < 0) {
      throw new TypeError("Only valid Regional thermal snapshots can shade geodesic tiles.");
    }
    const id = snapshot.scope.regionId;
    if (snapshotByRegion.has(id)) throw new Error(`Duplicate Regional thermal snapshot: ${id}.`);
    snapshotByRegion.set(id, snapshot);
  }

  const bindingByRegion = new Map<number, RegionalThermalSurfaceBinding>();
  const tileOwners = new Map<string, number>();
  for (const binding of bindings) {
    if (!Number.isSafeInteger(binding.regionId) || binding.regionId < 0 || binding.tileKeys.length === 0) {
      throw new TypeError("Regional surface binding requires a non-negative region and at least one tile.");
    }
    if (bindingByRegion.has(binding.regionId)) throw new Error(`Duplicate Regional surface binding: ${binding.regionId}.`);
    const uniqueKeys = new Set<string>();
    for (const key of binding.tileKeys) {
      if (!key.trim() || uniqueKeys.has(key)) throw new TypeError("Regional surface tile keys must be non-empty and unique.");
      uniqueKeys.add(key);
      const owner = tileOwners.get(key);
      if (owner !== undefined) throw new Error(`Geodesic tile ${key} is assigned to multiple thermal regions.`);
      tileOwners.set(key, binding.regionId);
    }
    bindingByRegion.set(binding.regionId, { ...binding, tileKeys: [...uniqueKeys] });
  }

  const emissions = new Map<string, ThermalEmission>();
  let mappedRegions = 0;
  let regionsWithoutSurfaceReservoirs = 0;
  let ignoredReservoirs = 0;
  for (const [regionId, snapshot] of snapshotByRegion) {
    const binding = bindingByRegion.get(regionId);
    if (!binding) continue;

    let capacitySum = 0;
    let weightedTemperature = 0;
    for (const reservoir of snapshot.reservoirs) {
      if (!SURFACE_RESERVOIRS.has(reservoir.kind)) {
        ignoredReservoirs++;
        continue;
      }
      const capacity = reservoir.massKg * reservoir.specificHeatCapacityJPerKgK;
      if (!Number.isFinite(capacity) || capacity <= 0
          || !Number.isFinite(reservoir.temperatureK) || reservoir.temperatureK <= 0) {
        throw new RangeError(`Invalid surface thermal reservoir in region ${regionId}.`);
      }
      capacitySum += capacity;
      weightedTemperature += capacity * reservoir.temperatureK;
    }
    if (!Number.isFinite(capacitySum) || !Number.isFinite(weightedTemperature)) {
      throw new RangeError(`Regional thermal aggregation overflowed in region ${regionId}.`);
    }
    if (capacitySum <= 0) {
      regionsWithoutSurfaceReservoirs++;
      continue;
    }

    const emission = thermalEmissionForSurface(weightedTemperature / capacitySum, emissivity);
    if (!emission) throw new RangeError(`Could not derive thermal emission for region ${regionId}.`);
    for (const key of binding.tileKeys) emissions.set(key, emission);
    mappedRegions++;
  }

  return {
    emissions,
    mappedRegions,
    unmappedRegions: [...snapshotByRegion.keys()].filter(id => !bindingByRegion.has(id)).length,
    regionsWithoutSurfaceReservoirs,
    ignoredReservoirs,
  };
}
