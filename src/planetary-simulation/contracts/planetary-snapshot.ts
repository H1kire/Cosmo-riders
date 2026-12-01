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
  /** Unsigned 64-bit revision as a decimal string. */
  readonly revision: string;
  /** Signed integer game-time microseconds as a decimal string. */
  readonly simulationTimeGameMicros: string;
  readonly global: GlobalState;
  readonly regions: readonly RegionalState[];
}
