# Planetary Simulation — State Consistency & Conservation Contract

Status: first consistency layer implemented; physical mass and energy ledgers are intentionally deferred until their authoritative inputs exist.

## Implemented invariants

- Surface water and surface ice fractions share the same surface-area denominator. When both are present, their sum must not exceed 1 (with a 1e-9 floating-point representation tolerance).
- A normal snapshot transition must keep the same body, schema version and model version.
- Snapshot revision must strictly increase.
- Game simulation time must not move backwards.
- For a region present in both snapshots, its event sequence and update timestamp must not move backwards.
- Regional snapshots may be sparse. A missing region is not implicitly deleted, and a newly appearing region starts its own event cursor.

The transition check is separate from single-snapshot validation because monotonicity can only be established by comparing against a previous authoritative snapshot.

## Deliberately not inferred

The current data contract has no regional area weights, water/ice mass reservoirs, evaporation/precipitation/runoff transfers, heat capacity, stored thermal energy, or explicit energy flux ledger. Therefore this layer does not claim to validate:

- weighted Regional-to-Global averages;
- total planetary water mass conservation;
- water/ice phase-change mass balance;
- surface energy conservation or temperature-energy consistency.

A fraction is not a mass, and a temperature is not an energy quantity. Comparing unweighted regional fractions to a global fraction would also be invalid when regions have different areas or when the regional list is sparse.

## Data required for later physical ledgers

A future version may introduce explicit, unit-defined fields for:
- region surface-area weight or area in square metres;
- liquid-water, ice and atmospheric-water mass reservoirs in kilograms;
- signed transfer terms for precipitation, evaporation, sublimation, runoff and deposition;
- effective heat capacity or thermal mass, stored energy in joules, and named energy fluxes in watts;
- ledger interval and model version.

Those fields must be designed as one coherent versioned contract before conservation equations are enforced. They must not be reconstructed from coverage fractions alone.

## Rust API

- `validate_snapshot(...)` checks one snapshot.
- `validate_snapshot_transition(previous, current)` checks monotonic progression between snapshots.

Both APIs are pure and return structured validation issues. Neither repairs state or performs persistence.
