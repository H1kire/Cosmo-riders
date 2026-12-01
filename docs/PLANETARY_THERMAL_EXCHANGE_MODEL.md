# Planetary Thermal Conductivity & Heat Exchange Model

## Purpose

This stage adds pure, deterministic calculators that turn reservoir properties and material/contact parameters into a proposed transfer of sensible energy. They do not mutate reservoirs or append events automatically. The caller can turn a proposal into a `ThermalTransferEvent`, then use the existing journal replay validator.

## Common two-reservoir solution

For two well-mixed reservoirs with heat capacities (C_a=m_a c_a) and (C_b=m_b c_b), connected by constant thermal conductance (G) (W/K), the effective capacity is:

[
C_{eq}=\frac{C_a C_b}{C_a+C_b}
]

For a time interval (Delta t), the exact constant-coefficient relaxation is:

[
Q=|T_a-T_b| C_{eq}\left(1-e^{-G\Delta t/C_{eq}}\right)
]

The hotter reservoir is the source and the colder reservoir is the destination. The equation approaches thermal equilibrium asymptotically and cannot overshoot, even for a long time step. It avoids unstable explicit-Euler temperature updates. A proposal is returned only for a non-zero temperature difference and valid positive finite inputs.

## Process-specific conductance

- **Conduction (Fourier):** (G=kA/L), where (k) is conductivity in W/(m·K), (A) is contact area in m², and (L) is conduction distance in m. This stage restricts the endpoints to solid/subsurface reservoirs.
- **Surface ↔ atmosphere (Newton cooling):** (G=hA), where (h) is the effective heat-transfer coefficient in W/(m²·K) and (A) is exchange area in m².
- **Surface phase sensible exchange:** an effective conductance (G) couples distinct solid, liquid, and ice surface reservoirs. It transfers sensible energy only.

## Numerical and accounting guarantees

- Inputs, capacities, conductance, duration, and resulting energy are checked for finite positive values.
- The effective heat capacity is computed with a numerically stable harmonic-capacity expression.
- `expm1` is used for precision when the relaxation fraction is small.
- The proposed amount never exceeds the energy required to equalize the two reservoirs.
- The source/destination direction is selected from current temperatures.
- The proposal is immutable data; applying it remains the responsibility of the event journal and replay validation.

## Deliberate limitations

This is a lumped two-reservoir model, not a spatial heat-diffusion solver. It assumes each reservoir is internally well-mixed and conductance is constant during the interval. The next refinement can add geometry-derived conductance and bounded regional substeps.

Phase exchange here is **not latent heat**. Freezing/melting latent enthalpy, mass transfer, phase fractions, radiation absorption/emission, and full atmospheric convection remain separate models. Gas/ice giant atmospheric reservoirs are recognized as atmospheric endpoints, but this stage does not add surface conduction to gas giants.

## API

Rust: `calculate_conductive_exchange`, `calculate_surface_atmosphere_exchange`, `calculate_phase_sensible_exchange`.

TypeScript mirrors the same pure functions and units. Each returns `Option<ThermalExchangeProposal>` / `ThermalExchangeProposal | null`.
