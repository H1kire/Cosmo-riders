import type { SurfaceProfile } from './surface-profile-types.ts';

const EARTH_REFERENCE_RADIUS_M = 6_371_000;
const EARTH_REFERENCE_GRAVITY_MS2 = 9.81;

export interface SurfaceGeometryModel {
  readonly bodyId: string;
  readonly kind: SurfaceProfile['kind'];
  readonly baseRadiusM: number;
  readonly gravityMS2: number;
  readonly hasSolidSurface: boolean;
  readonly positiveReliefLimitM: number;
  readonly negativeReliefLimitM: number;
  readonly minimumRadiusM: number;
  readonly maximumRadiusM: number;
  readonly heightEncoding: 'signed-normalized-v1';
}

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

/**
 * Derives conservative body-scale relief limits from physical radius and surface gravity.
 * These are geometry bounds, not claims about a body's measured highest mountain or deepest basin.
 */
export function createSurfaceGeometryModel(
  profile: Pick<SurfaceProfile, 'bodyId' | 'kind' | 'meanRadiusM' | 'gravityMS2'>
): SurfaceGeometryModel {
  const { bodyId, kind, meanRadiusM: radiusM, gravityMS2: gravity } = profile;
  if (!bodyId.trim()) throw new TypeError('Surface geometry requires a body id.');
  if (!Number.isFinite(radiusM) || radiusM <= 0) throw new RangeError('Mean radius must be positive metres.');
  if (!Number.isFinite(gravity) || gravity <= 0) throw new RangeError('Surface gravity must be positive m/s².');

  const hasSolidSurface = kind !== 'gas-giant' && kind !== 'ice-giant';
  if (!hasSolidSurface) {
    return Object.freeze({
      bodyId, kind, baseRadiusM: radiusM, gravityMS2: gravity, hasSolidSurface: false,
      positiveReliefLimitM: 0, negativeReliefLimitM: 0,
      minimumRadiusM: radiusM, maximumRadiusM: radiusM,
      heightEncoding: 'signed-normalized-v1'
    });
  }

  const knownLimits: Record<string, readonly [number, number]> = {
    earth: [11_000, 9_000], mars: [22_000, 22_000], moon: [11_000, 11_000],
    mercury: [10_000, 10_000], venus: [12_000, 12_000], io: [17_000, 17_000],
    europa: [3_000, 3_000], ganymede: [10_000, 10_000], callisto: [10_000, 10_000],
    titan: [5_000, 5_000], triton: [2_000, 2_000], phobos: [5_000, 5_000],
    deimos: [3_000, 3_000], pan: [1_800, 1_800]
  };
  const known = knownLimits[bodyId.toLowerCase()];
  const kindScale: Record<SurfaceProfile['kind'], readonly [number, number]> = {
    rocky: [1, 1], oceanic: [1, 1], desert: [0.82, 0.62], icy: [0.58, 0.78],
    volcanic: [1.28, 0.82], 'gas-giant': [0, 0], 'ice-giant': [0, 0], unknown: [0.85, 0.85]
  };
  const [positiveKindScale, negativeKindScale] = kindScale[kind];
  const gravityScale = clamp(Math.sqrt(EARTH_REFERENCE_GRAVITY_MS2 / gravity), 0.35, 4);
  const radiusScale = clamp(Math.sqrt(radiusM / EARTH_REFERENCE_RADIUS_M), 0.2, 3);
  const bodyScale = gravityScale * radiusScale;

  // Preserve established catalogue envelopes; infer conservative bounds for unlisted bodies.
  const positiveBase = known?.[1] ?? 9_000 * positiveKindScale * bodyScale;
  const negativeBase = known?.[0] ?? 11_000 * negativeKindScale * bodyScale;
  const positiveReliefLimitM = Math.min(positiveBase, radiusM * 0.08);
  const negativeReliefLimitM = Math.min(negativeBase, radiusM * 0.08);

  return Object.freeze({
    bodyId, kind, baseRadiusM: radiusM, gravityMS2: gravity, hasSolidSurface: true,
    positiveReliefLimitM, negativeReliefLimitM,
    minimumRadiusM: radiusM - negativeReliefLimitM,
    maximumRadiusM: radiusM + positiveReliefLimitM,
    heightEncoding: 'signed-normalized-v1'
  });
}

/** Converts a signed normalized height sample [-1, 1] into physical metres. */
export function surfaceHeightToMeters(height: number, model: SurfaceGeometryModel): number {
  if (!Number.isFinite(height)) throw new TypeError('Surface height sample must be finite.');
  const normalized = clamp(height, -1, 1);
  return normalized >= 0
    ? normalized * model.positiveReliefLimitM
    : normalized * model.negativeReliefLimitM;
}

/** Resolves the physical radial distance for one signed normalized surface-height sample. */
export function surfaceRadiusAtHeight(height: number, model: SurfaceGeometryModel): number {
  if (!model.hasSolidSurface) return model.baseRadiusM;
  return model.baseRadiusM + surfaceHeightToMeters(height, model);
}
