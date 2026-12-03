import type { Color3 } from "../core/render-types.ts";

export interface ThermalEmission {
  /** Linear RGB chromaticity sampled from the blackbody spectrum. */
  readonly emissive: Color3;
  /** Relative HDR intensity, normalized to 700 nm radiance at 1000 K. */
  readonly emissiveIntensity: number;
}

const PLANCK = 6.62607015e-34;
const LIGHT_SPEED = 299792458;
const BOLTZMANN = 1.380649e-23;
const WIEN_SECOND_RADIATION = PLANCK * LIGHT_SPEED / BOLTZMANN;
const FIRST_RADIATION = 2 * PLANCK * LIGHT_SPEED * LIGHT_SPEED;
const CHANNEL_WAVELENGTHS_M = [700e-9, 546e-9, 435e-9] as const;
const REFERENCE_RADIANCE = spectralRadiance(CHANNEL_WAVELENGTHS_M[0], 1000);

function spectralRadiance(wavelengthM: number, temperatureK: number): number {
  const exponent = WIEN_SECOND_RADIATION / (wavelengthM * temperatureK);
  if (exponent > 700) return 0;
  const denominator = Math.expm1(exponent);
  if (denominator === 0) return Number.POSITIVE_INFINITY;
  return FIRST_RADIATION / (wavelengthM ** 5 * denominator);
}

/**
 * Converts a material's absolute temperature into a blackbody-like visible
 * emission for the existing linear-HDR emissive material channel.
 *
 * Three visible spectral samples approximate RGB chromaticity; intensity is
 * relative to the red-band radiance of a 1000 K blackbody. This is a rendering
 * input, not a replacement for the thermal energy model or a full CIE color fit.
 */
export function thermalEmissionForSurface(
  temperatureK: number,
  emissivity = 1,
): ThermalEmission | null {
  if (!Number.isFinite(temperatureK) || temperatureK <= 0
      || !Number.isFinite(emissivity) || emissivity < 0 || emissivity > 1) return null;

  const bands = CHANNEL_WAVELENGTHS_M.map(wavelength =>
    spectralRadiance(wavelength, temperatureK) / REFERENCE_RADIANCE);
  if (bands.some(value => !Number.isFinite(value) || value < 0)) return null;

  const peak = Math.max(...bands);
  const emissive: Color3 = peak > 0
    ? [bands[0] / peak, bands[1] / peak, bands[2] / peak]
    : [0, 0, 0];
  const emissiveIntensity = peak * emissivity;
  if (!Number.isFinite(emissiveIntensity)) return null;
  return { emissive, emissiveIntensity };
}
