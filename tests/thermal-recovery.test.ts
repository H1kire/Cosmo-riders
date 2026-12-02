import test from "node:test";
import assert from "node:assert/strict";
import { recoverThermalPersistence } from "../src/planetary-simulation/thermal-recovery.ts";
import type { ThermalPersistenceCheckpoint, ThermalPersistenceJournalEntry } from "../src/planetary-simulation/contracts/thermal-persistence.ts";

const scope = { kind: "global" } as const;
const snap = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
const checkpoint: ThermalPersistenceCheckpoint = {
  scope, revision: "4", snapshot: snap("100"), checkpointSequence: "12", createdAtUnixMs: 1000,
};
const entry = (overrides: Partial<ThermalPersistenceJournalEntry> = {}): ThermalPersistenceJournalEntry => ({
  transactionId: "tx-13", sequence: "13", scope, previousRevision: "4", nextRevision: "5",
  batch: { intervalStartGameMicros: "100", intervalEndGameMicros: "150", events: [] },
  snapshot: snap("150"), committedAtUnixMs: 1100, ...overrides,
});

test("recovery advances a valid checkpoint through a contiguous journal", () => {
  const result = recoverThermalPersistence(checkpoint, [entry()], scope);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.head.revision, "5");
  assert.equal(result.head.snapshot.accountedAtGameMicros, "150");
  assert.equal(result.replayedEntries, 1);
  assert.equal(result.lastSequence, "13");
});

test("recovery rejects a journal sequence gap", () => {
  const result = recoverThermalPersistence(checkpoint, [entry({ sequence: "14" })], scope);
  assert.deepEqual(result, { ok: false, error: "journalGap", detail: "14" });
});

test("recovery rejects a broken revision chain", () => {
  const result = recoverThermalPersistence(checkpoint, [entry({ previousRevision: "3" })], scope);
  assert.deepEqual(result, { ok: false, error: "revisionChainMismatch", detail: "tx-13" });
});

test("recovery rejects duplicate transaction IDs and wrong scopes", () => {
  const duplicate = entry({ sequence: "14", batch: { intervalStartGameMicros: "150", intervalEndGameMicros: "200", events: [] }, snapshot: snap("200"), previousRevision: "5", nextRevision: "6" });
  assert.equal(recoverThermalPersistence(checkpoint, [entry(), duplicate], scope).ok, false);
  const wrong = entry({ scope: { kind: "regional", regionId: 2 } });
  const result = recoverThermalPersistence(checkpoint, [wrong], scope);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error, "scopeMismatch");
});

test("recovery requires a checkpoint and rejects snapshot time mismatch", () => {
  assert.deepEqual(recoverThermalPersistence(null, [], scope), { ok: false, error: "missingCheckpoint" });
  const result = recoverThermalPersistence(checkpoint, [entry({ batch: { intervalStartGameMicros: "99", intervalEndGameMicros: "150", events: [] } })], scope);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error, "snapshotTimeMismatch");
});

test("recovery accepts the initial zero journal sequence", () => {
  const initial = { ...checkpoint, checkpointSequence: "0", revision: "0", snapshot: snap("0") };
  const result = recoverThermalPersistence(initial, [], scope);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.lastSequence, "0");
    assert.equal(result.head.revision, "0");
  }
});

test("recovery rejects malformed journal sequence instead of silently skipping it", () => {
  const result = recoverThermalPersistence(checkpoint, [entry({ sequence: "not-a-sequence" })], scope);
  assert.deepEqual(result, { ok: false, error: "invalidJournalEntry" });
});


test("recovery retains applied source event IDs across checkpoint and journal", () => {
  const anchored = { ...checkpoint, appliedEventIds: ["event-before-checkpoint"] };
  const next = entry({
    appliedEventIds: ["event-after-checkpoint"],
    batch: {
      intervalStartGameMicros: "100", intervalEndGameMicros: "150", events: [{ eventId: "event-after-checkpoint:0", sequence: "1", occurredAtGameMicros: "125", process: "other" as const, sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1 }],
      sourceEventIds: ["event-after-checkpoint"],
    },
  });
  const result = recoverThermalPersistence(anchored, [next], scope);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.appliedEventIds, ["event-after-checkpoint", "event-before-checkpoint"]);
});

test("recovery rejects duplicate source event identities across transactions", () => {
  const first = entry({
    appliedEventIds: ["storm-1"],
    batch: { intervalStartGameMicros: "100", intervalEndGameMicros: "150", events: [{ eventId: "storm-1:0", sequence: "1", occurredAtGameMicros: "125", process: "other" as const, sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1 }], sourceEventIds: ["storm-1"] },
  });
  const second = entry({
    transactionId: "tx-14", sequence: "14", previousRevision: "5", nextRevision: "6",
    appliedEventIds: ["storm-1"],
    batch: { intervalStartGameMicros: "150", intervalEndGameMicros: "200", events: [{ eventId: "storm-1:0", sequence: "2", occurredAtGameMicros: "175", process: "other" as const, sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1 }], sourceEventIds: ["storm-1"] },
    snapshot: snap("200"),
  });
  const result = recoverThermalPersistence(checkpoint, [first, second], scope);
  assert.deepEqual(result, { ok: false, error: "duplicateAppliedEvent", detail: "storm-1" });
});


test("recovery restores the latest significant-event cursor set", () => {
  const anchored = { ...checkpoint, eventCursors: [{ eventTypeId: "storm", nextBucketIndex: "4" }] };
  const next = entry({
    batch: {
      intervalStartGameMicros: "100", intervalEndGameMicros: "150", events: [],
      nextEventCursors: [{ eventTypeId: "storm", nextBucketIndex: "9" }],
    },
  });
  const result = recoverThermalPersistence(anchored, [next], scope);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.eventCursors, [{ eventTypeId: "storm", nextBucketIndex: "9" }]);
});

test("recovery rejects malformed or duplicate event cursors", () => {
  const malformed = { ...checkpoint, eventCursors: [{ eventTypeId: "storm", nextBucketIndex: "NaN" }] };
  assert.deepEqual(recoverThermalPersistence(malformed, [], scope), {
    ok: false, error: "invalidCheckpoint",
  });
  const duplicate = entry({
    batch: {
      intervalStartGameMicros: "100", intervalEndGameMicros: "150", events: [],
      nextEventCursors: [
        { eventTypeId: "storm", nextBucketIndex: "1" },
        { eventTypeId: "storm", nextBucketIndex: "2" },
      ],
    },
  });
  const result = recoverThermalPersistence(checkpoint, [duplicate], scope);
  assert.deepEqual(result, { ok: false, error: "invalidEventCursor", detail: "tx-13" });
});


test("recovery applies cursor snapshots in journal sequence order", () => {
  const first = entry({
    batch: {
      intervalStartGameMicros: "100", intervalEndGameMicros: "150", events: [],
      nextEventCursors: [{ eventTypeId: "storm", nextBucketIndex: "5" }],
    },
  });
  const second = entry({
    transactionId: "tx-14", sequence: "14", previousRevision: "5", nextRevision: "6",
    batch: {
      intervalStartGameMicros: "150", intervalEndGameMicros: "200", events: [],
      nextEventCursors: [{ eventTypeId: "storm", nextBucketIndex: "9" }],
    },
    snapshot: snap("200"),
  });
  const result = recoverThermalPersistence(checkpoint, [second, first], scope);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.eventCursors, [{ eventTypeId: "storm", nextBucketIndex: "9" }]);
});
