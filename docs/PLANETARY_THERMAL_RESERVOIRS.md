# Planetary Thermal Reservoir System

## Scope

This stage defines explicit thermal stocks and pure validation. It does not run heat diffusion, atmospheric circulation, radiative transfer, ocean simulation, or continuous temperature integration.

## Physical model

Each reservoir declares mass (kg), specific heat capacity (J/(kg·K)), absolute temperature (K), and reference temperature (K). Effective heat capacity is C = m × cp. Signed sensible-energy difference is ΔE = m × cp × (T - T_reference). It may be negative below the reference state; it is a relative energy difference, not absolute microscopic internal energy.

No material constants or masses are invented, and temperature is never treated as energy.

## Scopes

A snapshot represents exactly one scope: Global or one Regional ID. Global and regional inventories are not automatically summed. Future aggregation must prove regions form a non-overlapping partition and define weighting.

## Reservoir categories

Rocky bodies may use solid surface, liquid surface, ice, atmosphere, and subsurface reservoirs. Gas and ice giants use specialized atmospheric categories without pretending they have a solid surface.

## Validation

The pure validator checks non-negative simulation time, unique non-empty IDs, positive finite mass and specific heat capacity, positive finite absolute/reference temperatures, and finite derived heat capacity and sensible-energy totals. It never repairs data.

## Energy-budget relationship

Sensible-energy differences can later be compared with the thermal component of body stored-energy change. They must not be equated with the full stored-energy change until latent, chemical, gravitational, and other modeled stores are explicit.

## Deferred

No transfers or temperature updates occur in this stage. A subsequent stage defines typed heat-transfer events, interval replay, and conservation checks before any temperature update is applied.
