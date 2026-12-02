import test from "node:test";
import assert from "node:assert/strict";
import { createPlanetaryThermalRuntime } from "../src/planetary-simulation/thermal-runtime.ts";
import { planDeterministicPlanetaryEvents } from "../src/planetary-simulation/contracts/deterministic-event-scheduler.ts";
import type { ThermalReservoirSnapshot } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";

const globalSnapshot: ThermalReservoirSnapshot = {
  accountedAtGameMicros: "0", scope: { kind: "global" }, reservoirs: [],
};
const policy = {
  maxStepGameMicros: "10", maxRegionsPerTick: 2, maxEventsPerJob: 8, maxReservoirsPerJob: 4,
};

test("runtime composes scheduler, executor, validator and atomic persistence in order", async () => {
  const order: string[] = [];
  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async readRevision() { order.push("revision"); return "7"; },
      async compareAndCommit({ expectedRevision, candidate }) {
        order.push("cas");
        assert.equal(expectedRevision, "7");
        assert.equal(candidate.accountedAtGameMicros, "10");
        return true;
      },
    },
    async prepareBatch(job) {
      order.push("prepare");
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    executor: {
      async submit({ job, openingSnapshot }) {
        order.push("rust-executor");
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate(_opening, candidate) {
      order.push("rust-validator");
      assert.equal(candidate.accountedAtGameMicros, "10");
    },
  });

  const result = await runtime.tick({
    global: globalSnapshot, regional: [], activeRegionIds: [], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.results.map(item => item.status), ["committed"]);
  assert.deepEqual(order, ["revision", "prepare", "rust-executor", "rust-validator", "cas"]);
  runtime.dispose();
  assert.equal(runtime.isDisposed, true);
});

test("runtime refuses ticks after disposal", async () => {
  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async readRevision() { return "1"; },
      async compareAndCommit() { return true; },
    },
    async prepareBatch(job) {
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    executor: { async submit({ job, openingSnapshot }) { return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros }; } },
    async validateCandidate() {},
  });
  runtime.dispose();
  const result = await runtime.tick({
    global: globalSnapshot, regional: [], activeRegionIds: [], targetGameMicros: "10",
    previousRegionCursor: null,
  });
  assert.deepEqual(result, { ok: false, error: "runtimeDisposed" });
});


test("runtime restores idempotency ledger, skips replay after recovery and advances persisted cursors", async () => {
  let head: ThermalReservoirSnapshot = globalSnapshot;
  let revision = "0";
  let appliedEventIds: string[] = [];
  let eventCursors: { eventTypeId: string; nextBucketIndex: string }[] = [];
  let resolverCalls = 0;
  const batches: { events: readonly { eventId: string }[]; sourceEventIds?: readonly string[]; nextEventCursors?: readonly { eventTypeId: string; nextBucketIndex: string }[] }[] = [];
  const model = {
    planetSeed: "44",
    definitions: [{ eventTypeId: "storm", cadenceGameMicros: "1", importance: "significant" as const }],
    schedulingBudget: { maxDefinitions: 1, maxSignificantEventsPerDefinition: 1 },
    maxSourceEvents: 2,
    maxTransferEvents: 4,
    resolveEffects() {
      resolverCalls++;
      return [{ process: "other" as const, sourceReservoirId: "surface", destinationReservoirId: "atmosphere", energyJ: 1 }];
    },
  };
  const firstPlan = planDeterministicPlanetaryEvents({
    planetSeed: model.planetSeed, scope: { kind: "global" },
    intervalStartGameMicros: "0", intervalEndGameMicros: "10",
    definitions: model.definitions, cursors: [], budget: model.schedulingBudget,
  });
  assert.equal(firstPlan.ok, true);
  if (!firstPlan.ok || firstPlan.plan.events.length === 0) return;
  appliedEventIds = firstPlan.plan.events.map(item => item.eventId);

  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async loadRecovered() {
        return { snapshot: head, revision, lastSequence: revision, appliedEventIds: [...appliedEventIds], eventCursors: [...eventCursors] };
      },
      async readRevision(_scope, opening) {
        return JSON.stringify(opening) === JSON.stringify(head) ? revision : null;
      },
      async compareAndCommit(input) {
        assert.equal(input.expectedRevision, revision);
        head = input.candidate;
        revision = (BigInt(revision) + 1n).toString();
        batches.push(input.batch);
        for (const id of input.batch.sourceEventIds ?? []) if (!appliedEventIds.includes(id)) appliedEventIds.push(id);
        eventCursors = [...(input.batch.nextEventCursors ?? eventCursors)];
        return true;
      },
    },
    eventModelForScope() { return model; },
    async prepareBatch(job) {
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    executor: { async submit({ job, openingSnapshot }) { return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros }; } },
    async validateCandidate() {},
  });
  try {
    const first = await runtime.tick({ global: head, regional: [], activeRegionIds: [], targetGameMicros: "10", previousRegionCursor: null });
    assert.equal(first.ok, true);
    assert.equal(resolverCalls, 0, "recovered source event must not be resolved or applied twice");
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.events.length, 0);
    assert.equal(batches[0]?.sourceEventIds, undefined);
    assert.deepEqual(batches[0]?.nextEventCursors, firstPlan.plan.cursors);
    assert.deepEqual(eventCursors, firstPlan.plan.cursors);

    const secondPlan = planDeterministicPlanetaryEvents({
      planetSeed: model.planetSeed, scope: { kind: "global" },
      intervalStartGameMicros: "10", intervalEndGameMicros: "20",
      definitions: model.definitions, cursors: eventCursors, budget: model.schedulingBudget,
    });
    assert.equal(secondPlan.ok, true);
    if (!secondPlan.ok) return;
    assert.equal(secondPlan.plan.events.length, 1, "the persisted cursor should resume the next deferred occurrence");
    const second = await runtime.tick({ global: head, regional: [], activeRegionIds: [], targetGameMicros: "20", previousRegionCursor: null });
    assert.equal(second.ok, true);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1]?.nextEventCursors, secondPlan.plan.cursors);
    assert.equal(resolverCalls, secondPlan.plan.events.length, "only the next uncommitted occurrence may resolve effects");
    assert.deepEqual(batches[1]?.sourceEventIds, secondPlan.plan.events.map(item => item.eventId));
    const committedIds = batches.flatMap(batch => [...(batch.sourceEventIds ?? [])]);
    assert.equal(new Set(committedIds).size, committedIds.length);
  } finally { runtime.dispose(); }
});
