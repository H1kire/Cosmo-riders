# Planetary Thermal Simulation Integration

## Scope

This stage connects pure thermal exchange proposals to the existing thermal event journal and reservoir snapshots. It applies only transfers inside one unchanged Global or Regional scope. It does not reconcile Global aggregates with Regional subsets; those remain explicit boundary accounting operations.

## Flow

1. Calculate a `ThermalExchangeProposal` using the conductive, surface-atmosphere, or phase sensible exchange model.
2. Convert the proposal into a `ThermalTransferEvent` with a caller-owned stable event ID, increasing sequence, and game timestamp.
3. Collect events into a `ThermalTransferBatch` whose interval matches the opening snapshot time.
4. Apply the complete batch to a cloned snapshot.
5. Validate the resulting closing snapshot with `validate_thermal_transfer_batch` before committing it to persistent state.

## Atomic application

`apply_thermal_transfer_batch` is pure with respect to its input: it clones the reservoir array, replays events in order, and returns a new snapshot only if every event succeeds. No partially updated snapshot escapes on failure. For each event, the source sensible-energy change decreases by Q and the destination increases by Q; temperatures are derived from each reservoir's own mass, specific heat capacity, and reference temperature.

The application rejects invalid intervals, mismatched opening time, duplicate reservoir/event IDs, non-increasing sequence, out-of-range timestamps, invalid energy, missing/equal endpoints, and source overdraw below absolute zero. It preserves the snapshot scope and updates its accounting time to the batch end.

## Global and Regional rules

Internal batches must remain within one scope. A Global snapshot cannot be directly mixed with a Regional snapshot. Existing `ThermalBoundaryTransferBatch` remains a separate accounting/reconciliation contract; this integration function does not apply aggregation contributions as physical heat transfers. This prevents counting the same physical energy once in a regional state and again in its global aggregate.

## Compute budget and time stepping

This stage is deliberately event-batch based: it performs O(R + E) work for R reservoirs and E events, with no hidden per-frame loop. The caller controls the maximum number of events and the simulation interval. The exchange proposal uses an exact two-reservoir constant-conductance solution, so explicit Euler substeps are not required for this pairwise transfer. A later scheduler can cap events per planetary tick and split intervals when conductance or reservoir properties vary materially.

## Validation and persistence

The generated closing snapshot must be passed to the existing thermal transfer replay validator before persistence. Only after validation should the caller advance the authoritative snapshot/revision. This keeps proposal, application, validation, and persistence as separate operations.
