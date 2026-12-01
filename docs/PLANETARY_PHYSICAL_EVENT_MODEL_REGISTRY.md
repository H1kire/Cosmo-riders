# Planetary Physical Event Model Registry

## Purpose

The registry is the explicit boundary between deterministic event scheduling and domain-specific physical event behavior. It records which versioned models are available for a planet, validates their parameter contracts, and resolves only models explicitly selected for the requested simulation scope.

The registry does not invent event frequencies, heat-transfer coefficients, reservoir IDs, energy magnitudes, or scientific assumptions.

## Model descriptor

Each registration contains:

- `modelId`: stable model family identifier;
- `version`: strict `MAJOR.MINOR.PATCH` version;
- `supportedScopes`: one or both of `global` and `regional`;
- `parameters`: typed parameter definitions;
- `events`: deterministic event stream definitions, including cadence, importance, supported scopes and parameter dependencies;
- `parameterValues`: explicit values validated against the descriptor;
- `resolveEffects`: pure deterministic mapping from a scheduled event and validated parameters to thermal transfer proposals.

Parameter types are `number`, `decimalString`, `boolean`, `string`, and `enum`. Numeric parameters require an explicit unit and may declare finite minimum/maximum bounds. Enum values must be explicitly enumerated. Decimal strings use integer decimal notation so large exact values are not coerced through JavaScript floating-point numbers.

## Registration and selection

`PlanetaryPhysicalEventModelRegistry` is constructed with a planet seed and bounded scheduler/execution budgets.

- `register()` validates the planet seed, budgets, model identity/version, scope declarations, parameter definitions and values, event cadence and parameter references.
- Duplicate `modelId@version` registrations are rejected.
- `resolveForScope(scope, selections)` requires explicit model ID and exact version selections.
- No "latest version" lookup, implicit fallback, or parameter migration occurs.
- Selection scope must exactly match the scheduler job scope, including the Regional ID.
- Event definitions are filtered to those supported by the requested Global/Regional scope.
- Duplicate event stream IDs across selected models are rejected before a scheduler model is returned.
- Combined definitions must fit the configured maximum-definition budget.

`createPhysicalEventModelProvider()` adapts explicit per-job selections into the existing runtime `eventModelForScope` callback. The resulting model can therefore enter the established Scheduler → Event Execution → Rust/WASM Worker → Validation → Transactional Persistence pipeline.

## Determinism and safety

The registry does not execute effects during registration. It passes validated immutable parameter values to the registered pure resolver when the runtime handles an event. Resolver outputs are still checked by the existing Thermal Event Execution layer for supported process, distinct reservoir endpoints, finite positive energy and transfer budgets.

The registry's checks establish contract validity, not scientific validity. Parameter provenance, calibration, dimensional analysis of model equations, and domain-specific physical validation remain responsibilities of each concrete model implementation.

Only Global and Regional scopes exist. There is no Local model tier. Background events remain aggregate summaries and are not passed to the significant-event effect resolver.

## Current status and limitations

This stage provides the registry, contracts, runtime adapter and tests. It does not yet register production models for storms, volcanism, phase transitions, or other phenomena. Those must be added individually with defensible source data and calibrated parameters.

The registry snapshots and freezes validated descriptors, parameter values and execution budgets at registration time, preventing callers from mutating active configuration afterward. The registry is currently an in-memory component. Durable model selection/version pinning alongside each planet's thermal persistence metadata is a separate integration step; until then, the host must supply the same explicit selections on each activation and must not silently change a model version for an existing simulation.
