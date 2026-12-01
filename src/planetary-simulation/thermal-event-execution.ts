import type { PlanetaryEventCursor, ScheduledPlanetaryEvent } from "./contracts/deterministic-event-scheduler";
import type { ThermalTransferBatch, ThermalTransferEvent, ThermalTransferProcess } from "./contracts/thermal-transfer";

export interface ThermalEventEffect {
  readonly process: ThermalTransferProcess;
  readonly sourceReservoirId: string;
  readonly destinationReservoirId: string;
  readonly energyJ: number;
}

export interface ThermalEventExecutionInput {
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly events: readonly ScheduledPlanetaryEvent[];
  /** Full cursor set returned by the matching event scheduling plan. */
  readonly nextEventCursors?: readonly PlanetaryEventCursor[];
  readonly alreadyAppliedEventIds: readonly string[];
  readonly firstTransferSequence: string;
  readonly maxSourceEvents: number;
  readonly maxTransferEvents: number;
  /** Pure, deterministic mapping from a domain event to its thermal effects. */
  readonly resolveEffects: (event: ScheduledPlanetaryEvent) => readonly ThermalEventEffect[];
}

export interface ThermalEventExecutionPlan {
  readonly batch: ThermalTransferBatch;
  readonly appliedSourceEventIds: readonly string[];
  readonly skippedAlreadyAppliedEventIds: readonly string[];
  readonly nextTransferSequence: string;
}

export type ThermalEventExecutionError =
  | "invalidInterval" | "invalidBudget" | "invalidSequence"
  | "invalidAppliedEventLedger" | "duplicateInputEvent" | "eventOutsideInterval"
  | "eventBudgetExceeded" | "emptyEventEffects" | "invalidEffect" | "sequenceOverflow";

const U64_MAX = 18_446_744_073_709_551_615n;

function decimal(value: string): bigint | null {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}

/**
 * Converts significant scheduled events into a same-scope thermal transfer
 * batch. This function is pure: callers must commit the returned batch and its
 * sourceEventIds atomically with the candidate snapshot.
 */
export function buildThermalEventExecutionPlan(
  input: ThermalEventExecutionInput,
): { readonly ok: true; readonly plan: ThermalEventExecutionPlan }
 | { readonly ok: false; readonly error: ThermalEventExecutionError; readonly detail?: string } {
  const start = decimal(input.intervalStartGameMicros);
  const end = decimal(input.intervalEndGameMicros);
  const firstSequence = decimal(input.firstTransferSequence);
  if (start === null || end === null || end < start) return { ok: false, error: "invalidInterval" };
  if (firstSequence === null || firstSequence > U64_MAX) return { ok: false, error: "invalidSequence" };
  if (!Number.isSafeInteger(input.maxSourceEvents) || input.maxSourceEvents < 1
      || !Number.isSafeInteger(input.maxTransferEvents) || input.maxTransferEvents < 1) {
    return { ok: false, error: "invalidBudget" };
  }

  const applied = new Set<string>();
  for (const id of input.alreadyAppliedEventIds) {
    if (!id.trim() || applied.has(id)) return { ok: false, error: "invalidAppliedEventLedger", detail: id };
    applied.add(id);
  }

  if (input.events.length > input.maxSourceEvents) return { ok: false, error: "eventBudgetExceeded" };
  const seenInput = new Set<string>();
  for (const event of input.events) {
    if (!event.eventId.trim() || seenInput.has(event.eventId)) {
      return { ok: false, error: "duplicateInputEvent", detail: event.eventId };
    }
    const occurredAt = decimal(event.occurredAtGameMicros);
    if (occurredAt === null || occurredAt <= start || occurredAt > end || event.importance !== "significant") {
      return { ok: false, error: "eventOutsideInterval", detail: event.eventId };
    }
    seenInput.add(event.eventId);
  }
  const events = [...input.events].sort((a, b) => {
    const left = BigInt(a.occurredAtGameMicros), right = BigInt(b.occurredAtGameMicros);
    if (left !== right) return left < right ? -1 : 1;
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
  });

  const sourceIds: string[] = [];
  const skipped: string[] = [];
  const transfers: ThermalTransferEvent[] = [];
  let sequence = firstSequence;

  for (const event of events) {
    if (applied.has(event.eventId)) {
      skipped.push(event.eventId);
      continue;
    }

    let effects: readonly ThermalEventEffect[];
    try { effects = input.resolveEffects(event); }
    catch (error) {
      return { ok: false, error: "invalidEffect", detail: error instanceof Error ? error.message : String(error) };
    }
    if (!Array.isArray(effects)) return { ok: false, error: "invalidEffect", detail: event.eventId };
    if (effects.length === 0) return { ok: false, error: "emptyEventEffects", detail: event.eventId };
    if (transfers.length + effects.length > input.maxTransferEvents) {
      return { ok: false, error: "eventBudgetExceeded", detail: event.eventId };
    }

    for (let index = 0; index < effects.length; index++) {
      const effect = effects[index];
      if (!effect || typeof effect.sourceReservoirId !== "string" || typeof effect.destinationReservoirId !== "string"
          || !effect.sourceReservoirId.trim() || !effect.destinationReservoirId.trim()
          || effect.sourceReservoirId === effect.destinationReservoirId
          || !Number.isFinite(effect.energyJ) || effect.energyJ <= 0
          || !["conduction", "surfaceAtmosphereExchange", "phaseExchange", "other"].includes(effect.process)) {
        return { ok: false, error: "invalidEffect", detail: event.eventId };
      }
      if (sequence > U64_MAX) return { ok: false, error: "sequenceOverflow" };
      transfers.push({
        eventId: `${event.eventId}:${index}`,
        sequence: sequence.toString(),
        occurredAtGameMicros: event.occurredAtGameMicros,
        process: effect.process,
        sourceReservoirId: effect.sourceReservoirId,
        destinationReservoirId: effect.destinationReservoirId,
        energyJ: effect.energyJ,
      });
      sequence++;
      if (sequence > U64_MAX) return { ok: false, error: "sequenceOverflow" };
    }
    sourceIds.push(event.eventId);
  }

  return {
    ok: true,
    plan: {
      batch: {
        intervalStartGameMicros: input.intervalStartGameMicros,
        intervalEndGameMicros: input.intervalEndGameMicros,
        events: transfers,
        sourceEventIds: sourceIds,
        ...(input.nextEventCursors ? { nextEventCursors: input.nextEventCursors } : {}),
      },
      appliedSourceEventIds: sourceIds,
      skippedAlreadyAppliedEventIds: skipped,
      nextTransferSequence: sequence.toString(),
    },
  };
}
