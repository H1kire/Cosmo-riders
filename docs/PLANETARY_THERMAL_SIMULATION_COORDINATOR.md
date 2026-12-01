# Planetary Thermal Simulation Coordinator

## Responsibility

`PlanetaryThermalCoordinator` orchestrates one bounded scheduler tick. It joins the existing deterministic scheduler, batch preparation, Worker executor, candidate validation, and transactional commit boundary.

The coordinator does not own planetary state, create an unbounded loop, or perform physics itself.

## Tick pipeline

1. Build the Global + active Regional schedule using the existing scheduler policy and cursor.
2. Resolve the immutable opening snapshot for each scheduled scope.
3. Resolve the authoritative revision for that exact opening snapshot. The adapter returns null if the supplied snapshot is no longer current.
4. Ask the host adapter to prepare a transfer batch for the exact scheduled interval.
5. Execute the batch through the bounded Worker executor.
6. Verify the candidate reached the scheduled end time.
7. Invoke the host validation adapter. This is the integration point for Rust/WASM validation.
8. Invoke `compareAndCommit`, which MUST atomically compare the current persisted revision with `expectedRevision` and commit only if they still match.

A failed job produces a rejected per-scope result. Other independent scopes may still complete. An AbortSignal aborts the tick and propagates cancellation to active preparation and Worker tasks.

## Consistency guarantees

- No candidate is persisted by a Worker.
- The coordinator never mutates opening snapshots.
- Scope, interval and expected revision travel through the pipeline.
- The revision adapter must bind the revision to the exact opening snapshot; it returns null if that snapshot is stale. The persistence adapter is additionally responsible for atomic compare-and-swap; a pre-commit read alone is not sufficient because it has a race window.
- Results are returned in deterministic scheduler order, regardless of Worker completion order.
- Global and Regional jobs remain separate. There is no Local tier or implicit cross-scope energy transfer.

## Current integration boundary

This repository does not yet expose a planetary thermal validation function through its WASM package. Therefore `validateCandidate` is an explicit required adapter, not a fake TypeScript substitute for Rust validation. The same applies to persistence: the coordinator requires a host-provided transactional CAS adapter and does not invent a storage backend.

The batch preparation adapter is also caller-supplied. This stage orchestrates supplied thermal events; it does not yet derive physical forcing or exchange proposals from global/regional environmental state.
