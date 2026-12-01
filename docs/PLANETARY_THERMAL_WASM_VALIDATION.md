# Rust/WASM Thermal Validation and Execution Bridge

## Exports

The Rust core exposes:
- `validate_thermal_reservoir_snapshot_json`: validates one serialized Global or Regional thermal reservoir snapshot.
- `apply_thermal_transfer_batch_json`: atomically applies one same-scope transfer batch with explicit event and reservoir budgets.

Both use the existing camelCase JSON contracts. 64-bit game timestamps and event sequence values are represented as decimal strings at the JSON boundary.

## TypeScript integration

`src/wasm/planetary/thermal-validation.ts` initializes the generated wasm-bindgen package and exposes the coordinator-compatible candidate validation adapter.

The planetary simulation Worker initializes the same generated package and calls the Rust batch execution export. TypeScript handles scheduling, Worker orchestration, protocol checks, and persistence adapters; Rust owns the thermal transfer replay and reservoir temperature calculation.

## Boundaries

These exports validate and execute thermal reservoir transfer batches. They do not yet validate the complete planetary climate snapshot, perform Global/Regional boundary reconciliation, derive thermal forcing, or persist state. Those remain separate stages.

Generated `src/wasm/pkg` files are produced by the existing WASM build workflow and are not committed as source.
