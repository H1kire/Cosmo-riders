import test from "node:test";
import assert from "node:assert/strict";
import { buildThermalEventExecutionPlan } from "../src/planetary-simulation/thermal-event-execution.ts";
import type { ScheduledPlanetaryEvent } from "../src/planetary-simulation/contracts/deterministic-event-scheduler.ts";

const event = (eventId: string, time: string): ScheduledPlanetaryEvent => ({
  eventId, eventTypeId: "storm", occurredAtGameMicros: time, bucketIndex: time, importance: "significant",
});
const effect = {
  process: "surfaceAtmosphereExchange" as const,
  sourceReservoirId: "surface",
  destinationReservoirId: "atmosphere",
  energyJ: 25,
};

test("significant events become deterministic thermal transfers with source identities", () => {
  const result = buildThermalEventExecutionPlan({
    intervalStartGameMicros: "100", intervalEndGameMicros: "200",
    events: [event("storm-b", "180"), event("storm-a", "120")],
    nextEventCursors: [{ eventTypeId: "storm", nextBucketIndex: "3" }],
    alreadyAppliedEventIds: [], firstTransferSequence: "7",
    maxSourceEvents: 4, maxTransferEvents: 8,
    resolveEffects: () => [effect, { ...effect, energyJ: 5 }],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.plan.appliedSourceEventIds, ["storm-a", "storm-b"]);
  assert.deepEqual(result.plan.batch.sourceEventIds, ["storm-a", "storm-b"]);
  assert.deepEqual(result.plan.batch.nextEventCursors, [{ eventTypeId: "storm", nextBucketIndex: "3" }]);
  assert.deepEqual(result.plan.batch.events.map(item => item.sequence), ["7", "8", "9", "10"]);
  assert.deepEqual(result.plan.batch.events.map(item => item.eventId), [
    "storm-a:0", "storm-a:1", "storm-b:0", "storm-b:1",
  ]);
  assert.equal(result.plan.nextTransferSequence, "11");
});

test("previously committed source events are skipped and never re-emitted", () => {
  const result = buildThermalEventExecutionPlan({
    intervalStartGameMicros: "100", intervalEndGameMicros: "200",
    events: [event("already-done", "120"), event("new-event", "150")],
    alreadyAppliedEventIds: ["already-done"], firstTransferSequence: "1",
    maxSourceEvents: 4, maxTransferEvents: 4,
    resolveEffects: () => [effect],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.plan.skippedAlreadyAppliedEventIds, ["already-done"]);
  assert.deepEqual(result.plan.batch.sourceEventIds, ["new-event"]);
  assert.deepEqual(result.plan.batch.events.map(item => item.eventId), ["new-event:0"]);
});

test("invalid intervals, duplicate identities, empty effects and budgets fail closed", () => {
  const base = {
    intervalStartGameMicros: "100", intervalEndGameMicros: "200",
    events: [event("same", "150")], alreadyAppliedEventIds: [],
    firstTransferSequence: "1", maxSourceEvents: 4, maxTransferEvents: 4,
    resolveEffects: () => [effect],
  };
  assert.equal(buildThermalEventExecutionPlan({ ...base, intervalEndGameMicros: "99" }).ok, false);
  assert.equal(buildThermalEventExecutionPlan({ ...base, events: [event("same", "150"), event("same", "160")] }).ok, false);
  assert.equal(buildThermalEventExecutionPlan({ ...base, resolveEffects: () => [] }).ok, false);
  assert.equal(buildThermalEventExecutionPlan({ ...base, maxTransferEvents: 0 }).ok, false);
  assert.equal(buildThermalEventExecutionPlan({ ...base, events: [event("same", "100")] }).ok, false);
});

test("invalid effect output is rejected without returning a partial batch", () => {
  const result = buildThermalEventExecutionPlan({
    intervalStartGameMicros: "0", intervalEndGameMicros: "10",
    events: [event("bad", "5")], alreadyAppliedEventIds: [], firstTransferSequence: "1",
    maxSourceEvents: 1, maxTransferEvents: 1,
    resolveEffects: () => [{ ...effect, energyJ: Number.NaN }],
  });
  assert.deepEqual(result, { ok: false, error: "invalidEffect", detail: "bad" });
});


test("already-applied replay skips physical effect resolution entirely", () => {
  let resolverCalls = 0;
  const result = buildThermalEventExecutionPlan({
    intervalStartGameMicros: "100", intervalEndGameMicros: "200",
    events: [event("committed-storm", "150")],
    nextEventCursors: [{ eventTypeId: "storm", nextBucketIndex: "8" }],
    alreadyAppliedEventIds: ["committed-storm"],
    firstTransferSequence: "12",
    maxSourceEvents: 2,
    maxTransferEvents: 2,
    resolveEffects() { resolverCalls++; return [effect]; },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(resolverCalls, 0);
  assert.deepEqual(result.plan.batch.events, []);
  assert.deepEqual(result.plan.batch.sourceEventIds, []);
  assert.deepEqual(result.plan.skippedAlreadyAppliedEventIds, ["committed-storm"]);
  assert.deepEqual(result.plan.batch.nextEventCursors, [{ eventTypeId: "storm", nextBucketIndex: "8" }]);
});
