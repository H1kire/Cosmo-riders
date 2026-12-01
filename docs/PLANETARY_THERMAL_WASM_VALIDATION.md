# Rust/WASM Thermal Validation Bridge

## Export

The Rust core exports `validate_thermal_reservoir_snapshot_json`. It accepts the existing camelCase JSON contract for `ThermalReservoirSnapshot`, deserializes it into the canonical Rust model, and calls `validate_thermal_reservoir_snapshot`.

The result is a JSON array of structured issues: `path`, stable lower-camel-case `code`, and `message`. Invalid JSON or an incompatible contract is returned as a WASM error rather than an empty issue list.

## TypeScript bridge

`src/wasm/planetary/thermal-validation.ts` initializes the existing generated wasm-bindgen package once and exposes:
- `validateThermalReservoirSnapshot`;
- `validateThermalCandidateWithRust`, an adapter for `PlanetaryThermalCoordinator.validateCandidate`;
- `ThermalSnapshotValidationError`, retaining structured Rust diagnostics.

The adapter checks scope and scheduled end time, then validates both opening and candidate snapshots with Rust.

## Boundaries

This bridge validates reservoir snapshot structure and numeric invariants. It does not validate the complete planetary climate snapshot, transfer journal replay, boundary reconciliation, or persistence. Those remain separate validation and integration stages.

The generated `src/wasm/pkg` files are build artifacts managed by the repository's existing WASM build workflow; source changes belong in `crates/cosmo-core/src/wasm.rs`.
