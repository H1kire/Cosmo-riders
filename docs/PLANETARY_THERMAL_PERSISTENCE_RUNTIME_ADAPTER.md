# Planetary Thermal Persistence Runtime Adapter

## Purpose

`PlanetaryThermalPersistenceRuntimeAdapter` connects the thermal coordinator/runtime to the durable checkpoint-journal store. The adapter is host-side only; Worker code never receives the store or IndexedDB handle.

## Startup and recovery

For a new body/scope, call `initialize(scope, initialSnapshot)` once. It creates revision `0`, sequence `0`, and the initial checkpoint.

For an existing scope, call `loadRecovered(scope)` before making its snapshot available to the simulation. The adapter:

1. Loads the persisted head, checkpoint and journal.
2. Validates the checkpoint-to-journal chain with `recoverThermalPersistence`.
3. Compares the reconstructed revision and snapshot with the persisted head.
4. Returns the recovered snapshot, revision, last sequence and replay count.

A missing checkpoint, broken journal chain or head mismatch is an error. The adapter never silently repairs or publishes a partial state.

## Runtime CAS

The coordinator passes the exact transfer batch to `compareAndCommit`. The adapter creates a caller-defined unique transaction ID and delegates one atomic store commit containing opening snapshot, candidate snapshot, batch, expected revision and optional AbortSignal.

Before each job, `readRevision` verifies the complete persisted recovery chain and returns a revision only when the recovered snapshot exactly matches the supplied opening snapshot. A stale or corrupt state is not eligible for commit.

The IndexedDB store atomically updates the head, journal and idempotency index. Workers only calculate candidate snapshots; they do not persist them.

## Checkpoints

`createCheckpoint(scope)` first validates the recovered state, then asks the store to checkpoint the exact recovered revision and last journal sequence. The store's compare checks prevent compaction from racing with a newer commit.

## Integration contract

Production construction can use `PlanetaryThermalPersistenceRuntimeAdapter.open(options)`, which opens the real IndexedDB backend and returns the adapter. For tests or alternate hosts, construct the adapter with a `PlanetaryThermalPersistenceStore` directly.
- a `createTransactionId()` function that returns a fresh unique ID per attempted commit;
- optional wall-clock `now()` for checkpoint metadata.

Pass the adapter as `persistence` to `createPlanetaryThermalRuntime`. Close the adapter when the owning application storage lifecycle ends. At application startup, load each required Global/Regional scope through `loadRecovered` and use those recovered snapshots as runtime inputs.

## Scope and limitations

- Exactly Global and Regional scopes; no Local simulation.
- Global and Regional are recovered and committed independently.
- This adapter does not implement app lifecycle wiring or inactive-planet offline catch-up.
- A missing/corrupt persisted state is surfaced as an error; initialization must not overwrite an existing scope.
