export const VOLUME_BRICK_INTERIOR_CELLS = 16;
export const VOLUME_BRICK_HALO_CELLS = 1;
// Runtime camera-facing XYZ solid patches may use 24 samples per axis.
// This cap is independent of the 16-cell interior used by sparse residency bricks.
export const MAX_VOLUME_BRICK_AXIS = 24;

export type VolumeFieldDomain = 'solid' | 'atmosphere' | 'cloud' | 'plasma';
export type VolumeFieldQuantity = 'scalar' | 'density' | 'temperature' | 'pressure' | 'composition' | 'velocity-component';
export type VolumeFieldUnit = '1' | 'm' | 'K' | 'Pa' | 'kg/m3' | 'm/s' | 'W/m3';
export type VolumeFieldVec3 = readonly [number, number, number];
export type VolumeFieldDimensions = readonly [number, number, number];

/**
 * One sparse scalar channel sampled in body-local Cartesian XYZ coordinates.
 * Values are stored x-fastest: ((z * sizeY) + y) * sizeX + x.
 */
export interface VolumeFieldBrick {
  readonly key: string;
  readonly bodyId: string;
  readonly fieldId: string;
  readonly domain: VolumeFieldDomain;
  readonly quantity: VolumeFieldQuantity;
  readonly unit: VolumeFieldUnit;
  readonly revision: number;
  readonly brickCoord: VolumeFieldVec3;
  /** Body-local metre coordinate of sample [0, 0, 0], including any halo. */
  readonly originM: VolumeFieldVec3;
  /** Positive physical spacing between samples on each Cartesian axis. */
  readonly spacingM: VolumeFieldVec3;
  /** Sample counts, including halo samples where present. */
  readonly dimensions: VolumeFieldDimensions;
  readonly values: Float32Array;
}

export type VolumeFieldBrickInput = Omit<VolumeFieldBrick, 'key'>;
