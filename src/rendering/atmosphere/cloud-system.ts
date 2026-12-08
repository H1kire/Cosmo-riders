/**
 * Optical material presets for cloud condensates and atmospheric aerosols.
 */
export type CloudMaterial =
  | 'water-ice' | 'water-droplet' | 'sulfuric-acid' | 'ammonia-ice'
  | 'ammonium-hydrosulfide' | 'methane-ice' | 'hydrocarbon-haze'
  | 'mineral-dust' | 'generic';

export interface CloudMaterialProfile {
  tint: readonly [number, number, number];
  singleScatteringAlbedo: number;
  anisotropy: number;
  verticalProfileExponent: number;
}

export const CLOUD_MATERIAL_PROFILES: Readonly<Record<CloudMaterial, CloudMaterialProfile>> = {
  'water-ice': { tint: [0.78, 0.86, 1.0], singleScatteringAlbedo: 0.96, anisotropy: 0.72, verticalProfileExponent: 0.78 },
  'water-droplet': { tint: [0.94, 0.97, 1.0], singleScatteringAlbedo: 0.995, anisotropy: 0.82, verticalProfileExponent: 1.15 },
  'sulfuric-acid': { tint: [0.94, 0.78, 0.48], singleScatteringAlbedo: 0.985, anisotropy: 0.76, verticalProfileExponent: 0.92 },
  'ammonia-ice': { tint: [0.91, 0.82, 0.64], singleScatteringAlbedo: 0.97, anisotropy: 0.72, verticalProfileExponent: 0.96 },
  'ammonium-hydrosulfide': { tint: [0.72, 0.48, 0.32], singleScatteringAlbedo: 0.9, anisotropy: 0.68, verticalProfileExponent: 1.08 },
  'methane-ice': { tint: [0.58, 0.78, 0.92], singleScatteringAlbedo: 0.94, anisotropy: 0.7, verticalProfileExponent: 0.88 },
  'hydrocarbon-haze': { tint: [0.68, 0.42, 0.22], singleScatteringAlbedo: 0.72, anisotropy: 0.58, verticalProfileExponent: 0.62 },
  'mineral-dust': { tint: [0.78, 0.43, 0.2], singleScatteringAlbedo: 0.68, anisotropy: 0.55, verticalProfileExponent: 0.82 },
  generic: { tint: [0.84, 0.9, 0.97], singleScatteringAlbedo: 0.9, anisotropy: 0.65, verticalProfileExponent: 1.0 }
};

/**
 * Параметри шарів хмар у фізичних одиницях та нормалізованих коефіцієнтах.
 */
export interface CloudLayer {
  id: string;
  altitudeM: number;
  coverage: number;
  opacity: number;
  wind: [number, number];
  scale: number;
  thicknessM?: number;
  detail?: number;
  erosion?: number;
  banding?: number;
  material?: CloudMaterial;
  tint?: readonly [number, number, number];
  singleScatteringAlbedo?: number;
  anisotropy?: number;
  verticalProfileExponent?: number;
  /** Shifts the vertical density maximum toward the cloud top (positive) or base (negative). */
  verticalPeakOffset?: number;
  /** Effective pattern-space displacement from wind shear across the deck; derived from vertical wind variation. */
  verticalWindShear?: number;
  /** Positive values favor equatorial belts; negative values favor polar regions. */
  latitudeContrast?: number;
  /** Broad longitudinal cloud clusters and clearings. */
  longitudeContrast?: number;
  longitudePhase?: number;
  /** Width of the density transition at cloud-region boundaries. */
  edgeSoftness?: number;
  /** Strength of mesoscale clearings carved into the cloud field. */
  clearingStrength?: number;
}

export function normalizeCloudLayer(layer: CloudLayer): CloudLayer {
  if (!Number.isFinite(layer.altitudeM) || layer.altitudeM < 0) {
    throw new RangeError('Cloud altitude must be a finite non-negative value.');
  }
  if (!Number.isFinite(layer.scale) || layer.scale <= 0) {
    throw new RangeError('Cloud scale must be a positive finite value.');
  }
  const clamp = (value: number, min: number, max: number) =>
    Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
  const material = layer.material && layer.material in CLOUD_MATERIAL_PROFILES ? layer.material : 'generic';
  const profile = CLOUD_MATERIAL_PROFILES[material];
  const tint = layer.tint ?? profile.tint;
  return {
    ...layer,
    coverage: clamp(layer.coverage, 0.02, 0.98),
    opacity: clamp(layer.opacity, 0, 1),
    wind: [clamp(layer.wind[0], -0.02, 0.02), clamp(layer.wind[1], -0.02, 0.02)],
    thicknessM: clamp(layer.thicknessM ?? Math.max(1000, layer.altitudeM * 0.22), 100, Math.max(100, layer.altitudeM || 100000)),
    detail: clamp(layer.detail ?? 3, 1, 6),
    erosion: clamp(layer.erosion ?? 0.45, 0, 1),
    banding: clamp(layer.banding ?? 0, 0, 1),
    material,
    tint: [clamp(tint[0], 0, 1), clamp(tint[1], 0, 1), clamp(tint[2], 0, 1)],
    singleScatteringAlbedo: clamp(layer.singleScatteringAlbedo ?? profile.singleScatteringAlbedo, 0, 1),
    anisotropy: clamp(layer.anisotropy ?? profile.anisotropy, -0.95, 0.95),
    verticalProfileExponent: clamp(layer.verticalProfileExponent ?? profile.verticalProfileExponent, 0.25, 4),
    verticalPeakOffset: clamp(layer.verticalPeakOffset ?? 0, -0.8, 0.8),
    verticalWindShear: clamp(layer.verticalWindShear ?? 0, -0.75, 0.75),
    latitudeContrast: clamp(layer.latitudeContrast ?? 0, -0.75, 0.75),
    longitudeContrast: clamp(layer.longitudeContrast ?? 0, -0.75, 0.75),
    longitudePhase: clamp(layer.longitudePhase ?? 0, -Math.PI, Math.PI),
    edgeSoftness: clamp(layer.edgeSoftness ?? 0.13, 0.025, 0.35),
    clearingStrength: clamp(layer.clearingStrength ?? 0.32, 0, 0.8)
  };
}

/** Bounded cloud-density bias in body-local spherical coordinates. */
export function cloudSpatialDensityMultiplier(
  layer: Pick<CloudLayer, 'latitudeContrast' | 'longitudeContrast' | 'longitudePhase'>,
  direction: readonly [number, number, number],
  windDrift: readonly [number, number] = [0, 0]
): number {
  const length = Math.hypot(direction[0], direction[1], direction[2]);
  if (!Number.isFinite(length) || length <= 1e-9) return 1;
  const y = Math.max(-1, Math.min(1, direction[1] / length));
  const latitudeShape = Math.sqrt(Math.max(0, 1 - y * y));
  const latitudeBias = 1 + (layer.latitudeContrast ?? 0) * (2 * latitudeShape * latitudeShape - 1);
  const longitude = Math.atan2(direction[2], direction[0]);
  const phase = (layer.longitudePhase ?? 0) + (windDrift[0] + windDrift[1]) * 2;
  const longitudeWave = Math.sin(longitude * 3 + phase) * 0.68 + Math.sin(longitude * 7 - phase * 0.6) * 0.32;
  return Math.max(0.2, Math.min(1.8, latitudeBias * (1 + (layer.longitudeContrast ?? 0) * longitudeWave)));
}

export class CloudSystem {
  private layers = new Map<string, CloudLayer[]>();

  setLayers(bodyId: string, layers: CloudLayer[]): void {
    this.layers.set(bodyId, layers.map(normalizeCloudLayer));
  }

  getLayers(bodyId: string): CloudLayer[] {
    return (this.layers.get(bodyId) ?? []).map(layer => ({
      ...layer,
      wind: [...layer.wind] as [number, number],
      tint: [...(layer.tint ?? CLOUD_MATERIAL_PROFILES.generic.tint)] as [number, number, number]
    }));
  }

  removeBody(bodyId: string): void {
    this.layers.delete(bodyId);
  }
}
