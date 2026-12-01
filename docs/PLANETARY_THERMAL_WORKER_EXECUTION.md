# Planetary Thermal Worker Execution

## Scope

This stage executes already-prepared thermal transfer batches in dedicated Web Workers. It connects the scheduler's bounded jobs to the atomic thermal integration contract. It does not invent climate forcing, derive heat-transfer proposals, persist snapshots, or perform Global/Regional boundary reconciliation.

## Protocol

Each request carries:
- unique task ID;
- explicit Global or Regional scope key;
- caller-owned snapshot revision;
- scheduled time interval and integration budget;
- opening thermal reservoir snapshot;
- transfer batch for exactly that interval.

The Worker checks task metadata, scope and interval consistency, then calls the existing atomic `applyThermalTransferBatch`. A successful response echoes the scope key and input snapshot revision with the new snapshot. Errors are returned as typed protocol messages; partial state is never returned.

## Bounded execution

`ThermalWorkerPool` defaults to at most two Workers, caps concurrency at two, and bounds queued plus active tasks. Each Worker handles one task at a time. The pool supports AbortSignal cancellation, disposal, and supersession when a newer revision is submitted for the same scope.

Superseding a running task rejects its caller immediately; the underlying Worker may finish its computation, but its response is ignored because the slot no longer owns that task. This is logical cancellation, not preemptive interruption.

## Stale-result protection

The Worker echoes `scopeKey` and `snapshotRevision`; the pool verifies both against the submitted task. The authoritative state owner must additionally compare the returned revision against its current persisted revision immediately before commit. Worker completion alone never authorizes persistence.

## Threading and numerical authority

Rust remains the authoritative numerical model and future Worker jobs may call a Rust/WASM implementation. This first executor reuses the existing TypeScript integration contract because the thermal integration WASM entry point is not yet present. No duplicate planetary physics is introduced: the Worker only replays supplied transfer events using the already-defined contract.

## Next integration boundary

A later coordinator will combine scheduler plans, proposal generation, Worker execution, Rust validation, and transactional persistence. This pool is deliberately not connected to a permanent simulation loop yet.
