/**
 * Approximate physical circulation model for gas-giant atmospheres.
 * This is a deterministic parameterized model, not a Navier-Stokes solver.
 * Coordinates and thermodynamic values use SI units; latitude/longitude are radians.
 */
export interface GasGiantVortex {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly angularRadiusRad: number;
  readonly peakWindMS: number;
  readonly direction: -1 | 1;
}

export interface GasGiantAtmosphereModel {
  readonly bodyId: string;
  readonly equatorialRadiusM: number;
  readonly rotationPeriodS: number;
  readonly referencePressurePa: number;
  readonly referenceTemperatureK: number;
  readonly specificGasConstantJkgK: number;
  readonly scaleHeightM: number;
  readonly lapseRateKPerM: number;
  readonly jetCount: number;
  readonly peakJetWindMS: number;
  readonly vortices: readonly GasGiantVortex[];
}

export interface GasGiantAtmosphereSample {
  readonly altitudeM: number;
  readonly pressurePa: number;
  readonly temperatureK: number;
  readonly densityKgM3: number;
  readonly zonalWindMS: number;
  readonly vortexWindMS: number;
  readonly angularVelocityRadS: number;
}

const MODELS: Readonly<Record<string, Omit<GasGiantAtmosphereModel, 'bodyId'>>> = {
  jupiter: {
    equatorialRadiusM: 71_492_000, rotationPeriodS: 35_730,
    referencePressurePa: 100_000, referenceTemperatureK: 165,
    specificGasConstantJkgK: 3_600, scaleHeightM: 27_000, lapseRateKPerM: 0.00015,
    jetCount: 14, peakJetWindMS: 145,
    vortices: [{ latitudeRad: -0.19, longitudeRad: 0.2, angularRadiusRad: 0.13, peakWindMS: 115, direction: 1 }]
  },
  saturn: {
    equatorialRadiusM: 60_268_000, rotationPeriodS: 38_360,
    referencePressurePa: 100_000, referenceTemperatureK: 135,
    specificGasConstantJkgK: 3_600, scaleHeightM: 48_000, lapseRateKPerM: 0.00008,
    jetCount: 12, peakJetWindMS: 420,
    vortices: [{ latitudeRad: 1.34, longitudeRad: 0, angularRadiusRad: 0.22, peakWindMS: 90, direction: -1 }]
  },
  uranus: {
    equatorialRadiusM: 25_559_000, rotationPeriodS: 62_064,
    referencePressurePa: 100_000, referenceTemperatureK: 76,
    specificGasConstantJkgK: 2_300, scaleHeightM: 22_000, lapseRateKPerM: 0.00005,
    jetCount: 8, peakJetWindMS: 220,
    vortices: [{ latitudeRad: -0.25, longitudeRad: 2.1, angularRadiusRad: 0.16, peakWindMS: 55, direction: 1 }]
  },
  neptune: {
    equatorialRadiusM: 24_764_000, rotationPeriodS: 57_996,
    referencePressurePa: 100_000, referenceTemperatureK: 72,
    specificGasConstantJkgK: 2_300, scaleHeightM: 19_000, lapseRateKPerM: 0.00006,
    jetCount: 10, peakJetWindMS: 320,
    vortices: [{ latitudeRad: -0.25, longitudeRad: 1.4, angularRadiusRad: 0.18, peakWindMS: 180, direction: -1 }]
  }
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const wrapLongitude = (value: number) => Math.atan2(Math.sin(value), Math.cos(value));

/** Returns an immutable physical profile, or null for a non-gas-giant body. */
export function gasGiantAtmosphereModelForId(bodyId: string): GasGiantAtmosphereModel | null {
  const profile = MODELS[bodyId.toLowerCase()];
  if (!profile) return null;
  return Object.freeze({
    bodyId: bodyId.toLowerCase(),
    ...profile,
    vortices: Object.freeze(profile.vortices.map(vortex => Object.freeze({ ...vortex })))
  });
}

function vortexDistance(latitude: number, longitude: number, vortex: GasGiantVortex): number {
  const cosine = clamp(
    Math.sin(latitude) * Math.sin(vortex.latitudeRad) +
    Math.cos(latitude) * Math.cos(vortex.latitudeRad) * Math.cos(wrapLongitude(longitude - vortex.longitudeRad)),
    -1, 1
  );
  return Math.acos(cosine);
}

/**
 * Samples a hydrostatic vertical profile and latitude-dependent zonal circulation.
 * Vortex wind is a bounded tangential contribution around each configured storm.
 */
export function sampleGasGiantAtmosphere(
  model: GasGiantAtmosphereModel,
  latitudeRad: number,
  longitudeRad: number,
  altitudeM: number
): GasGiantAtmosphereSample {
  if (![latitudeRad, longitudeRad, altitudeM].every(Number.isFinite) ||
      Math.abs(latitudeRad) > Math.PI / 2 || altitudeM < 0) {
    throw new RangeError('Gas giant coordinates must be finite; latitude must be within the poles and altitude non-negative.');
  }
  const pressurePa = model.referencePressurePa * Math.exp(-altitudeM / model.scaleHeightM);
  const temperatureK = Math.max(40, model.referenceTemperatureK - model.lapseRateKPerM * altitudeM);
  const densityKgM3 = pressurePa / (model.specificGasConstantJkgK * temperatureK);
  const latitudeEnvelope = Math.pow(Math.max(0, Math.cos(latitudeRad)), 0.35);
  const zonalWindMS = model.peakJetWindMS *
    Math.sin(latitudeRad * model.jetCount * 2) * latitudeEnvelope;
  let vortexWindMS = 0;
  for (const vortex of model.vortices) {
    const distance = vortexDistance(latitudeRad, longitudeRad, vortex);
    const normalizedDistance = distance / vortex.angularRadiusRad;
    if (normalizedDistance > 4) continue;
    const influence = Math.exp(-0.5 * normalizedDistance * normalizedDistance);
    vortexWindMS += vortex.direction * vortex.peakWindMS * influence;
  }
  const angularVelocityRadS = 2 * Math.PI / model.rotationPeriodS +
    (zonalWindMS + vortexWindMS) /
    Math.max(1, (model.equatorialRadiusM + altitudeM) * Math.max(0.08, Math.cos(latitudeRad)));
  return {
    altitudeM, pressurePa, temperatureK, densityKgM3,
    zonalWindMS, vortexWindMS,
    angularVelocityRadS
  };
}
