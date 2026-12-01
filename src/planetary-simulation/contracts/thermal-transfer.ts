import type { PlanetaryEventCursor } from "./deterministic-event-scheduler";
import type { ThermalReservoirSnapshot } from "./thermal-reservoir";

export type ThermalTransferProcess =
  | "conduction"
  | "surfaceAtmosphereExchange"
  | "phaseExchange"
  | "other";

export interface ThermalTransferEvent {
  readonly eventId: string;
  readonly sequence: string;
  readonly occurredAtGameMicros: string;
  readonly process: ThermalTransferProcess;
  readonly sourceReservoirId: string;
  readonly destinationReservoirId: string;
  /** Positive energy in joules; source loses this amount, destination gains it. */
  readonly energyJ: number;
}

export interface ThermalTransferBatch {
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly events: readonly ThermalTransferEvent[];
  /** Significant source-event IDs whose effects are represented by this batch. */
  readonly sourceEventIds?: readonly string[];
  /** Latest complete significant-event cursor set, committed with this batch. */
  readonly nextEventCursors?: readonly PlanetaryEventCursor[];
}

export type ThermalBoundaryDirection = "globalToRegional" | "regionalToGlobal";
export type ThermalBoundaryAccounting =
  | "aggregationContribution"
  | "independentResidualExchange";

export interface ThermalBoundaryTransferEvent {
  readonly eventId: string;
  readonly sequence: string;
  readonly occurredAtGameMicros: string;
  readonly boundaryId: string;
  readonly regionId: number;
  readonly globalReservoirId: string;
  readonly regionalReservoirId: string;
  readonly direction: ThermalBoundaryDirection;
  readonly accounting: ThermalBoundaryAccounting;
  readonly energyJ: number;
}

export interface ThermalBoundaryTransferBatch {
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly events: readonly ThermalBoundaryTransferEvent[];
}

/** Pure temperature derivation; does not mutate either snapshot. */
export function temperatureFromSensibleEnergyK(
  energyJ: number,
  massKg: number,
  specificHeatCapacityJPerKgK: number,
  referenceTemperatureK: number,
): number | null {
  const capacity = massKg * specificHeatCapacityJPerKgK;
  if (!Number.isFinite(energyJ) || !Number.isFinite(capacity) || capacity <= 0
      || !Number.isFinite(referenceTemperatureK) || referenceTemperatureK <= 0) return null;
  const temperature = referenceTemperatureK + energyJ / capacity;
  return Number.isFinite(temperature) && temperature > 0 ? temperature : null;
}

/** Compile-time documentation link: both transfer endpoints belong to one scope snapshot. */
export type ThermalTransferSnapshot = ThermalReservoirSnapshot;
