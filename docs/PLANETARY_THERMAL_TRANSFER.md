# Planetary Thermal Transfer System

## Scope

This stage defines typed heat-transfer journals, deterministic replay validation, and a separate Global/Regional reconciliation contract. It does not run a heat solver and does not mutate reservoir temperatures.

## Internal heat-transfer model

A `ThermalTransferEvent` records a positive energy amount in joules. The source loses exactly Q and the destination gains exactly Q. Process labels are `conduction`, `surfaceAtmosphereExchange`, `phaseExchange`, and `other`.

These processes cover conduction between solid/surface layers, surface-atmosphere sensible exchange, and sensible-energy exchange between liquid, ice, and solid reservoirs. The process label does not invent conductivity, contact area, transfer coefficients, latent heat, or a time-step solver. Such values belong to a later physical-process model.

## Replay and conservation

A batch is replayed against opening and closing snapshots of the same scope. Event IDs are unique, sequence numbers strictly increase, timestamps remain inside the interval, energy is finite and positive, and endpoints must exist and differ.

A transfer-only interval cannot add/remove reservoirs or change their mass, material heat capacity, or reference temperature. Replay subtracts Q from the source sensible-energy delta and adds Q to the destination. The source's derived absolute temperature must remain above zero kelvin. The closing temperatures must reproduce the replayed per-reservoir energy, and total sensible energy must be conserved within relative tolerance 1e-9 (with a 1 J floor).

The validator is pure. It never applies events or mutates temperatures. The helper that derives temperature from sensible energy is also pure.

## Global / Regional boundary

Cross-scale reconciliation is deliberately not an ordinary internal transfer batch. A Global snapshot may be an aggregate that already includes the Regional domain. Counting both as independent stocks would double-count energy.

Boundary records therefore carry a stable `boundaryId`, a region ID, and explicit accounting semantics:

- `aggregationContribution`: metadata that a Regional contribution is represented in the Global aggregate. It is directed Regional → Global and is not an additional physical energy transfer.
- `independentResidualExchange`: reserved for a genuinely independent residual stock across a declared boundary, with distinct scoped reservoir identities. It must not be used to duplicate an aggregate and its constituent region.

Boundary reconciliation requires paired Global and Regional snapshots at the same accounting instant. Time evolution is performed by separate per-scope transfer batches. This stage validates the boundary references and semantics; it does not silently mutate either scope.

## Phase-change limitation

Sensible-energy exchange is not latent heat. Freezing, melting, evaporation, and condensation require a separate latent-energy store/ledger and mass-transfer coupling. `phaseExchange` is only a process classification for sensible energy between already-defined reservoirs; it does not claim to account for latent heat.

## Deferred

No conductivity/flux law, heat diffusion integration, radiative transfer solver, atmospheric circulation, latent-energy ledger, or automatic temperature update is introduced here. Those require explicit material/geometry/time-step inputs and their own validation.
