# Thermal Incandescence Rendering Input

## Purpose

This rendering helper converts an already-calculated material temperature and
its emissivity into the `emissive` and `emissiveIntensity` values used by the
surface material pipeline.

## Method

The helper samples Planck blackbody spectral radiance at representative red,
green, and blue visible wavelengths (700, 546, and 435 nm). The RGB channels
are normalized into a linear chromaticity, while intensity is scaled relative
to the 700 nm radiance of a 1000 K blackbody. Material emissivity scales the
intensity, not the blackbody chromaticity.

There is no arbitrary glow-on temperature switch. At ordinary planetary
temperatures the visible-band radiance is naturally negligible; as temperature
rises the emission becomes red, then progressively brighter and less red.

## Boundaries

- Input temperature is absolute Kelvin and must be finite and positive.
- Emissivity must be finite and in the interval [0, 1].
- Invalid inputs return null; no fallback temperature is invented.
- The three-band approximation is a compact rendering input, not a full CIE
  color-matching calculation or a thermal radiation solver.
- This helper does not create lava, melt materials, or change planetary state.
  Those require the physical simulation to provide the material temperature
  and phase state first.

## Next integration

A subsequent stage can pass regional thermal state into the surface renderer,
combine this result with material emissivity, and keep the ordinary albedo
texture unchanged when the material is not incandescent.
