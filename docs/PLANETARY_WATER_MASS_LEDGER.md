# Planetary Water Mass Ledger Contract

## Purpose

This contract introduces an authoritative inventory of planetary water by physical reservoir. It is a data contract only: it does not simulate evaporation, condensation, precipitation, freezing, melting, runoff, or any other transfer.

## Authority and units

- Every reservoir field is an absolute mass in kilograms (kg).
- Mass is authoritative for conservation accounting.
- Existing `surfaceWaterFraction` and `surfaceIceFraction` remain dimensionless coverage/presentation summaries. They are not mass, cannot be summed into a water inventory, and cannot be converted to mass without additional area and physical-density/depth assumptions.
- The inventory is a stock at one simulation-clock instant, not a rate or a transfer.

## Reservoir compartments

| Field | Meaning |
|---|---|
| `surfaceLiquidKg` | Liquid water stored at the solid surface |
| `surfaceIceKg` | Water ice stored at the solid surface |
| `subsurfaceLiquidKg` | Liquid water in modeled subsurface reservoirs |
| `subsurfaceIceKg` | Water ice in modeled subsurface reservoirs |
| `atmosphericVaporKg` | Atmospheric water vapor |
| `atmosphericCondensateKg` | Suspended atmospheric liquid and ice condensate, combined |

A compartment that does not exist for a body's environment is represented by zero, not by an invented estimate. Gas/ice giants therefore do not receive solid-surface water merely because the generic structure contains those fields. Their atmospheric reservoirs can be populated by a future specialized model.

## Time and scope

- `accountedAtGameMicros` is signed integer game-time microseconds, serialized as a decimal string for JavaScript exactness.
- Negative simulation time is invalid.
- This first contract is body-wide only.
- Future regional inventories may reuse `WaterReservoirMasses`, but regional records must have explicit region identity and must not be summed into the body-wide ledger unless the regions are proven to be a complete, non-overlapping partition.
- Sparse regional snapshots remain legal; absence of a region is not evidence that its water mass is zero.

## Invariants

1. Every reservoir mass must be finite and greater than or equal to zero.
2. The sum of all reservoir masses must remain finite (no floating-point overflow).
3. The total inventory is the sum of the six absolute reservoir stocks.
4. No conservation claim is made by this contract alone. Conservation across time requires a later transfer ledger with explicit source, destination, interval, and external-boundary accounting.
5. No mass is inferred from surface coverage fractions, temperature, precipitation rates, or visual texture data.

## Deliberately out of scope

- Water transfer events and rates.
- Energy/heat accounting.
- Regional area weights and global aggregation.
- Dynamic water-cycle simulation.
- Interior geology or detailed deep-reservoir physics.

## Compatibility

This is introduced as a standalone contract and is not inserted into `PlanetarySnapshot` yet. That avoids silently changing the existing snapshot schema version. Snapshot integration requires an explicit schema migration in a later step.
