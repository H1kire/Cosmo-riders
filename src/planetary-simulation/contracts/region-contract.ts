/** Stable simulation-region identity; never a mesh tile or LOD index. */
export type RegionId = number;

export interface RegionalState {
  readonly regionId: RegionId;
  /** Signed integer game-time microseconds as a decimal string. */
  readonly updatedAtGameMicros: string;
  readonly meanEnvironmentTemperatureK: number;
  readonly cloudCoverFraction: number;
  readonly precipitationMmPerDay: number | null;
  readonly surfaceWaterFraction: number | null;
  readonly surfaceIceFraction: number | null;
  /** Optional erosion rate in metres per game-independent year. */
  readonly erosionRateMPerYear: number | null;
  /** Unsigned 64-bit deterministic event cursor as a decimal string. */
  readonly eventSequence: string;
}
