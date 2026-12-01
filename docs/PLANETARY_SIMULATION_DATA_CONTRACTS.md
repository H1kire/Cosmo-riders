# Planetary Simulation — Data Contracts

Status: contract baseline, schema version 1. This defines data shapes only; numerical evolution and runtime validation are separate steps.

## 1. Contract principles

- Rust owns authoritative numerical planetary state.
- TypeScript mirrors the serialized contract and coordinates its transport; it must not independently calculate authoritative values.
- Serialized object fields use camelCase. Enum values use kebab-case.
- Physical quantities use SI units unless the field name explicitly states otherwise.
- Missing/not-applicable physical quantities are represented as `null`, not fabricated zeroes.
- Simulation time is integer game-time microseconds, never wall-clock time.
- Snapshot and model versions are explicit.
- Region IDs identify simulation domains and are independent of geodesic render tiles, Quadtree nodes and LOD.
- There are exactly two environmental scales: Global and Regional. No Local state exists in these contracts.

## 2. Planet definition

`PlanetDefinition` contains stable inputs for initialization: body identity, deterministic seed, mass, mean radius, surface gravity, signed rotation period, axial tilt, mean stellar irradiance, geothermal heat flux and an environment profile.

A negative rotation period represents retrograde rotation. Zero is invalid. `PlanetClass` currently distinguishes rocky, gas giant, ice giant and dwarf planet. The profile records whether the body has an atmosphere and whether solid-surface liquid or ice reservoirs apply. Region partitioning is versioned independently of render geometry.

## 3. Global state

`GlobalState` is one compact whole-body summary. It contains representative environmental temperature, optional atmospheric pressure, cloud-cover fraction, optional solid-surface water and ice fractions, and a geological activity index.

The optional surface reservoirs are null for bodies where they are not meaningful, such as gas giants. The global state is intentionally not a high-resolution texture or climate grid.

## 4. Regional state

`RegionalState` contains one stable region ID, the last game-time instant at which it was updated, representative environmental temperature, cloud cover, optional precipitation, optional surface water/ice fractions, optional erosion rate and a deterministic event sequence cursor.

Gas/ice giant region models may interpret their regional summaries as atmospheric bands and storm domains. Solid-body regions may use precipitation, hydrology, cryosphere and erosion fields. The contract is shared; applicability is profile-dependent.

## 5. Planetary snapshot

`PlanetarySnapshot` is the authoritative serializable state for one body. It contains schema version, model version, body ID, monotonically increasing revision, simulation game time, one Global state and zero or more Regional states.

A snapshot is a consistent publication unit. Consumers must not combine a Global state from one revision with Regional states from another revision unless a later contract explicitly introduces partial-snapshot semantics.

## 6. Validation rules to implement in the validation stage

- `bodyId` is non-empty and stable.
- Mass, radius and surface gravity are finite and strictly positive.
- Rotation period is finite and non-zero; its sign encodes rotation direction.
- Axial tilt is finite and within the supported angular convention [0, pi].
- Irradiance and geothermal heat flux are finite and non-negative.
- Temperatures are finite and greater than zero kelvin.
- Fractions and activity indices are finite and within [0, 1].
- Optional pressure, precipitation and erosion values are finite and non-negative when present.
- Region IDs are unique within a snapshot.
- Regional update time does not exceed the snapshot simulation time.
- Snapshot revision and event sequence never move backwards.
- Snapshot schema/model versions must be supported before deserialization is accepted as authoritative.

These rules are a specification at this stage; executable validators are not included yet.

## 7. Numeric transport note

JavaScript numbers exactly represent integers only up to 2^53 - 1. The current game-time microsecond field is therefore transported as a number only while it remains within that safe-integer range. Before the simulation can exceed that horizon, the transport contract must migrate this field to a decimal string or a split integer representation, with an explicit schema-version change. Rust remains the authoritative integer owner.

## 8. Deliberately excluded data

No Local player bubble, terrain-contact state, per-frame weather state, GPU texture handle, render mesh, Quadtree node, tile residency flag or interior-layer simulation state belongs in these contracts.
