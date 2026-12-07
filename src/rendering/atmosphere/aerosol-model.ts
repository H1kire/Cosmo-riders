import type { Color3 } from '../core/render-types.ts';

export type AerosolSpecies =
  | 'mineral-dust'
  | 'smoke'
  | 'photochemical-haze'
  | 'sulfate'
  | 'sea-salt'
  | 'organic-haze';

export interface AerosolLayer {
  id: string;
  species: AerosolSpecies;
  baseAltitudeM: number;
  topAltitudeM: number;
  scaleHeightM: number;
  /** Extinction coefficient at the layer base, in inverse metres. */
  referenceExtinctionPerM: number;
  singleScatteringAlbedo: number;
  anisotropy: number;
  tint: Color3;
  /** Positive values concentrate aerosols toward the poles; negative values toward the equator. */
  latitudeContrast?: number;
  /** Longitude-dependent plume/band contrast, in [-0.75, 0.75]. */
  longitudeContrast?: number;
  /** Radian offset for the longitudinal distribution. */
  longitudePhase?: number;
}

export interface AerosolSample {
  species: AerosolSpecies;
  density: number;
  extinctionPerM: number;
  scatteringPerM: number;
  absorptionPerM: number;
  anisotropy: number;
  tint: Color3;
}

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

export function normalizeAerosolLayer(layer: AerosolLayer): AerosolLayer {
  if (!layer.id.trim()) throw new RangeError('Aerosol layer id must not be empty.');
  if (!Number.isFinite(layer.baseAltitudeM) || layer.baseAltitudeM < 0 ||
      !Number.isFinite(layer.topAltitudeM) || layer.topAltitudeM <= layer.baseAltitudeM) {
    throw new RangeError('Aerosol layer altitude bounds are invalid.');
  }
  if (!Number.isFinite(layer.scaleHeightM) || layer.scaleHeightM <= 0) {
    throw new RangeError('Aerosol scale height must be positive and finite.');
  }
  if (!Number.isFinite(layer.referenceExtinctionPerM) || layer.referenceExtinctionPerM < 0) {
    throw new RangeError('Aerosol extinction must be finite and non-negative.');
  }
  if (!Number.isFinite(layer.singleScatteringAlbedo) ||
      layer.singleScatteringAlbedo < 0 || layer.singleScatteringAlbedo > 1) {
    throw new RangeError('Aerosol single-scattering albedo must be in [0, 1].');
  }
  if (!Number.isFinite(layer.anisotropy) || layer.anisotropy < -0.95 || layer.anisotropy > 0.95) {
    throw new RangeError('Aerosol anisotropy must be in [-0.95, 0.95].');
  }
  if (layer.tint.length !== 3 || layer.tint.some(value => !Number.isFinite(value) || value < 0)) {
    throw new RangeError('Aerosol tint must contain three finite non-negative channels.');
  }
  const latitudeContrast = layer.latitudeContrast ?? 0;
  const longitudeContrast = layer.longitudeContrast ?? 0;
  const longitudePhase = layer.longitudePhase ?? 0;
  if (!Number.isFinite(latitudeContrast) || latitudeContrast < -0.75 || latitudeContrast > 0.75) throw new RangeError('Aerosol latitude contrast must be in [-0.75, 0.75].');
  if (!Number.isFinite(longitudeContrast) || longitudeContrast < -0.75 || longitudeContrast > 0.75) throw new RangeError('Aerosol longitude contrast must be in [-0.75, 0.75].');
  if (!Number.isFinite(longitudePhase) || longitudePhase < -Math.PI || longitudePhase > Math.PI) throw new RangeError('Aerosol longitude phase must be in [-pi, pi].');
  return { ...layer, latitudeContrast, longitudeContrast, longitudePhase, tint: [...layer.tint] as Color3 };
}

/** Directional concentration multiplier for broad latitude belts and longitudinal plumes. */
export function aerosolSpatialDensityMultiplier(layer: AerosolLayer, direction: readonly [number, number, number]): number {
  if (direction.some(value => !Number.isFinite(value))) return 0;
  const length = Math.hypot(...direction);
  if (length <= 1e-12) return 0;
  const latitude = direction[1] / length;
  const longitude = Math.atan2(direction[2], direction[0]);
  const latitudePattern = 1 + (layer.latitudeContrast ?? 0) * (1.5 * latitude * latitude - 0.5);
  const longitudePattern = 1 + (layer.longitudeContrast ?? 0) * Math.sin(longitude + (layer.longitudePhase ?? 0) + 2 * latitude);
  return clamp(latitudePattern * longitudePattern, 0.15, 1.85);
}

/** Smoothly bounded exponential aerosol concentration profile. */
export function aerosolDensityAtAltitude(layer: AerosolLayer, altitudeM: number): number {
  if (!Number.isFinite(altitudeM)) return 0;
  if (altitudeM < layer.baseAltitudeM || altitudeM > layer.topAltitudeM) return 0;
  const span = layer.topAltitudeM - layer.baseAltitudeM;
  const edgeWidth = Math.min(span * 0.2, layer.scaleHeightM * 0.35);
  const fromBase = clamp((altitudeM - layer.baseAltitudeM) / Math.max(edgeWidth, 1), 0, 1);
  const fromTop = clamp((layer.topAltitudeM - altitudeM) / Math.max(edgeWidth, 1), 0, 1);
  const smooth = (x: number) => x * x * (3 - 2 * x);
  return Math.exp(-(altitudeM - layer.baseAltitudeM) / layer.scaleHeightM) *
    smooth(fromBase) * smooth(fromTop);
}

export function sampleAerosolsAtAltitude(
  layers: readonly AerosolLayer[],
  altitudeM: number
): AerosolSample[] {
  return layers.flatMap(layer => {
    const density = aerosolDensityAtAltitude(layer, altitudeM);
    const extinctionPerM = layer.referenceExtinctionPerM * density;
    if (extinctionPerM <= 0) return [];
    const scatteringPerM = extinctionPerM * layer.singleScatteringAlbedo;
    return [{
      species: layer.species,
      density,
      extinctionPerM,
      scatteringPerM,
      absorptionPerM: extinctionPerM - scatteringPerM,
      anisotropy: layer.anisotropy,
      tint: [...layer.tint] as Color3
    }];
  });
}

/** Numerical vertical optical depth, integrated in metres using Simpson's rule. */
export function aerosolOpticalDepth(
  layers: readonly AerosolLayer[],
  fromAltitudeM: number,
  toAltitudeM: number,
  steps = 32
): number {
  if (!Number.isFinite(fromAltitudeM) || !Number.isFinite(toAltitudeM) ||
      !Number.isInteger(steps) || steps < 2) {
    throw new RangeError('Aerosol optical-depth integration arguments are invalid.');
  }
  const low = Math.min(fromAltitudeM, toAltitudeM);
  const high = Math.max(fromAltitudeM, toAltitudeM);
  if (high === low) return 0;
  const intervals = steps % 2 === 0 ? steps : steps + 1;
  const step = (high - low) / intervals;
  let sum = 0;
  for (let i = 0; i <= intervals; i++) {
    const altitude = low + i * step;
    const extinction = layers.reduce((total, layer) =>
      total + layer.referenceExtinctionPerM * aerosolDensityAtAltitude(layer, altitude), 0);
    sum += extinction * (i === 0 || i === intervals ? 1 : i % 2 === 0 ? 2 : 4);
  }
  return sum * step / 3;
}
