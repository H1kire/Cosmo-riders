import type { ThermalScope } from "./thermal-reservoir";

export type PlanetaryEventImportance = "significant" | "background";

export interface PlanetaryEventDefinition {
  /** Stable identifier; changing it intentionally creates a new event stream. */
  readonly eventTypeId: string;
  /** Minimum interval between deterministic occurrences, in game microseconds. */
  readonly cadenceGameMicros: string;
  readonly importance: PlanetaryEventImportance;
}

export interface PlanetaryEventSchedulingBudget {
  readonly maxDefinitions: number;
  /** Applied independently to each significant event stream. */
  readonly maxSignificantEventsPerDefinition: number;
}

export interface PlanetaryEventCursor {
  readonly eventTypeId: string;
  /** Next cadence bucket to inspect for this significant event stream. */
  readonly nextBucketIndex: string;
}

export interface ScheduledPlanetaryEvent {
  readonly eventId: string;
  readonly eventTypeId: string;
  readonly occurredAtGameMicros: string;
  readonly bucketIndex: string;
  readonly importance: "significant";
}

export interface BackgroundPlanetaryEventAggregate {
  readonly aggregateId: string;
  readonly eventTypeId: string;
  readonly count: string;
  readonly firstOccurredAtGameMicros: string;
  readonly lastOccurredAtGameMicros: string;
}

export interface PlanetaryEventSchedulePlan {
  readonly events: readonly ScheduledPlanetaryEvent[];
  readonly backgroundAggregates: readonly BackgroundPlanetaryEventAggregate[];
  readonly cursors: readonly PlanetaryEventCursor[];
  readonly deferredSignificantOccurrences: string;
}

export type PlanetaryEventScheduleError =
  | "invalidPlanetSeed" | "invalidScope" | "invalidInterval" | "invalidBudget"
  | "invalidDefinition" | "duplicateEventType" | "invalidCursor";

const U64_MAX = 18_446_744_073_709_551_615n;

function hash64(value: string): bigint {
  // FNV-1a 64-bit over UTF-8 bytes; explicit wrapping makes the result stable.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash;
}

function decimal(value: string): bigint | null {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}

function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function scopeKey(scope: ThermalScope): string {
  return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
}

function firstBucketAfter(start: bigint, cadence: bigint, phase: bigint): bigint {
  if (start < phase) return 0n;
  return (start - phase) / cadence + 1n;
}

/**
 * Pure deterministic event planner. It creates stable cadence streams from the
 * planet seed and scope, enumerates bounded significant events, and folds
 * low-importance events into exact count/first/last aggregates.
 *
 * It plans occurrences only; applying their physical effects is a separate,
 * validated simulation operation.
 */
export function planDeterministicPlanetaryEvents(input: {
  readonly planetSeed: string;
  readonly scope: ThermalScope;
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly definitions: readonly PlanetaryEventDefinition[];
  readonly cursors?: readonly PlanetaryEventCursor[];
  readonly budget: PlanetaryEventSchedulingBudget;
}): { readonly ok: true; readonly plan: PlanetaryEventSchedulePlan }
 | { readonly ok: false; readonly error: PlanetaryEventScheduleError } {
  const seed = decimal(input.planetSeed);
  const start = decimal(input.intervalStartGameMicros);
  const end = decimal(input.intervalEndGameMicros);
  if (seed === null || seed > U64_MAX) return { ok: false, error: "invalidPlanetSeed" };
  if (input.scope.kind !== "global" && input.scope.kind !== "regional") return { ok: false, error: "invalidScope" };
  if (input.scope.kind === "regional"
      && (!Number.isSafeInteger(input.scope.regionId) || input.scope.regionId < 0 || input.scope.regionId > 0xffff_ffff)) {
    return { ok: false, error: "invalidScope" };
  }
  if (start === null || end === null || end < start) return { ok: false, error: "invalidInterval" };
  if (!Number.isSafeInteger(input.budget.maxDefinitions) || input.budget.maxDefinitions < 1
      || !Number.isSafeInteger(input.budget.maxSignificantEventsPerDefinition)
      || input.budget.maxSignificantEventsPerDefinition < 1) return { ok: false, error: "invalidBudget" };
  if (input.definitions.length > input.budget.maxDefinitions) return { ok: false, error: "invalidBudget" };

  const definitions = [...input.definitions].sort((a, b) => compareText(a.eventTypeId, b.eventTypeId));
  const ids = new Set<string>();
  for (const definition of definitions) {
    if (!definition.eventTypeId.trim() || decimal(definition.cadenceGameMicros) === null
        || BigInt(definition.cadenceGameMicros) <= 0n
        || (definition.importance !== "significant" && definition.importance !== "background")) {
      return { ok: false, error: "invalidDefinition" };
    }
    if (ids.has(definition.eventTypeId)) return { ok: false, error: "duplicateEventType" };
    ids.add(definition.eventTypeId);
  }

  const importanceByType = new Map(definitions.map(definition => [definition.eventTypeId, definition.importance]));
  const cursorByType = new Map<string, bigint>();
  for (const cursor of input.cursors ?? []) {
    const next = decimal(cursor.nextBucketIndex);
    if (importanceByType.get(cursor.eventTypeId) !== "significant" || next === null || cursorByType.has(cursor.eventTypeId)) {
      return { ok: false, error: "invalidCursor" };
    }
    cursorByType.set(cursor.eventTypeId, next);
  }

  const streamScope = scopeKey(input.scope);
  const events: ScheduledPlanetaryEvent[] = [];
  const aggregates: BackgroundPlanetaryEventAggregate[] = [];
  const nextCursors: PlanetaryEventCursor[] = [];
  let deferred = 0n;

  for (const definition of definitions) {
    const cadence = BigInt(definition.cadenceGameMicros);
    const phase = hash64(`${seed}|${streamScope}|${definition.eventTypeId}|phase`) % cadence;
    const intervalFirst = firstBucketAfter(start, cadence, phase);
    const last = end < phase ? -1n : (end - phase) / cadence;
    const first = definition.importance === "significant"
      ? (cursorByType.get(definition.eventTypeId) ?? intervalFirst) > intervalFirst
        ? (cursorByType.get(definition.eventTypeId) ?? intervalFirst)
        : intervalFirst
      : intervalFirst;
    const occurrenceCount = last >= first ? last - first + 1n : 0n;

    if (definition.importance === "background") {
      if (occurrenceCount > 0n) {
        const firstTime = first * cadence + phase;
        const lastTime = last * cadence + phase;
        aggregates.push({
          aggregateId: `pba-${hash64(`${seed}|${streamScope}|${definition.eventTypeId}|${first}|${last}`).toString(16).padStart(16, "0")}`,
          eventTypeId: definition.eventTypeId,
          count: occurrenceCount.toString(),
          firstOccurredAtGameMicros: firstTime.toString(),
          lastOccurredAtGameMicros: lastTime.toString(),
        });
      }
      continue;
    }

    const limit = BigInt(input.budget.maxSignificantEventsPerDefinition);
    const emitted = occurrenceCount < limit ? occurrenceCount : limit;
    for (let offset = 0n; offset < emitted; offset++) {
      const bucket = first + offset;
      const occurredAt = bucket * cadence + phase;
      const identity = `${seed}|${streamScope}|${definition.eventTypeId}|${bucket}`;
      events.push({
        eventId: `pe-${hash64(identity).toString(16).padStart(16, "0")}`,
        eventTypeId: definition.eventTypeId,
        occurredAtGameMicros: occurredAt.toString(),
        bucketIndex: bucket.toString(),
        importance: "significant",
      });
    }
    const next = first + emitted;
    nextCursors.push({ eventTypeId: definition.eventTypeId, nextBucketIndex: next.toString() });
    deferred += occurrenceCount - emitted;
  }

  events.sort((a, b) => {
    const left = BigInt(a.occurredAtGameMicros), right = BigInt(b.occurredAtGameMicros);
    if (left !== right) return left < right ? -1 : 1;
    const typeOrder = compareText(a.eventTypeId, b.eventTypeId);
    return typeOrder || compareText(a.eventId, b.eventId);
  });
  aggregates.sort((a, b) => a.eventTypeId.localeCompare(b.eventTypeId));
  nextCursors.sort((a, b) => a.eventTypeId.localeCompare(b.eventTypeId));

  return {
    ok: true,
    plan: {
      events,
      backgroundAggregates: aggregates,
      cursors: nextCursors,
      deferredSignificantOccurrences: deferred.toString(),
    },
  };
}
