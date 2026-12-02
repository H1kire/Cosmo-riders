# Planetary Physical Event Model Application Lifecycle Integration

## Purpose

This stage connects the per-planet physical event model registry and durable configuration store to `PlanetaryThermalApplicationLifecycle`. The host no longer has to manually restore model selections and separately inject a provider when activating a planet.

## Activation sequence

When `physicalEventModels` is configured in `PlanetaryThermalApplicationLifecycleOptions`, activation now performs:

1. Create a planet-specific `PlanetaryPhysicalEventModelRegistry` using the host's registered executable model implementations.
2. Open the per-planet `PlanetaryPhysicalEventModelPersistence` store (or use the injected configuration-store factory).
3. Load and validate the exact persisted configuration, including body ID, planet seed, model descriptors, parameter snapshots, execution budgets and scope bindings.
4. If and only if no configuration exists, request explicit first-run selections from `initialSelections`, persist them with compare-and-swap, and validate the saved result.
5. Verify a binding exists for Global and every Regional scope active at startup.
6. Create the thermal runtime with an asynchronous event-model provider backed by the restored selections.
7. Load/initialize the thermal snapshots and complete activation.

A malformed configuration, unavailable pinned model version, descriptor/parameter mismatch, or missing required scope binding blocks runtime creation. There is no fallback to another model version.

## Runtime provider

The lifecycle resolves each scheduled job's exact scope against the in-memory registry and the durable selected `modelId@version` bindings. The provider is passed as the second argument to the host's `createRuntime(persistence, eventModelForScope)` factory. The host should forward it to `createPlanetaryThermalRuntime({ eventModelForScope, ... })`.

The provider is asynchronous because durable configuration is read and validated before a scope's model is returned. The thermal runtime continues to own event scheduling, deterministic effect execution, Rust/WASM processing, validation and transactional persistence.

## Regional activation

For a Regional scope that becomes active after startup, the lifecycle loads its thermal snapshot lazily. If no model binding exists and `defaultRegionalSelections(bodyId, regionId)` is supplied, the lifecycle obtains explicit default model IDs/versions and persists a new Regional binding using the current configuration revision before the runtime can process that region.

If no Regional default callback is configured, an unbound newly activated region is rejected. Existing model bindings are preserved during this append operation. A stale revision or unavailable model version blocks activation of that scope.

Only Global and Regional scopes are supported.

## Configuration updates

The active session exposes:

- `session.loadPhysicalEventModelConfiguration()` to read the validated durable configuration and its current revision;
- `session.updatePhysicalEventModels(expectedRevision, selections)` to persist a complete replacement selection set.

This operation:
- is rejected while a thermal tick is running;
- requires Global and every already-loaded Regional scope to remain explicitly bound;
- validates selected model IDs, versions and scope support through the registry-backed persistence service;
- uses IndexedDB compare-and-swap revision checks;
- takes effect for subsequent runtime jobs.

The game UI/host must supply the complete desired selection set and current persisted revision. It remains responsible for presenting migration decisions and parameter changes to the player; the lifecycle does not silently upgrade models.

## Resource ownership and failure handling

The application lifecycle owns both the thermal persistence connection and the physical-model configuration connection. Deactivation and disposal release both stores after the active thermal tick has settled. Activation failures dispose any created runtime and close both connections.

Configuration is validated before a new Global thermal snapshot is initialized, avoiding thermal-state initialization side effects when the model configuration is invalid.

## Boundaries

This stage wires lifecycle and runtime contracts but does not:
- invent physical model registrations, event rates or calibrated coefficients;
- implement game UI controls for selecting models;
- auto-migrate old model versions;
- change Rust thermal numerical authority;
- add a Local simulation scale;
- add continuous background simulation for inactive planets.

Concrete model implementations and their scientific parameter provenance remain host-provided.


## Concrete Runtime Factory Integration

```ts
import { createPlanetaryThermalApplicationRuntimeFactory } from "../src/planetary-simulation/thermal-application-runtime-factory";

const lifecycle = new PlanetaryThermalApplicationLifecycle({
  openPersistence: openPlanetThermalPersistence,
  createRuntime: createPlanetaryThermalApplicationRuntimeFactory({
    policy: thermalSchedulerPolicy,
    prepareBatch: prepareHostThermalBatch,
    // Production defaults to the bounded Rust/WASM Worker pool and Rust validator.
  }),
  physicalEventModels: physicalEventModelOptions,
  createInitialSnapshot,
});
```

The factory is the concrete composition point: it receives the lifecycle's per-planet persistence adapter and the asynchronous `eventModelForScope` provider, then forwards both to `createPlanetaryThermalRuntime`. It checks that the persistence object exposes both `readRevision` and atomic `compareAndCommit`; a lightweight lifecycle-only fake or read-only adapter is rejected rather than running without CAS.

The runtime requests the model separately for every scheduled job. Global and each Regional scope therefore resolve their own persisted `modelId@version` bindings. The provider reads the current validated configuration for each job. Since the application session rejects configuration updates while a tick is in progress, a configuration change cannot split one tick across model versions; the next tick sees the new persisted selections.

`tests/thermal-application-runtime-factory.test.ts` covers a single tick containing Global and two Regional jobs, verifies that each scope resolves its own event stream, and checks that each resulting transfer batch is committed through the persistence adapter.
