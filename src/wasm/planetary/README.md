# Planetary Simulation WASM Bridge

The planetary domain remains separate from the orbital PhysicsWorld Worker and geodesic surface-generation Worker.

Current exports:
- `validate_thermal_reservoir_snapshot_json`: validates one serialized Global or Regional thermal reservoir snapshot using the canonical Rust validator.

TypeScript integration:
- `thermal-validation.ts` initializes the generated wasm-bindgen package and exposes the coordinator-compatible `validateThermalCandidateWithRust` adapter.
- `thermal-validation-types.ts` contains transport-independent structured diagnostics.

The generated `src/wasm/pkg` package is produced by the repository's existing WASM build workflow; generated output is not committed as source. No SharedArrayBuffer or WASM threads are required.
