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


## Bounded offline catch-up

Pass `currentGameMicros` to `activate()` to reconcile the planet's persisted simulation time before activation completes. The default catch-up budget is at most 8 scheduler steps and 12 ms of wall-clock time; callers may provide a stricter or larger explicit `catchUpBudget`.

The session exposes `catchUp({ targetGameMicros, activeRegionIds, budget, signal? })` and `catchUpResult`. Results are:
- `complete`: Global and the supplied active Regional scopes reached the target time;
- `budget-exhausted`: the bounded budget ended while some scopes remain behind;
- `blocked`: a scheduler, validation, or persistence failure prevented further progress.

Each scheduler step uses the existing max-step, event and reservoir budgets. Every successful step is independently validated and transactionally committed before the next step. Therefore a budget stop, tab close, or later activation resumes from the last committed checkpoint/journal head; no partial in-memory catch-up is treated as durable.

Global is always considered. Only Regional IDs supplied as active are caught up; inactive regions remain dormant and are reconciled when they next become active. If a tick commits some scopes but another scope is rejected, committed scopes keep their progress and catch-up stops with the rejected scope reported.

The host's `prepareBatch` implementation remains responsible for deterministic forcing and event generation. Events that affect visible outcomes must be derived from stable planet/region seeds and simulation-time intervals, not wall-clock randomness. The catch-up wall-clock budget controls only when work pauses; it must not influence generated physical results.

The wall-clock limit is checked between scheduler steps, so one already-running bounded step may finish after the nominal limit. Catch-up does not reconstruct every unobserved physical event: it advances the configured approximate thermal model in bounded deterministic intervals.
