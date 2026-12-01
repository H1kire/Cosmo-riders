# Planetary Surface Energy Budget Contract

## Scope

This stage adds a body-wide, interval-integrated energy accounting contract and a pure validator. It does not implement a climate solver, radiative-transfer model, heat-capacity model, or energy-flux simulation.

## Units and time

- Every energy amount is measured in joules (J).
- The interval uses signed game-time microseconds encoded as decimal strings at the TypeScript/JSON boundary.
- The interval must have a strictly positive duration.
- Mean power in watts (W) is derived by dividing an integrated energy amount by interval duration in seconds. Power is not stored as though it were energy.

## Accounted terms

- Stellar incident energy: incoming stellar radiation before reflection.
- Stellar reflected energy: the reflected portion of incident stellar energy; an outgoing boundary term that cannot exceed incident energy.
- Thermal radiated energy: outgoing thermal radiation to space, distinct from reflected stellar radiation.
- Geothermal input: energy entering the modeled body from internal geothermal sources.
- Other external input/output: explicit boundary exchanges not represented by the named categories.
- Latent heat exchange: signed diagnostic for internal transfer between phase-change and thermal channels. It is excluded from whole-body conservation because it is an internal redistribution.
- Stored energy change: signed change in the combined energy stock represented by this contract.

The whole-body balance is:

storedEnergyChangeJ = stellarIncidentJ - stellarReflectedJ - thermalRadiatedJ + geothermalInputJ + otherExternalInputJ - otherExternalOutputJ

## Validation

The pure validator checks:
- non-negative interval start and strictly positive duration;
- finite values for all terms;
- non-negative external energy magnitudes;
- reflected stellar energy does not exceed incident stellar energy;
- finite arithmetic and conservation residual within relative tolerance 1e-9 with a 1 J absolute scale floor.

The validator reports issues and never mutates or repairs the budget.

## Important modeling limits

The contract does not infer stored thermal energy from temperature. That requires explicit mass, heat capacity, phase composition, and a defined set of modeled reservoirs. No planetary surface area or flux-density integration is guessed here: this contract accepts already-integrated body-wide joules. A later regional contract must define area weighting and aggregation before regional fluxes can be summed.

This is an accounting boundary, not a physical climate model. Stellar irradiance and geothermal heat flux in the planet definition are rates per unit area; converting them to joules requires area, incidence geometry, and elapsed simulation time, none of which are fabricated by this contract.
