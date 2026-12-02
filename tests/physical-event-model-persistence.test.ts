import test from "node:test";
import assert from "node:assert/strict";
import type {
  PlanetaryPhysicalEventModelConfiguration,
  PlanetaryPhysicalEventModelConfigurationStore,
} from "../src/planetary-simulation/contracts/physical-event-model-persistence.ts";
import { PlanetaryPhysicalEventModelRegistry } from "../src/planetary-simulation/physical-event-model-registry.ts";
import { PlanetaryPhysicalEventModelPersistence } from "../src/planetary-simulation/physical-event-model-persistence.ts";

class MemoryConfigurationStore implements PlanetaryPhysicalEventModelConfigurationStore {
  value: PlanetaryPhysicalEventModelConfiguration | null = null;
  closed = false;

  async load(bodyId: string) {
    return this.value?.bodyId === bodyId ? structuredClone(this.value) : null;
  }

  async save(
    bodyId: string,
    expectedRevision: string | null,
    next: Omit<PlanetaryPhysicalEventModelConfiguration, "revision" | "updatedAtUnixMs">,
  ) {
    if ((this.value?.revision ?? null) !== expectedRevision || next.bodyId !== bodyId) return null;
    this.value = structuredClone({
      ...next,
      revision: (BigInt(this.value?.revision ?? "0") + 1n).toString(),
      updatedAtUnixMs: 1234,
    });
    return structuredClone(this.value);
  }

  close() { this.closed = true; }
}

function createRegistry(parameter = 12.5, version = "1.2.0", cadence = "1000000", maxDefinitions = 8) {
  const registry = new PlanetaryPhysicalEventModelRegistry("42", {
    scheduling: { maxDefinitions, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8,
    maxTransferEvents: 16,
  });
  assert.deepEqual(registry.register({
    descriptor: {
      modelId: "atmospheric-storms",
      version,
      supportedScopes: ["global", "regional"],
      parameters: [{ key: "heatTransfer", type: "number", unit: "W/K", required: true, minimum: 0 }],
      events: [{
        eventTypeId: "atmospheric-storm",
        cadenceGameMicros: cadence,
        importance: "significant",
        supportedScopes: ["global", "regional"],
        parameterKeys: ["heatTransfer"],
      }],
    },
    parameterValues: { heatTransfer: parameter },
    resolveEffects: () => [],
  }), { ok: true });
  return registry;
}

const globalBinding = {
  scope: { kind: "global" } as const,
  selections: [{ modelId: "atmospheric-storms", version: "1.2.0" }],
};
const regionalBinding = {
  scope: { kind: "regional", regionId: 7 } as const,
  selections: [{ modelId: "atmospheric-storms", version: "1.2.0" }],
};

test("saves exact model descriptor, version, parameter snapshot and scope bindings", async () => {
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  const saved = await persistence.save(null, [globalBinding, regionalBinding]);
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.equal(saved.configuration.revision, "1");
  assert.equal(saved.configuration.bodyId, "earth");
  assert.equal(saved.configuration.planetSeed, "42");
  assert.equal(saved.configuration.models[0]?.version, "1.2.0");
  assert.deepEqual(saved.configuration.models[0]?.parameterValues, { heatTransfer: 12.5 });
  assert.equal(saved.configuration.scopeBindings.length, 2);
});

test("restores persisted scope selections only when exact model version and parameters are installed", async () => {
  const store = new MemoryConfigurationStore();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await writer.save(null, [globalBinding, regionalBinding])).ok, true);

  const restarted = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  const loaded = await restarted.loadAndValidate();
  assert.equal(loaded.ok, true);
  const selection = await restarted.selectionsForScope({ kind: "regional", regionId: 7 });
  assert.deepEqual(selection, { ok: true, selections: regionalBinding.selections });
});

test("rejects unavailable model versions without silently selecting another version", async () => {
  const store = new MemoryConfigurationStore();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await writer.save(null, [globalBinding])).ok, true);
  const registryWithoutPinnedVersion = new PlanetaryPhysicalEventModelRegistry("42", {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8, maxTransferEvents: 16,
  });
  const restarted = new PlanetaryPhysicalEventModelPersistence("earth", store, registryWithoutPinnedVersion);
  assert.deepEqual(await restarted.loadAndValidate(), {
    ok: false, error: "unavailableModelVersion", detail: "atmospheric-storms@1.2.0",
  });
});

test("rejects changed parameter snapshots and changed model descriptors", async () => {
  const store = new MemoryConfigurationStore();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await writer.save(null, [globalBinding])).ok, true);

  const changedParameters = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry(13));
  assert.deepEqual(await changedParameters.loadAndValidate(), {
    ok: false, error: "modelParameterMismatch", detail: "atmospheric-storms@1.2.0",
  });
});

test("uses compare-and-swap revisions to reject stale configuration writers", async () => {
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await persistence.save(null, [globalBinding])).ok, true);
  assert.deepEqual(await persistence.save(null, [regionalBinding]), { ok: false, error: "revisionConflict" });
  assert.equal(store.value?.revision, "1");
});

test("rejects duplicate bindings for the same simulation scope", async () => {
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.deepEqual(await persistence.save(null, [globalBinding, globalBinding]), {
    ok: false, error: "duplicateScopeBinding",
  });
});

test("configuration is isolated by body ID and requires an explicit binding", async () => {
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await persistence.save(null, [globalBinding])).ok, true);
  assert.deepEqual(await persistence.selectionsForScope({ kind: "regional", regionId: 7 }), {
    ok: false, error: "scopeMismatch", detail: "regional:7",
  });
  const otherPlanet = new PlanetaryPhysicalEventModelPersistence("mars", store, createRegistry());
  assert.deepEqual(await otherPlanet.loadAndValidate(), {
    ok: false, error: "invalidConfiguration", detail: "configurationNotFound",
  });
});

test("configuration service closes its underlying durable store", () => {
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  persistence.close();
  assert.equal(store.closed, true);
});


test("model version migration is explicit, revision-guarded and replaces the pinned version", async () => {
  const store = new MemoryConfigurationStore();
  const original = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await original.save(null, [globalBinding])).ok, true);

  const updatedBinding = {
    scope: { kind: "global" } as const,
    selections: [{ modelId: "atmospheric-storms", version: "2.0.0" }],
  };
  const migrated = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry(15, "2.0.0"));
  const result = await migrated.migrate("1", [updatedBinding]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.configuration.revision, "2");
    assert.equal(result.configuration.models[0]?.version, "2.0.0");
    assert.deepEqual(result.configuration.models[0]?.parameterValues, { heatTransfer: 15 });
  }
  assert.deepEqual(await migrated.migrate("1", [updatedBinding]), {
    ok: false, error: "revisionConflict",
  });
});


test("save rejects model bindings to unsupported Global or Regional scopes before writing", async () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("42", {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8, maxTransferEvents: 16,
  });
  assert.deepEqual(registry.register({
    descriptor: {
      modelId: "global-only", version: "1.0.0", supportedScopes: ["global"],
      parameters: [],
      events: [{
        eventTypeId: "global-event", cadenceGameMicros: "100",
        importance: "significant", supportedScopes: ["global"], parameterKeys: [],
      }],
    },
    parameterValues: {},
    resolveEffects: () => [],
  }), { ok: true });
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, registry);
  const result = await persistence.save(null, [{
    scope: { kind: "regional", regionId: 1 },
    selections: [{ modelId: "global-only", version: "1.0.0" }],
  }]);
  assert.deepEqual(result, { ok: false, error: "scopeMismatch", detail: "global-only@1.0.0" });
  assert.equal(store.value, null);
});


test("rejects a persisted model configuration when the deterministic planet seed changes", async () => {
  const store = new MemoryConfigurationStore();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await writer.save(null, [globalBinding])).ok, true);
  const differentSeedRegistry = new PlanetaryPhysicalEventModelRegistry("43", {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8, maxTransferEvents: 16,
  });
  assert.deepEqual(differentSeedRegistry.register({
    descriptor: {
      modelId: "atmospheric-storms", version: "1.2.0",
      supportedScopes: ["global", "regional"],
      parameters: [{ key: "heatTransfer", type: "number", unit: "W/K", required: true, minimum: 0 }],
      events: [{
        eventTypeId: "atmospheric-storm", cadenceGameMicros: "1000000",
        importance: "significant", supportedScopes: ["global", "regional"], parameterKeys: ["heatTransfer"],
      }],
    },
    parameterValues: { heatTransfer: 12.5 },
    resolveEffects: () => [],
  }), { ok: true });
  const restarted = new PlanetaryPhysicalEventModelPersistence("earth", store, differentSeedRegistry);
  assert.deepEqual(await restarted.loadAndValidate(), {
    ok: false, error: "invalidConfiguration",
  });
});


test("rejects empty scope bindings and models without events for that scope", async () => {
  const store = new MemoryConfigurationStore();
  const persistence = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.deepEqual(await persistence.save(null, [{
    scope: { kind: "global" }, selections: [],
  }]), { ok: false, error: "invalidConfiguration" });

  const regionalOnly = new PlanetaryPhysicalEventModelRegistry("42", {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 4 },
    maxSourceEvents: 8, maxTransferEvents: 16,
  });
  assert.deepEqual(regionalOnly.register({
    descriptor: {
      modelId: "regional-weather", version: "1.0.0",
      supportedScopes: ["global", "regional"],
      parameters: [],
      events: [{
        eventTypeId: "regional-storm", cadenceGameMicros: "100",
        importance: "significant", supportedScopes: ["regional"], parameterKeys: [],
      }],
    },
    parameterValues: {},
    resolveEffects: () => [],
  }), { ok: true });
  const regionalPersistence = new PlanetaryPhysicalEventModelPersistence("earth", store, regionalOnly);
  assert.deepEqual(await regionalPersistence.save(null, [{
    scope: { kind: "global" }, selections: [{ modelId: "regional-weather", version: "1.0.0" }],
  }]), { ok: false, error: "scopeMismatch", detail: "regional-weather@1.0.0" });
});


test("rejects a changed descriptor even when model ID and version remain the same", async () => {
  const store = new MemoryConfigurationStore();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await writer.save(null, [globalBinding])).ok, true);
  const changedDescriptor = new PlanetaryPhysicalEventModelPersistence(
    "earth", store, createRegistry(12.5, "1.2.0", "2000000"),
  );
  assert.deepEqual(await changedDescriptor.loadAndValidate(), {
    ok: false, error: "modelDescriptorMismatch", detail: "atmospheric-storms@1.2.0",
  });
});


test("rejects changed scheduler and execution budgets on restore", async () => {
  const store = new MemoryConfigurationStore();
  const writer = new PlanetaryPhysicalEventModelPersistence("earth", store, createRegistry());
  assert.equal((await writer.save(null, [globalBinding])).ok, true);
  const changedBudget = new PlanetaryPhysicalEventModelPersistence(
    "earth", store, createRegistry(12.5, "1.2.0", "1000000", 9),
  );
  assert.deepEqual(await changedBudget.loadAndValidate(), {
    ok: false, error: "invalidConfiguration",
  });
});
