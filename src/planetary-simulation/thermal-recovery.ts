import type { PlanetaryEventCursor } from "./contracts/deterministic-event-scheduler";
import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalPersistenceCheckpoint, ThermalPersistenceJournalEntry, ThermalPersistenceHead } from "./contracts/thermal-persistence";

export type ThermalRecoveryError =
  | "missingCheckpoint"
  | "invalidCheckpoint"
  | "scopeMismatch"
  | "invalidJournalEntry"
  | "duplicateTransaction"
  | "duplicateSequence"
  | "journalGap"
  | "revisionChainMismatch"
  | "snapshotTimeRegression"
  | "snapshotTimeMismatch"
  | "duplicateAppliedEvent"
  | "invalidEventCursor";

export interface ThermalRecoveryResult {
  readonly ok: true;
  readonly head: ThermalPersistenceHead;
  readonly replayedEntries: number;
  readonly lastSequence: string;
  readonly appliedEventIds: readonly string[];
  readonly eventCursors: readonly PlanetaryEventCursor[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScope(value: unknown): value is ThermalScope {
  if (!isRecord(value)) return false;
  if (value.kind === "global") return true;
  return value.kind === "regional" && Number.isSafeInteger(value.regionId)
    && (value.regionId as number) >= 0;
}

function sameScope(a: ThermalScope, b: ThermalScope): boolean {
  return isScope(a) && isScope(b) && a.kind === b.kind && (a.kind === "global"
    || (b.kind === "regional" && a.regionId === b.regionId));
}

function decimal(value: string): bigint | null {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}

function validateEventCursors(cursors: readonly PlanetaryEventCursor[]): boolean {
  const ids = new Set<string>();
  for (const rawCursor of cursors as readonly unknown[]) {
    if (!isRecord(rawCursor) || typeof rawCursor.eventTypeId !== "string"
        || typeof rawCursor.nextBucketIndex !== "string"
        || !rawCursor.eventTypeId.trim() || decimal(rawCursor.nextBucketIndex) === null
        || ids.has(rawCursor.eventTypeId)) return false;
    ids.add(rawCursor.eventTypeId);
  }
  return true;
}

/**
 * Deterministically validates the checkpoint -> journal chain.
 * It does not mutate storage and never partially returns a recovered head.
 */
export function recoverThermalPersistence(
  checkpoint: ThermalPersistenceCheckpoint | null,
  journal: readonly ThermalPersistenceJournalEntry[],
  expectedScope: ThermalScope,
): ThermalRecoveryResult | { readonly ok: false; readonly error: ThermalRecoveryError; readonly detail?: string } {
  if (!checkpoint) return { ok: false, error: "missingCheckpoint" };
  if (!isRecord(checkpoint) || !isScope(checkpoint.scope)
      || !isRecord(checkpoint.snapshot) || !isScope(checkpoint.snapshot.scope)
      || typeof checkpoint.snapshot.accountedAtGameMicros !== "string"
      || !Array.isArray(checkpoint.snapshot.reservoirs)
      || (checkpoint.appliedEventIds !== undefined
        && (!Array.isArray(checkpoint.appliedEventIds)
          || !checkpoint.appliedEventIds.every(id => typeof id === "string")))
      || (checkpoint.eventCursors !== undefined && !Array.isArray(checkpoint.eventCursors))) {
    return { ok: false, error: "invalidCheckpoint" };
  }
  const checkpointSequence = decimal(checkpoint.checkpointSequence);
  const checkpointRevision = decimal(checkpoint.revision);
  if (checkpointSequence === null || checkpointRevision === null
      || !Number.isFinite(checkpoint.createdAtUnixMs) || checkpoint.createdAtUnixMs < 0
      || !sameScope(checkpoint.scope, expectedScope)
      || !sameScope(checkpoint.snapshot.scope, expectedScope)
      || !/^\d+$/.test(checkpoint.snapshot.accountedAtGameMicros)
      || !validateEventCursors(checkpoint.eventCursors ?? [])) {
    return { ok: false, error: "invalidCheckpoint" };
  }

  const appliedEventIds = new Set<string>();
  let eventCursors = [...(checkpoint.eventCursors ?? [])];
  for (const id of checkpoint.appliedEventIds ?? []) {
    if (!id.trim() || appliedEventIds.has(id)) return { ok: false, error: "duplicateAppliedEvent", detail: id };
    appliedEventIds.add(id);
  }

  const entries: ThermalPersistenceJournalEntry[] = [];
  for (const rawEntry of journal as readonly unknown[]) {
    if (!isRecord(rawEntry) || !isScope(rawEntry.scope)
        || typeof rawEntry.transactionId !== "string"
        || typeof rawEntry.sequence !== "string"
        || !isRecord(rawEntry.batch) || !Array.isArray(rawEntry.batch.events)
        || !isRecord(rawEntry.snapshot) || !isScope(rawEntry.snapshot.scope)
        || typeof rawEntry.snapshot.accountedAtGameMicros !== "string"
        || !Array.isArray(rawEntry.snapshot.reservoirs)) {
      return { ok: false, error: "invalidJournalEntry" };
    }
    const entry = rawEntry as unknown as ThermalPersistenceJournalEntry;
    const sequence = decimal(entry.sequence);
    if (sequence === null) return { ok: false, error: "invalidJournalEntry" };
    if (sequence > checkpointSequence) entries.push(entry);
  }
  const transactionIds = new Set<string>();
  const sequenceIds = new Set<string>();
  for (const entry of entries) {
    if (!entry.transactionId.trim() || !Number.isFinite(entry.committedAtUnixMs)
        || entry.committedAtUnixMs < 0 || decimal(entry.previousRevision) === null
        || decimal(entry.nextRevision) === null
        || !/^\d+$/.test(entry.batch.intervalStartGameMicros)
        || !/^\d+$/.test(entry.batch.intervalEndGameMicros)
        || !/^\d+$/.test(entry.snapshot.accountedAtGameMicros)) {
      return { ok: false, error: "invalidJournalEntry" };
    }
    if (!sameScope(entry.scope, expectedScope) || !sameScope(entry.snapshot.scope, expectedScope)) {
      return { ok: false, error: "scopeMismatch", detail: entry.transactionId };
    }
    if (transactionIds.has(entry.transactionId)) return { ok: false, error: "duplicateTransaction", detail: entry.transactionId };
    if (sequenceIds.has(entry.sequence)) return { ok: false, error: "duplicateSequence", detail: entry.sequence };
    transactionIds.add(entry.transactionId);
    sequenceIds.add(entry.sequence);
    const batchSourceIds = entry.batch.sourceEventIds ?? [];
    if (!Array.isArray(batchSourceIds)
        || !batchSourceIds.every(id => typeof id === "string")
        || (entry.appliedEventIds !== undefined
          && (!Array.isArray(entry.appliedEventIds)
            || !entry.appliedEventIds.every(id => typeof id === "string")))
        || entry.batch.events.some(event => !isRecord(event) || typeof event.eventId !== "string")) {
      return { ok: false, error: "invalidJournalEntry", detail: entry.transactionId };
    }
    if (entry.appliedEventIds !== undefined
        && (entry.appliedEventIds.length !== batchSourceIds.length
          || entry.appliedEventIds.some((id, index) => id !== batchSourceIds[index]))) {
      return { ok: false, error: "invalidJournalEntry", detail: entry.transactionId };
    }
    if (batchSourceIds.some(id => !id.trim()
        || !entry.batch.events.some(event => event.eventId.startsWith(`${id}:`)))) {
      return { ok: false, error: "invalidJournalEntry", detail: entry.transactionId };
    }
    if (entry.batch.nextEventCursors !== undefined
        && (!Array.isArray(entry.batch.nextEventCursors) || !validateEventCursors(entry.batch.nextEventCursors))) {
      return { ok: false, error: "invalidEventCursor", detail: entry.transactionId };
    }
    for (const id of entry.appliedEventIds ?? entry.batch.sourceEventIds ?? []) {
      if (!id.trim() || appliedEventIds.has(id)) return { ok: false, error: "duplicateAppliedEvent", detail: id };
      appliedEventIds.add(id);
    }
  }

  entries.sort((a, b) => {
    const left = BigInt(a.sequence), right = BigInt(b.sequence);
    return left < right ? -1 : left > right ? 1 : 0;
  });

  let revision = checkpoint.revision;
  let sequence = checkpointSequence;
  let snapshot: ThermalReservoirSnapshot = checkpoint.snapshot;
  for (const entry of entries) {
    const nextSequence = decimal(entry.sequence)!;
    if (nextSequence !== sequence + 1n) return { ok: false, error: "journalGap", detail: entry.sequence };
    if (entry.previousRevision !== revision
        || BigInt(entry.nextRevision) !== BigInt(revision) + 1n) {
      return { ok: false, error: "revisionChainMismatch", detail: entry.transactionId };
    }
    if (entry.batch.intervalStartGameMicros !== snapshot.accountedAtGameMicros
        || entry.batch.intervalEndGameMicros !== entry.snapshot.accountedAtGameMicros) {
      return { ok: false, error: "snapshotTimeMismatch", detail: entry.transactionId };
    }
    if (BigInt(entry.snapshot.accountedAtGameMicros) < BigInt(snapshot.accountedAtGameMicros)) {
      return { ok: false, error: "snapshotTimeRegression", detail: entry.transactionId };
    }
    if (entry.batch.nextEventCursors !== undefined) eventCursors = [...entry.batch.nextEventCursors];
    revision = entry.nextRevision;
    sequence = nextSequence;
    snapshot = entry.snapshot;
  }

  return {
    ok: true,
    head: { scope: expectedScope, revision, snapshot },
    replayedEntries: entries.length,
    lastSequence: sequence.toString(),
    appliedEventIds: [...appliedEventIds].sort(),
    eventCursors: [...eventCursors].sort((a, b) => a.eventTypeId < b.eventTypeId ? -1 : a.eventTypeId > b.eventTypeId ? 1 : 0),
  };
}
