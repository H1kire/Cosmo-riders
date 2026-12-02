import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryPhysicalEventModelIndexedDbStore } from "../src/planetary-simulation/physical-event-model-indexeddb-store.ts";

const available = typeof globalThis.indexedDB !== "undefined";
let counter = 0;
const configuration = (bodyId: string) => ({
  schemaVersion: 1 as const,
  bodyId,
  planetSeed: "42",
  registryBudget: {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8, maxTransferEvents: 16,
  },
  models: [{
    modelId: "weather",
    version: "1.0.0",
    descriptor: {
      modelId: "weather", version: "1.0.0", supportedScopes: ["global"] as const,
      parameters: [], events: [{
        eventTypeId: "storm", cadenceGameMicros: "1000",
        importance: "significant" as const, supportedScopes: ["global"] as const, parameterKeys: [],
      }],
    },
    parameterValues: {},
  }],
  scopeBindings: [{
    scope: { kind: "global" } as const,
    selections: [{ modelId: "weather", version: "1.0.0" }],
  }],
});

async function openStore(bodyId: string) {
  return PlanetaryPhysicalEventModelIndexedDbStore.open(bodyId, {
    databaseName: `physical-model-test-${++counter}`,
    now: () => 4567,
  });
}

test("IndexedDB model configuration store persists per-planet configuration and revisions", { skip: !available }, async () => {
  const store = await openStore("earth");
  try {
    const saved = await store.save("earth", null, configuration("earth"));
    assert.equal(saved?.revision, "1");
    assert.equal(saved?.updatedAtUnixMs, 4567);
    assert.deepEqual(await store.load("earth"), saved);
    const updated = await store.save("earth", "1", {
      ...configuration("earth"),
      scopeBindings: [],
    });
    assert.equal(updated?.revision, "2");
    assert.equal((await store.load("earth"))?.scopeBindings.length, 0);
  } finally {
    store.close();
  }
});

test("IndexedDB model configuration store rejects stale writers atomically", { skip: !available }, async () => {
  const store = await openStore("mars");
  try {
    assert.equal((await store.save("mars", null, configuration("mars")))?.revision, "1");
    const [first, second] = await Promise.all([
      store.save("mars", "1", { ...configuration("mars"), scopeBindings: [] }),
      store.save("mars", "1", { ...configuration("mars"), models: [] }),
    ]);
    assert.equal([first, second].filter(Boolean).length, 1);
    assert.equal((await store.load("mars"))?.revision, "2");
  } finally {
    store.close();
  }
});

test("IndexedDB model configuration store rejects cross-planet access", { skip: !available }, async () => {
  const store = await openStore("venus");
  try {
    await assert.rejects(() => store.load("earth"), /Store belongs to another planet/);
    await assert.rejects(() => store.save("earth", null, configuration("earth")), /Store belongs to another planet/);
  } finally {
    store.close();
  }
});
