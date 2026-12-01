# Planetary Simulation — Validation Contract

Status: validation rules and Rust implementation baseline, schema version 1.

## Validation behavior

Validation is pure and non-mutating. It accumulates all detected issues and returns a list containing a field path, stable error code and concise explanation. It never silently repairs data and never changes authoritative state.

## Definition checks

- Body ID must be non-empty.
- Mass, mean radius and surface gravity must be finite and greater than zero.
- Rotation period must be finite and non-zero; negative values remain valid for retrograde rotation.
- Axial tilt must be finite and in [0, pi] radians.
- Stellar irradiance and geothermal heat flux must be finite and non-negative.
- Region scheme version must be greater than zero.
- Gas and ice giants must declare an atmosphere and cannot declare solid-surface liquid or ice reservoirs.

## Global and Regional checks

- Temperatures must be finite and greater than zero kelvin.
- Fractions and activity indices must be finite and in [0, 1].
- Optional pressure, precipitation and erosion rates must be finite and non-negative when present.
- Fields unsupported by the immutable environment profile must be absent (null in the transport contract).
- A body without an atmosphere must not report atmospheric pressure, cloud cover or precipitation.
- Gas/ice giant regional domains cannot report solid-surface erosion.

## Snapshot consistency

- Snapshot schema version must match the supported schema.
- Snapshot model version must match the exact active model version; otherwise migration or recomputation is required.
- Snapshot body ID must match its immutable definition.
- Simulation and regional timestamps must be non-negative.
- A regional timestamp cannot exceed the enclosing snapshot timestamp.
- Region IDs must be unique within a snapshot.

## Rust API

- validate_definition(&PlanetDefinition) -> Vec<ValidationIssue>
- validate_snapshot(&PlanetarySnapshot, &PlanetDefinition, expected_model_version) -> Vec<ValidationIssue>

Each issue contains path, code and message. Validation does not publish, mutate, repair or persist state. Callers decide whether an invalid snapshot is rejected, recovered or quarantined.

## Tests

Unit tests cover valid snapshots, NaN/zero/out-of-range physical values, duplicate region IDs, future timestamps, profile-incompatible fields, and body/model version mismatches.
