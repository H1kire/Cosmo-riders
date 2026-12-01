# Planetary Thermal Persistence & Recovery Contracts

## Strategy

Use a hybrid persistence layout:
- **Checkpoint:** compact authoritative recovery anchor for one Global or Regional scope.
- **Journal:** ordered committed transactions after that checkpoint.
- **Head:** current snapshot and revision used by runtime compare-and-swap.

A journal record stores the transfer batch and its committed candidate snapshot. Recovery validates the revision and sequence chain and can restore the last committed candidate without rerunning physical calculations.

## Transaction boundary

A backend implementation of `PlanetaryThermalPersistenceStore.commit()` must atomically:
1. verify the current head revision equals `expectedRevision`;
2. verify the opening snapshot is still authoritative;
3. append exactly one journal entry with a unique transaction ID and next sequence;
4. advance the head to the candidate snapshot and next revision.

If any operation fails, none of these changes may become visible.

Checkpoint creation must atomically publish a checkpoint for the exact current revision/sequence and prune only journal records covered by that checkpoint. A checkpoint must never move backwards.

## Recovery

`recoverThermalPersistence()` is a pure, non-mutating recovery validator. It:
- requires a valid checkpoint;
- ignores journal records already covered by the checkpoint;
- rejects duplicate transaction IDs or sequence numbers;
- requires contiguous sequence numbers;
- verifies previous/next revision continuity;
- verifies scope consistency and batch/snapshot time continuity;
- returns a recovered head only if the entire supplied suffix is valid.

No partial recovery result is returned on corruption.

## Scope and execution rules

- Exactly Global and Regional scopes are supported; there is no Local tier.
- Inactive regions are not simulated merely because their data is loaded.
- Workers do not write persistence.
- Persistence commits happen only after Rust/WASM execution and validation.
- Rendering caches and GPU resources are not persisted as authoritative simulation state.

## Deliberate limitation of this stage

This change defines the durable storage contract and deterministic recovery validation, not a concrete IndexedDB or filesystem backend. The host must provide an implementation with real atomic transactions. A later stage will implement and test the selected browser storage backend rather than pretending an in-memory adapter is durable.
