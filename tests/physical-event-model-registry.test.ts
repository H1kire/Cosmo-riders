import test from "node:test";
import assert from "node:assert/strict";
import {
  PlanetaryPhysicalEventModelRegistry,
  createPhysicalEventModelProvider,
} from "../src/planetary-simulation/physical-event-model-registry.ts";
import type { PhysicalEventModelRegistration } from "../src/planetary-simulation/contracts/physical-event-model.ts";

const budget = {
  scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 2 },
  maxSourceEvents: 8,
  maxTransferEvents: 16,
};

function registration(overrides: Partial<PhysicalEventModelRegistration> = {}): PhysicalEventModelRegistration {
  return {
    descriptor: {
      modelId: "atmospheric-storms",
      version: "1.0.0",
      supportedScopes: ["global", "regional"],
      parameters: [
        { key: "heatTransfer", type: "number", unit: "W/K", required: true, minimum: 0, maximum: 1_000_000 },
        { key: "stormClass", type: "enum", required: true, allowedValues: ["weak", "strong"] },
      ],
      events: [{
        eventTypeId: "atmospheric-storm",
        cadenceGameMicros: "1000000",
        importance: "significant",
        supportedScopes: ["global", "regional"],
        parameterKeys: ["heatTransfer", "stormClass"],
      }],
    },
    parameterValues: { heatTransfer: 12.5, stormClass: "strong" },
    resolveEffects: (_event, parameters) => [{
      process: "surfaceAtmosphereExchange",
      sourceReservoirId: parameters.stormClass === "strong" ? "surface" : "surface",
      destinationReservoirId: "atmosphere",
      energyJ: Number(parameters.heatTransfer),
    }],
    ...overrides,
  };
}

test("registry accepts a valid versioned model and resolves validated parameters", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("42", budget);
  assert.deepEqual(registry.register(registration()), { ok: true });
  const resolved = registry.resolveForScope({ kind: "regional", regionId: 3 }, [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "regional", regionId: 3 } },
  ]);
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  assert.deepEqual(resolved.model.definitions, [{
    eventTypeId: "atmospheric-storm",
    cadenceGameMicros: "1000000",
    importance: "significant",
  }]);
  assert.equal(resolved.model.planetSeed, "42");
  assert.equal(resolved.model.resolveEffects({
    eventId: "event-1", eventTypeId: "atmospheric-storm", occurredAtGameMicros: "10",
    bucketIndex: "0", importance: "significant",
  })[0].energyJ, 12.5);
});

test("registry rejects duplicate versions and never falls back to another version", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("1", budget);
  assert.deepEqual(registry.register(registration()), { ok: true });
  assert.deepEqual(registry.register(registration()), { ok: false, error: "duplicateModelVersion" });
  assert.deepEqual(registry.resolveForScope({ kind: "global" }, [
    { modelId: "atmospheric-storms", version: "2.0.0", scope: { kind: "global" } },
  ]), { ok: false, error: "modelNotFound", detail: "atmospheric-storms@2.0.0" });
});

test("registry rejects missing, unknown and out-of-range parameter values", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("1", budget);
  const missing = registration({ parameterValues: { heatTransfer: 2 } });
  assert.deepEqual(registry.register(missing), { ok: false, error: "missingParameterValue" });
  const unknown = registration({ parameterValues: { heatTransfer: 2, stormClass: "weak", extra: true } });
  assert.deepEqual(registry.register(unknown), { ok: false, error: "unknownParameterValue" });
  const outOfRange = registration({ parameterValues: { heatTransfer: -1, stormClass: "weak" } });
  assert.deepEqual(registry.register(outOfRange), { ok: false, error: "invalidParameterValue" });
});

test("registry filters definitions by scope and rejects unsupported scopes", () => {
  const model = registration({
    descriptor: {
      ...registration().descriptor,
      events: [{
        eventTypeId: "regional-dust-storm",
        cadenceGameMicros: "50",
        importance: "background",
        supportedScopes: ["regional"],
        parameterKeys: [],
      }],
    },
  });
  const registry = new PlanetaryPhysicalEventModelRegistry("1", budget);
  assert.deepEqual(registry.register(model), { ok: true });
  const regional = registry.resolveForScope({ kind: "regional", regionId: 8 }, [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "regional", regionId: 8 } },
  ]);
  assert.equal(regional.ok, true);
  const global = registry.resolveForScope({ kind: "global" }, [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "global" } },
  ]);
  assert.deepEqual(global, { ok: false, error: "modelNotFound" });
});

test("selected models cannot register colliding event stream identifiers", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("1", budget);
  assert.deepEqual(registry.register(registration()), { ok: true });
  const second = registration({
    descriptor: { ...registration().descriptor, modelId: "second-model" },
  });
  assert.deepEqual(registry.register(second), { ok: true });
  assert.deepEqual(registry.resolveForScope({ kind: "global" }, [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "global" } },
    { modelId: "second-model", version: "1.0.0", scope: { kind: "global" } },
  ]), { ok: false, error: "duplicateEventType", detail: "atmospheric-storm" });
});

test("runtime provider adapts explicit model selections without implicit version lookup", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("77", budget);
  assert.deepEqual(registry.register(registration()), { ok: true });
  const provider = createPhysicalEventModelProvider(registry, () => [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "global" } },
  ]);
  const model = provider({
    scope: { kind: "global" }, intervalStartGameMicros: "0", intervalEndGameMicros: "10",
    priority: 255, integrationBudget: { maxEvents: 8, maxReservoirs: 4 },
  }, {
    scope: { kind: "global" }, accountedAtGameMicros: "0", reservoirs: [],
  });
  assert.equal(model.planetSeed, "77");
  assert.equal(model.definitions[0].eventTypeId, "atmospheric-storm");
});


test("registry rejects a selection whose declared scope differs from the scheduled scope", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("1", budget);
  assert.deepEqual(registry.register(registration()), { ok: true });
  assert.deepEqual(registry.resolveForScope({ kind: "regional", regionId: 4 }, [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "regional", regionId: 5 } },
  ]), { ok: false, error: "invalidScope", detail: "atmospheric-storms@1.0.0" });
});


test("registry snapshots validated descriptors, parameters and budgets", () => {
  const mutableBudget = {
    scheduling: { maxDefinitions: 8, maxSignificantEventsPerDefinition: 2 },
    maxSourceEvents: 8,
    maxTransferEvents: 16,
  };
  const mutableRegistration = registration();
  const registry = new PlanetaryPhysicalEventModelRegistry("9", mutableBudget);
  assert.deepEqual(registry.register(mutableRegistration), { ok: true });

  mutableBudget.scheduling.maxDefinitions = 0;
  (mutableRegistration.parameterValues as Record<string, string | number | boolean>).heatTransfer = 999;
  (mutableRegistration.descriptor.events[0] as { cadenceGameMicros: string }).cadenceGameMicros = "1";

  const result = registry.resolveForScope({ kind: "global" }, [
    { modelId: "atmospheric-storms", version: "1.0.0", scope: { kind: "global" } },
  ]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.model.definitions[0].cadenceGameMicros, "1000000");
  assert.equal(result.model.schedulingBudget.maxDefinitions, 8);
  assert.equal(result.model.resolveEffects({
    eventId: "immutable-event", eventTypeId: "atmospheric-storm",
    occurredAtGameMicros: "1", bucketIndex: "0", importance: "significant",
  })[0].energyJ, 12.5);
});


test("registry rejects invalid model versions and unresolved event parameters", () => {
  const registry = new PlanetaryPhysicalEventModelRegistry("1", budget);
  const invalidVersion = registration({
    descriptor: { ...registration().descriptor, version: "latest" },
  });
  assert.deepEqual(registry.register(invalidVersion), { ok: false, error: "invalidModelVersion" });
  const unknownEventParameter = registration({
    descriptor: {
      ...registration().descriptor,
      events: [{
        ...registration().descriptor.events[0],
        parameterKeys: ["not-registered"],
      }],
    },
  });
  assert.deepEqual(registry.register(unknownEventParameter), { ok: false, error: "unknownEventParameter" });
  const missingResolver = registration({ resolveEffects: undefined as unknown as PhysicalEventModelRegistration["resolveEffects"] });
  assert.deepEqual(registry.register(missingResolver), { ok: false, error: "invalidModelImplementation" });
});
