/** Stable simulation-region identity; never a mesh tile or LOD index. */
export type RegionId = number;

export interface RegionalState {
  readonly regionId: RegionId;
  readonly updatedAtGameMicros: number;
  readonly meanEnvironmentTemperatureK: number;
  readonly cloudCoverFraction: number;
  readonly precipitationMmPerDay: number | null;
  readonly surfaceWaterFraction: number | null;
  readonly surfaceIceFraction: number | null;
  readonly erosionRateMPerYear: number | null;
  /** Monotonic deterministic event cursor for this region. */
  readonly eventSequence: number;
}
