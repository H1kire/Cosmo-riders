# Planetary Thermal Worker Execution

## Scope

The bounded Worker executes prepared thermal transfer batches using the Rust computational core compiled to WebAssembly. It does not derive climate forcing, create exchange proposals, persist snapshots, or reconcile Global and Regional boundary accounting.

## Protocol and execution

Each request carries a task ID, explicit Global or Regional scope, authoritative snapshot revision, scheduled interval and integration budget, opening reservoir snapshot, and transfer batch.

The Worker validates task metadata, scope, interval, and safe-integer budget values. It initializes the existing generated wasm-bindgen package and calls `apply_thermal_transfer_batch_json`. Rust deserializes the canonical contracts, enforces the event/reservoir budget, clones the opening snapshot, replays the entire batch, and returns a new snapshot only when every event succeeds.

The batch uses decimal strings for 64-bit game timestamps and event sequences on the JSON boundary. The Rust serde contract preserves these strings without JavaScript precision loss.

## Atomicity and invariants

The Rust implementation rejects invalid intervals, opening-time mismatch, duplicate reservoir/event IDs, non-increasing sequences, out-of-range timestamps, invalid energy, missing/equal endpoints, source overdraw, numeric overflow, and exceeded budgets. The source loses exactly the energy the destination gains. No partially modified snapshot is returned.

The Rust implementation is authoritative for runtime batch execution. The TypeScript `applyThermalTransferBatch` contract remains available for deterministic contract-level tests and reference behavior, but the production Worker no longer invokes it.

## Bounded execution and stale-result protection

`ThermalWorkerPool` caps concurrency at two Workers and bounds pending tasks. Requests and responses carry scope and revision; the pool rejects stale or mismatched results. The coordinator must still validate the candidate and perform an atomic compare-and-swap against the authoritative revision before persistence.

## Boundaries

Only same-scope Global or Regional thermal transfers are accepted. Global/Regional boundary reconciliation remains a separate accounting operation. Workers do not persist state, and no Local simulation tier is introduced.
