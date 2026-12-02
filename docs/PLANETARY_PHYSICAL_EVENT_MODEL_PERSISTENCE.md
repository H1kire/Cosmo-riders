# Planetary Physical Event Model Persistence & Version Pinning

## Purpose

Physical event models are now selected by exact `modelId@version` and explicit simulation scope. This layer persists that selection per planet so a restart cannot silently switch a planet to a different model build or parameter set.

## Persisted configuration

`PlanetaryPhysicalEventModelConfiguration` stores:

- schema version;
- planet `bodyId` and exact deterministic `planetSeed`;
- monotonically increasing decimal-string revision;
- update timestamp;
- exact model descriptors and versions;
- scheduler and event-execution budgets that affect deterministic processing;
- validated parameter-value snapshots;
- explicit model selections for Global and individual Regional scopes.

Executable resolver functions are deliberately not serialized. The installed application must provide the implementation for the exact pinned model version. The deterministic planet seed is persisted and compared during restore so a model configuration cannot be reused against a regenerated planet with a different seed.

## Storage

`PlanetaryPhysicalEventModelIndexedDbStore.open(bodyId)` creates a planet-isolated IndexedDB database:

`cosmo-riders-planetary-models:<encoded-body-id>`

The store provides:

- durable configuration load;
- atomic compare-and-swap save;
- monotonic revision assignment;
- stale-writer rejection;
- strict body-ID isolation;
- orderly close.

The model configuration is stored separately from thermal state/checkpoint journals. This keeps code/configuration metadata out of numerical reservoir snapshots while retaining per-planet durability.

## Save and restore

`PlanetaryPhysicalEventModelPersistence.open(bodyId, registry)` creates the per-planet service.

- `save(expectedRevision, selections)` snapshots the exact registered descriptors and parameter values for all selected model versions, then writes the scope bindings atomically.
- `loadAndValidate()` checks schema, body identity and seed, revision, timestamp, duplicate bindings/selections, installed model availability, exact descriptor equality, exact parameter equality, exact execution-budget equality, and scope/event compatibility.
- `selectionsForScope(scope)` returns only the persisted explicit selection for that exact Global or Regional scope.
- `close()` closes the underlying IndexedDB connection.

At restart, the host must first register the executable implementations available in the current build, then call `loadAndValidate()`. Missing pinned code is an explicit error; the system never falls back to a newer version. A changed descriptor or parameter snapshot is also rejected.

## Explicit migration

`migrate(expectedRevision, targetSelections)` is an explicit compare-and-swap replacement operation. The caller must provide the complete target version selections and parameter configuration. The migration only succeeds if the stored revision still matches.

There is no automatic "latest" upgrade, implicit semantic-version compatibility, parameter conversion, or silent replacement. A future model migration must be designed and invoked explicitly by the host, with domain-specific conversion logic and tests.

Schema versions other than the currently supported version are rejected. No schema migration is inferred or performed automatically.

## Runtime integration boundary

The persistence service exposes restored selections. The host can provide them to `createPhysicalEventModelProvider(registry, selectionsForScope)`, which adapts them to the thermal runtime's `eventModelForScope`.

This stage does not automatically wire the application lifecycle or planet-selection UI. That integration remains a separate stage; until then, callers must explicitly open, validate, and use the persisted configuration before starting event-enabled thermal ticks.

## Validation and limitations

The service validates configuration identity and exact compatibility with installed model registrations. It does not validate scientific correctness of physical coefficients or prove that a resolver implementation is behaviorally equivalent to an earlier build. Model authors remain responsible for deterministic behavior, source provenance, calibration and model-specific tests.

Only Global and Regional scopes are supported. There is no Local scope.
