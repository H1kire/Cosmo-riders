import type { ThermalReservoirSnapshot } from "./thermal-reservoir";
import { temperatureFromSensibleEnergyK, type ThermalTransferBatch, type ThermalTransferEvent } from "./thermal-transfer";
import type { ThermalExchangeProposal } from "./thermal-exchange";

export type ThermalIntegrationError =
  | "invalidInterval" | "snapshotTimeMismatch" | "duplicateReservoirId"
  | "duplicateEventId" | "sequenceNotIncreasing" | "eventOutsideInterval"
  | "invalidEnergy" | "invalidEndpoint" | "sameEndpoint"
  | "sourceEnergyUnavailable" | "numericOverflow" | "emptyEventId" | "budgetExceeded";

export function proposalToThermalEvent(
  proposal: ThermalExchangeProposal, eventId: string, sequence: string, occurredAtGameMicros: string,
): ThermalTransferEvent | null {
  if (!eventId.trim() || !proposal.sourceReservoirId.trim() || !proposal.destinationReservoirId.trim()
      || proposal.sourceReservoirId === proposal.destinationReservoirId
      || !Number.isFinite(proposal.energyJ) || proposal.energyJ <= 0) return null;
  return { eventId, sequence, occurredAtGameMicros, process: proposal.process,
    sourceReservoirId: proposal.sourceReservoirId, destinationReservoirId: proposal.destinationReservoirId,
    energyJ: proposal.energyJ };
}

/** Applies a complete batch to a fresh snapshot; failures never expose partial state. */
export interface ThermalIntegrationBudget {
  readonly maxEvents: number;
  readonly maxReservoirs: number;
}

export function applyThermalTransferBatch(
  opening: ThermalReservoirSnapshot, batch: ThermalTransferBatch,
  budget: ThermalIntegrationBudget = { maxEvents: Number.MAX_SAFE_INTEGER, maxReservoirs: Number.MAX_SAFE_INTEGER },
): { readonly ok: true; readonly snapshot: ThermalReservoirSnapshot }
 | { readonly ok: false; readonly error: ThermalIntegrationError } {
  if (!Number.isSafeInteger(budget.maxEvents) || budget.maxEvents < 0
      || !Number.isSafeInteger(budget.maxReservoirs) || budget.maxReservoirs < 0
      || batch.events.length > budget.maxEvents || opening.reservoirs.length > budget.maxReservoirs)
    return { ok: false, error: "budgetExceeded" };
  let start: bigint, end: bigint;
  try { start = BigInt(batch.intervalStartGameMicros); end = BigInt(batch.intervalEndGameMicros); }
  catch { return { ok: false, error: "invalidInterval" }; }
  if (start < 0n || end < start) return { ok: false, error: "invalidInterval" };
  if (opening.accountedAtGameMicros !== batch.intervalStartGameMicros)
    return { ok: false, error: "snapshotTimeMismatch" };
  const reservoirs = opening.reservoirs.map(r => ({ ...r }));
  const index = new Map<string, number>();
  for (let i = 0; i < reservoirs.length; i++) {
    const id = reservoirs[i].reservoirId;
    if (!id.trim() || index.has(id)) return { ok: false, error: "duplicateReservoirId" };
    index.set(id, i);
  }
  const seen = new Set<string>();
  let previousSequence: bigint | null = null;
  for (const event of batch.events) {
    if (!event.eventId.trim()) return { ok: false, error: "emptyEventId" };
    if (seen.has(event.eventId)) return { ok: false, error: "duplicateEventId" };
    seen.add(event.eventId);
    let sequence: bigint, time: bigint;
    try { sequence = BigInt(event.sequence); time = BigInt(event.occurredAtGameMicros); }
    catch { return { ok: false, error: "invalidInterval" }; }
    if (previousSequence !== null && sequence <= previousSequence)
      return { ok: false, error: "sequenceNotIncreasing" };
    previousSequence = sequence;
    if (time < BigInt(batch.intervalStartGameMicros) || time > BigInt(batch.intervalEndGameMicros))
      return { ok: false, error: "eventOutsideInterval" };
    if (!Number.isFinite(event.energyJ) || event.energyJ <= 0)
      return { ok: false, error: "invalidEnergy" };
    if (event.sourceReservoirId === event.destinationReservoirId)
      return { ok: false, error: "sameEndpoint" };
    const si = index.get(event.sourceReservoirId), di = index.get(event.destinationReservoirId);
    if (si === undefined || di === undefined) return { ok: false, error: "invalidEndpoint" };
    const source = reservoirs[si], destination = reservoirs[di];
    const sourceEnergy = source.massKg * source.specificHeatCapacityJPerKgK
      * (source.temperatureK - source.referenceTemperatureK);
    const destinationEnergy = destination.massKg * destination.specificHeatCapacityJPerKgK
      * (destination.temperatureK - destination.referenceTemperatureK);
    if (!Number.isFinite(sourceEnergy) || !Number.isFinite(destinationEnergy))
      return { ok: false, error: "numericOverflow" };
    const sourceTemperature = temperatureFromSensibleEnergyK(sourceEnergy - event.energyJ,
      source.massKg, source.specificHeatCapacityJPerKgK, source.referenceTemperatureK);
    const destinationTemperature = temperatureFromSensibleEnergyK(destinationEnergy + event.energyJ,
      destination.massKg, destination.specificHeatCapacityJPerKgK, destination.referenceTemperatureK);
    if (sourceTemperature === null) return { ok: false, error: "sourceEnergyUnavailable" };
    if (destinationTemperature === null) return { ok: false, error: "numericOverflow" };
    reservoirs[si] = { ...source, temperatureK: sourceTemperature };
    reservoirs[di] = { ...destination, temperatureK: destinationTemperature };
  }
  return { ok: true, snapshot: { ...opening, accountedAtGameMicros: batch.intervalEndGameMicros, reservoirs } };
}
