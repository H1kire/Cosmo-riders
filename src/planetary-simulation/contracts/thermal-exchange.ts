import type { ThermalReservoir, ThermalReservoirKind } from "./thermal-reservoir";
import type { ThermalTransferProcess } from "./thermal-transfer";

export interface ThermalExchangeProposal {
  readonly process: ThermalTransferProcess;
  readonly sourceReservoirId: string;
  readonly destinationReservoirId: string;
  readonly energyJ: number;
  readonly durationSeconds: number;
}

function heatCapacityJPerK(r: ThermalReservoir): number | null {
  const value = r.massKg * r.specificHeatCapacityJPerKgK;
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Exact two-body relaxation for constant conductance; stable without explicit Euler substeps. */
function calculateExchange(
  a: ThermalReservoir,
  b: ThermalReservoir,
  conductanceWPerK: number,
  durationSeconds: number,
  process: ThermalTransferProcess,
): ThermalExchangeProposal | null {
  if (!a.reservoirId.trim() || !b.reservoirId.trim() || a.reservoirId === b.reservoirId
      || !Number.isFinite(conductanceWPerK) || conductanceWPerK <= 0
      || !Number.isFinite(durationSeconds) || durationSeconds <= 0
      || !Number.isFinite(a.temperatureK) || a.temperatureK <= 0
      || !Number.isFinite(b.temperatureK) || b.temperatureK <= 0) return null;
  const ca = heatCapacityJPerK(a), cb = heatCapacityJPerK(b);
  if (ca === null || cb === null || a.temperatureK === b.temperatureK) return null;
  const smaller = Math.min(ca, cb), larger = Math.max(ca, cb);
  const equivalentCapacity = smaller / (1 + smaller / larger);
  const relaxation = (conductanceWPerK / equivalentCapacity) * durationSeconds;
  if (!Number.isFinite(equivalentCapacity) || equivalentCapacity <= 0 || Number.isNaN(relaxation) || relaxation < 0) return null;
  const energyJ = Math.abs(a.temperatureK - b.temperatureK) * equivalentCapacity * -Math.expm1(-relaxation);
  if (!Number.isFinite(energyJ) || energyJ <= 0) return null;
  const source = a.temperatureK > b.temperatureK ? a : b;
  const destination = source === a ? b : a;
  return { process, sourceReservoirId: source.reservoirId, destinationReservoirId: destination.reservoirId, energyJ, durationSeconds };
}

const isSolid = (kind: ThermalReservoirKind): boolean => kind === "surfaceSolid" || kind === "subsurface";
const isSurfacePhase = (kind: ThermalReservoirKind): boolean =>
  kind === "surfaceSolid" || kind === "surfaceLiquid" || kind === "surfaceIce";
const isAtmosphere = (kind: ThermalReservoirKind): boolean =>
  kind === "atmosphere" || kind === "gasGiantAtmosphere" || kind === "iceGiantAtmosphere";

/** Fourier law: conductance = conductivity * area / distance. */
export function calculateConductiveExchange(
  a: ThermalReservoir, b: ThermalReservoir, conductivityWPerMK: number,
  contactAreaM2: number, conductionDistanceM: number, durationSeconds: number,
): ThermalExchangeProposal | null {
  if (!isSolid(a.kind) || !isSolid(b.kind)
      || !Number.isFinite(conductivityWPerMK) || conductivityWPerMK <= 0
      || !Number.isFinite(contactAreaM2) || contactAreaM2 <= 0
      || !Number.isFinite(conductionDistanceM) || conductionDistanceM <= 0) return null;
  return calculateExchange(a, b, conductivityWPerMK * contactAreaM2 / conductionDistanceM,
    durationSeconds, "conduction");
}

/** Newton heat exchange: conductance = h * area. */
export function calculateSurfaceAtmosphereExchange(
  surface: ThermalReservoir, atmosphere: ThermalReservoir, coefficientWPerM2K: number,
  areaM2: number, durationSeconds: number,
): ThermalExchangeProposal | null {
  if (!isSurfacePhase(surface.kind) || !isAtmosphere(atmosphere.kind)
      || !Number.isFinite(coefficientWPerM2K) || coefficientWPerM2K <= 0
      || !Number.isFinite(areaM2) || areaM2 <= 0) return null;
  return calculateExchange(surface, atmosphere, coefficientWPerM2K * areaM2,
    durationSeconds, "surfaceAtmosphereExchange");
}

/** Sensible-only coupling between liquid, ice and solid surface reservoirs. */
export function calculatePhaseSensibleExchange(
  a: ThermalReservoir, b: ThermalReservoir, effectiveConductanceWPerK: number,
  durationSeconds: number,
): ThermalExchangeProposal | null {
  if (!isSurfacePhase(a.kind) || !isSurfacePhase(b.kind) || a.kind === b.kind) return null;
  return calculateExchange(a, b, effectiveConductanceWPerK, durationSeconds, "phaseExchange");
}
