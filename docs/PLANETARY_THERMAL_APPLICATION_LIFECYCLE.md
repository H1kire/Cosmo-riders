# Planetary Thermal Application Lifecycle

## Ownership

Create one `PlanetaryThermalApplicationLifecycle` for the application runtime. It prevents duplicate activation of the same `bodyId` within that lifecycle instance and owns the active planet sessions.

The helper `openPlanetaryThermalPersistenceForBody(bodyId, options)` creates a body-specific IndexedDB database name:

`cosmo-riders-planetary-thermal:<encoded-body-id>`

This is required because persistence scope keys (`global`, `regional:<id>`) are intentionally local to a planet database. Never share one un-namespaced database between different planets.

## Construction

Provide three host dependencies:

- `openPersistence(bodyId)`: normally delegates to `openPlanetaryThermalPersistenceForBody`.
- `createRuntime(persistence)`: creates `createPlanetaryThermalRuntime({ policy, persistence, prepareBatch })`. Production defaults use the bounded Rust/WASM Worker pool and Rust validator.
- `createInitialSnapshot(scope)`: supplies a valid initial Global or Regional reservoir snapshot only when that scope has never been persisted.

Example wiring:

```ts
const lifecycle = new PlanetaryThermalApplicationLifecycle({
  openPersistence: bodyId => openPlanetaryThermalPersistenceForBody(bodyId, {
    createTransactionId: () => crypto.randomUUID(),
  }),
  createRuntime: persistence => createPlanetaryThermalRuntime({
    policy: thermalPolicy,
    persistence,
    prepareBatch: prepareThermalBatch,
  }),
  createInitialSnapshot: createInitialThermalSnapshot,
});
```

## Activation and planet switching

Call `activate({ bodyId, activeRegionIds })` when entering a planet's simulation. Activation:

1. Reserves the body ID immediately, so concurrent activation cannot create a second runtime.
2. Opens the body's isolated IndexedDB database.
3. Recovers and verifies the Global checkpoint+journal chain.
4. Loads only the explicitly active Regional scopes.
5. Initializes a scope only when it is genuinely absent; corruption is never overwritten.
6. Creates the runtime after successful recovery.

To switch planets, await `deactivate(previousBodyId)`, then activate the next body. Different planets use separate databases and independent snapshots.

## Ticks and lazy Regional loading

Call `session.tick({ activeRegionIds, targetGameMicros, signal? })` for each bounded simulation tick.

A Regional snapshot is loaded (or initialized) the first time its ID becomes active. Already loaded inactive regions may remain cached in memory, but the scheduler receives only the active IDs and does not continuously simulate inactive regions.

After a successful coordinator result, only committed snapshots replace the session's in-memory Global/Regional snapshots. Rejected scopes retain their previous snapshot. The round-robin Regional cursor is retained between ticks.

## Shutdown

`session.close()`:
- aborts an in-flight tick;
- waits for that tick to settle;
- disposes the runtime and its owned Worker pool;
- closes the IndexedDB connection;
- releases the body's active-session reservation.

Use `lifecycle.dispose()` when the owning application runtime shuts down. Use `deactivate(bodyId)` for a planet switch.

## Scope and limitations

- Exactly Global and Regional simulation scopes; no Local scale.
- A lifecycle instance prevents duplicate runtime activation for the same body ID. Cross-tab ownership/lease coordination is a separate future concern.
- IndexedDB commits are durable per scope; closing a session does not need a special final write because every accepted tick is already committed atomically.
- This layer does not yet implement inactive-planet offline catch-up. Inactive planets remain dormant until activated.
- Rendering resources and texture caches remain outside this simulation lifecycle.
