import test from "node:test";
import assert from "node:assert/strict";
import { createPlanetaryThermalApplicationRuntimeFactory } from "../src/planetary-simulation/thermal-application-runtime-factory.ts";
import type { ThermalReservoirSnapshot, ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import type { ThermalTransferBatch } from "../src/planetary-simulation/contracts/thermal-transfer.ts";
import type { ThermalApplicationPersistence } from "../src/planetary-simulation/thermal-application-lifecycle.ts";
import type { PlanetaryThermalPersistence } from "../src/planetary-simulation/thermal-runtime.ts";

const snapshot = (scope: ThermalScope, time = "0"): ThermalReservoirSnapshot => ({
  scope,
  accountedAtGameMicros: time,
  reservoirs: [],
});

const scopeKey = (scope: ThermalScope) => scope.kind === "global" ? "global" : `regional:${scope.regionId}`;

const policy = {
  maxStepGameMicros: "10",
  maxRegionsPerTick: 2,
  maxEventsPerJob: 8,
  maxReservoirsPerJob: 4,
};

test("lifecycle runtime factory executes distinct pinned models for Global and each Regional scope in one tick", async () => {
  const scopes: ThermalScope[] = [
    { kind: "global" },
    { kind: "regional", regionId: 3 },
    { kind: "regional", regionId: 8 },
  ];
  const heads = new Map(scopes.map(scope => [scopeKey(scope), snapshot(scope)]));
  const commits: { scope: ThermalScope; batch: ThermalTransferBatch }[] = [];
  const resolvedEventTypes: string[] = [];

  const persistence: ThermalApplicationPersistence & PlanetaryThermalPersistence = {
    async initialize() { return true; },
    close() {},
    async acquireLease() { return null; },
    async renewLease() { return null; },
    async releaseLease() { return false; },
    async getLeaseStatus() { return { state: "free" as const, lease: null }; },
    async listQuarantines() { return []; },
    async putQuarantine() { throw new Error("unused"); },
    async clearQuarantine() { return false; },
    async loadRecovered(scope) {
      const value = heads.get(scopeKey(scope));
      assert.ok(value);
      return { snapshot: value, revision: "0", lastSequence: "0", replayedEntries: 0, appliedEventIds: [], eventCursors: [] };
    },
    async readRevision(scope) {
      return heads.has(scopeKey(scope)) ? "0" : null;
    },
    async compareAndCommit(input) {
      commits.push({ scope: input.scope, batch: input.batch });
      heads.set(scopeKey(input.scope), input.candidate);
      return true;
    },
  };

  const createRuntime = createPlanetaryThermalApplicationRuntimeFactory({
    policy,
    async prepareBatch(job) {
      return {
        intervalStartGameMicros: job.intervalStartGameMicros,
        intervalEndGameMicros: job.intervalEndGameMicros,
        events: [],
      };
    },
    executor: {
      async submit({ job, openingSnapshot }) {
        return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
      },
    },
    async validateCandidate() {},
  });

  const composedRuntime = createRuntime(
    persistence,
    async job => {
      const suffix = scopeKey(job.scope).replace(":", "-");
      return {
        planetSeed: "7",
        definitions: [{
          eventTypeId: `event-${suffix}`,
          cadenceGameMicros: "1",
          importance: "significant",
        }],
        schedulingBudget: { maxDefinitions: 1, maxSignificantEventsPerDefinition: 1 },
        maxSourceEvents: 2,
        maxTransferEvents: 2,
        resolveEffects(event) {
          resolvedEventTypes.push(event.eventTypeId);
          return [{
            process: "other",
            sourceReservoirId: "source",
            destinationReservoirId: "destination",
            energyJ: 1,
          }];
        },
      };
    },
  );

  try {
    const result = await composedRuntime.tick({
      global: snapshot({ kind: "global" }),
      regional: [snapshot({ kind: "regional", regionId: 3 }), snapshot({ kind: "regional", regionId: 8 })],
      activeRegionIds: [3, 8],
      targetGameMicros: "10",
      previousRegionCursor: null,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(
      commits.map(item => scopeKey(item.scope)).sort(),
      ["global", "regional:3", "regional:8"],
    );
    assert.deepEqual(resolvedEventTypes.sort(), ["event-global", "event-regional-3", "event-regional-8"]);
    for (const commit of commits) {
      assert.equal(commit.batch.events.length, 1);
      assert.equal(commit.batch.sourceEventIds?.length, 1);
    }
  } finally {
    composedRuntime.dispose();
  }
});

test("runtime factory requires transactional persistence instead of silently omitting CAS", () => {
  const createRuntime = createPlanetaryThermalApplicationRuntimeFactory({
    policy,
    async prepareBatch(job) {
      return {
        intervalStartGameMicros: job.intervalStartGameMicros,
        intervalEndGameMicros: job.intervalEndGameMicros,
        events: [],
      };
    },
    executor: { async submit({ job, openingSnapshot }) {
      return { ...openingSnapshot, accountedAtGameMicros: job.intervalEndGameMicros };
    } },
    async validateCandidate() {},
  });

  assert.throws(
    () => createRuntime({ initialize: async () => true, loadRecovered: async () => { throw new Error("unused"); }, acquireLease: async () => null, renewLease: async () => null, releaseLease: async () => false, getLeaseStatus: async () => ({ state: "free" as const, lease: null }), listQuarantines: async () => [], putQuarantine: async () => { throw new Error("unused"); }, clearQuarantine: async () => false, close() {} }, undefined),
    /thermalApplicationRuntimeRequiresTransactionalPersistence/,
  );
});
