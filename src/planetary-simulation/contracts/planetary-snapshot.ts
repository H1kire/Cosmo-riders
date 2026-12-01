import type { RegionalState } from './region-contract.ts';

export const PLANETARY_STATE_SCHEMA_VERSION = 1 as const;

export interface GlobalState {
  readonly meanEnvironmentTemperatureK: number;
  readonly atmosphericPressurePa: number | null;
  readonly cloudCoverFraction: number;
  readonly surfaceWaterFraction: number | null;
  readonly surfaceIceFraction: number | null;
  readonly geologicalActivityIndex: number;
}

/** Authoritative Rust-produced state snapshot for one celestial body. */
export interface PlanetarySnapshot {
  readonly schemaVersion: number;
  readonly modelVersion: number;
  readonly bodyId: string;
  readonly revision: number;
  /** Integer microseconds on the game simulation clock, not wall-clock time. */
  readonly simulationTimeGameMicros: number;
  readonly global: GlobalState;
  readonly regions: readonly RegionalState[];
}
