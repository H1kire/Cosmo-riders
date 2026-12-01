# Planetary Water Transfer System Contract

## Scope

This is an event/data contract and deterministic accounting validator. It does not calculate evaporation rates, weather, hydrology, phase-change kinetics, or regional fluid movement.

## Event model

Each event moves one strictly positive absolute mass (kg) from exactly one source reservoir to exactly one destination reservoir. Internal transfers conserve body-wide water by construction. The only external exchange path is the explicit `externalBoundary` reservoir:

- External input: `externalBoundary -> modeled reservoir`.
- External output: `modeled reservoir -> externalBoundary`.

The boundary has no stored inventory and cannot be both source and destination. Internal events cannot use it.

## Reservoirs

The six modeled reservoirs are those defined by the Water Mass Ledger: surface liquid, surface ice, subsurface liquid, subsurface ice, atmospheric vapor, and atmospheric condensate. `externalBoundary` is a bookkeeping endpoint, not a seventh physical stock.

## Event metadata

- `eventId` is non-empty and unique within the batch.
- `sequence` is an unsigned 64-bit integer encoded as a decimal string and strictly increases in journal order.
- `occurredAtGameMicros` is signed integer game-time microseconds encoded as a decimal string and must lie within the batch interval.
- `massKg` is finite and strictly greater than zero.
- `kind` classifies the process; it does not itself perform or imply a transfer.

## Process labels

Supported labels: evaporation, condensation, precipitation, freezing, melting, infiltration, runoff, external input, external output, and other.

The first contract version intentionally does not enforce a rigid source/destination mapping for each process label. This avoids encoding premature physical assumptions (for example, precipitation phase depends on the receiving reservoir). ExternalInput and ExternalOutput must, however, match the boundary direction exactly.

Runoff between regions cannot be faithfully represented by this body-wide six-reservoir ledger when it leaves and enters the same reservoir class. That requires the later Regional transfer contract; it must not be represented as a fake body-wide loss.

## Batch accounting

A batch binds an opening inventory and closing inventory to one interval:

1. Opening and closing ledger timestamps must equal the batch start and end.
2. Start time must be non-negative and end time must not precede start.
3. Events are replayed in sequence order against a copy of the opening inventory.
4. A transfer may not withdraw more mass than its source currently contains.
5. External input increases the destination stock; external output decreases the source stock.
6. The replayed six reservoir stocks must match the supplied closing inventory within a documented floating-point comparison tolerance (relative scale 1e-9, with a 1 kg floor).
7. Internal transfers leave total body water unchanged. Only explicit boundary events can change the body-wide total.

Validation is non-mutating: it reports issues and never repairs either inventory or journal. Event replay helpers operate on a caller-owned mutable copy and must only be used after validation.

## Determinism and persistence

The journal order is authoritative; timestamps may tie, but sequence numbers may not. Stable event IDs allow persistence/recovery layers to detect duplicate events. The journal is suitable for later checkpoint-journal persistence, but this contract does not implement storage, transactions, retries, or crash recovery.

## Out of scope

- Transfer rates and physical process solvers.
- Weather and climate simulation.
- Regional runoff routing and area-weighted aggregation.
- Energy/latent-heat accounting.
- Automatic correction of mass imbalance.
