import type { ThermalReservoirSnapshot, ThermalReservoirKind } from "../../planetary-simulation/contracts/thermal-reservoir.ts";
import { thermalEmissionForSurface, type ThermalEmission } from "./thermal-emission.ts";
import type { GeoTile } from "../geodesic/icosphere.ts";

/**
 * Reprojects explicit physical-region ownership onto the current LOD leaf cover.
 * A binding owns its whole geodesic tile, so descendants inherit that owner.
 * A merged parent is assigned only when all four child subtrees are completely
 * covered by the same region. Partial or mixed coverage stays unmapped.
 */
export function resolveRegionalThermalLeafBindings(
  activeLeaves: readonly GeoTile[],
  bindings: readonly RegionalThermalSurfaceBinding[],
): readonly RegionalThermalSurfaceBinding[] {
  const owners = new Map<string, number>();
  for (const binding of bindings) {
    if (!Number.isSafeInteger(binding.regionId) || binding.regionId < 0 || binding.tileKeys.length === 0) {
      throw new TypeError("Regional surface binding requires a non-negative region and at least one tile.");
    }
    for (const key of binding.tileKeys) {
      const parsed = parseThermalTileKey(key);
      const existing = owners.get(key);
      if (existing !== undefined && existing !== binding.regionId) {
        throw new Error(`Geodesic tile ${key} is assigned to multiple thermal regions.`);
      }
      owners.set(key, binding.regionId);
      // Overlapping explicit ownership is valid only when both declarations
      // describe the same physical region.
      for (let length = 0; length < parsed.path.length; length++) {
        const ancestor = parsed.face.toString(36) + ":" + (length === 0 ? "root" : parsed.path.slice(0, length));
        const ancestorOwner = owners.get(ancestor);
        if (ancestorOwner !== undefined && ancestorOwner !== binding.regionId) {
          throw new Error(`Conflicting thermal ownership between ${ancestor} and ${key}.`);
        }
      }
      for (const [otherKey, otherOwner] of owners) {
        const other = parseThermalTileKey(otherKey);
        if (other.face === parsed.face && other.path.length > parsed.path.length
            && other.path.startsWith(parsed.path) && otherOwner !== binding.regionId) {
          throw new Error(`Conflicting thermal ownership between ${key} and ${otherKey}.`);
        }
      }
    }
  }

  const maxDepth = Math.max(0, ...[...owners.keys()].map(key => parseThermalTileKey(key).path.length));
  const ownerForSubtree = (face: number, path: string): number | undefined => {
    for (let length = path.length; length >= 0; length--) {
      const key = face.toString(36) + ":" + (length === 0 ? "root" : path.slice(0, length));
      const owner = owners.get(key);
      if (owner !== undefined) return owner;
    }
    if (path.length >= maxDepth) return undefined;
    const children = [0, 1, 2, 3].map(child => ownerForSubtree(face, path + child));
    if (children.some(owner => owner === undefined)) return undefined;
    const first = children[0];
    return children.every(owner => owner === first) ? first : undefined;
  };

  const byRegion = new Map<number, string[]>();
  const seenLeaves = new Set<string>();
  for (const tile of activeLeaves) {
    const { face, path, key } = tile.id;
    const parsed = parseThermalTileKey(key);
    if (parsed.face !== face || parsed.path !== path || seenLeaves.has(key)) {
      throw new TypeError("Active geodesic leaves must have unique, consistent tile IDs.");
    }
    seenLeaves.add(key);
    const regionId = ownerForSubtree(face, path);
    if (regionId === undefined) continue;
    const keys = byRegion.get(regionId) ?? [];
    keys.push(key);
    byRegion.set(regionId, keys);
  }
  return [...byRegion].map(([regionId, tileKeys]) => ({ regionId, tileKeys }));
}

function parseThermalTileKey(key: string): { face: number; path: string } {
  const match = /^([0-9a-j]+):(root|[0-3]+)$/.exec(key);
  if (!match) throw new TypeError(`Invalid geodesic thermal tile key: ${key}.`);
  const face = parseInt(match[1], 36);
  if (!Number.isInteger(face) || face < 0 || face >= 20) {
    throw new TypeError(`Invalid geodesic thermal face in tile key: ${key}.`);
  }
  return { face, path: match[2] === "root" ? "" : match[2] };
}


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
