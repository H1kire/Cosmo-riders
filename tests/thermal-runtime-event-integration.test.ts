import test from "node:test";
import assert from "node:assert/strict";
import { createPlanetaryThermalRuntime } from "../src/planetary-simulation/thermal-runtime.ts";
import type { ThermalReservoirSnapshot } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import type { ThermalTransferBatch } from "../src/planetary-simulation/contracts/thermal-transfer.ts";

const globalSnapshot = (time: string): ThermalReservoirSnapshot => ({
  scope: { kind: "global" },
  accountedAtGameMicros: time,
  reservoirs: [],
});

const policy = {
  maxStepGameMicros: "10",
  maxRegionsPerTick: 1,
  maxEventsPerJob: 8,
  maxReservoirsPerJob: 4,
};

test("runtime schedules, executes and commits significant events with their cursor", async () => {
  const committed: ThermalTransferBatch[] = [];
  const opening = globalSnapshot("0");
  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async readRevision(_scope, snapshot) {
        return snapshot.accountedAtGameMicros === "0" ? "0" : null;
      },
      async loadRecovered() {
        return {
          snapshot: opening,
          revision: "0",
          lastSequence: "0",
          appliedEventIds: [],
          eventCursors: [],
        };
      },
      async compareAndCommit(input) {
        committed.push(input.batch);
        return true;
      },
    },
    async prepareBatch(job) {
      return {
        intervalStartGameMicros: job.intervalStartGameMicros,
        intervalEndGameMicros: job.intervalEndGameMicros,
        events: [],
      };
    },
    eventModelForScope() {
      return {
        planetSeed: "1",
        definitions: [{ eventTypeId: "test-storm", cadenceGameMicros: "1", importance: "significant" }],
        schedulingBudget: { maxDefinitions: 4, maxSignificantEventsPerDefinition: 1 },
        maxSourceEvents: 4,
        maxTransferEvents: 8,
        resolveEffects() {
          return [{
            process: "other",
            sourceReservoirId: "surface",
            destinationReservoirId: "atmosphere",
            energyJ: 12,
          }];
        },
      };
    },
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate() {},
  });

  try {
    const result = await runtime.tick({
      global: opening,
      regional: [],
      activeRegionIds: [],
      targetGameMicros: "10",
      previousRegionCursor: null,
    });
    assert.equal(result.ok, true);
    assert.equal(committed.length, 1);
    const batch = committed[0];
    assert.ok(batch);
    assert.equal(batch.events.length, 1);
    assert.equal(batch.sourceEventIds?.length, 1);
    assert.deepEqual(batch.nextEventCursors, [{ eventTypeId: "test-storm", nextBucketIndex: "2" }]);
    const transfer = batch.events[0];
    assert.ok(transfer);
    assert.match(transfer.eventId, /^pe-[0-9a-f]{16}:0$/);
    assert.equal(transfer.energyJ, 12);
  } finally {
    runtime.dispose();
  }
});

test("runtime refuses event execution when durable recovered state is unavailable", async () => {
  const opening = globalSnapshot("0");
  const runtime = createPlanetaryThermalRuntime({
    policy,
    persistence: {
      async readRevision() { return "0"; },
      async compareAndCommit() { return true; },
    },
    async prepareBatch(job) {
      return { intervalStartGameMicros: job.intervalStartGameMicros, intervalEndGameMicros: job.intervalEndGameMicros, events: [] };
    },
    eventModelForScope() {
      return {
        planetSeed: "1",
        definitions: [],
        schedulingBudget: { maxDefinitions: 1, maxSignificantEventsPerDefinition: 1 },
        maxSourceEvents: 1,
        maxTransferEvents: 1,
        resolveEffects: () => [],
      };
    },
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate() {},
  });
  try {
    const result = await runtime.tick({
      global: opening,
      regional: [],
      activeRegionIds: [],
      targetGameMicros: "10",
      previousRegionCursor: null,
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.results[0].status, "rejected");
      assert.match(result.value.results[0].status === "rejected" ? result.value.results[0].reason : "", /RecoveredPersistenceState/);
    }
  } finally {
    runtime.dispose();
  }
});
