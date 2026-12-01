/** Absolute water inventory stocks. Every field is a mass in kilograms. */
export interface WaterReservoirMasses {
  readonly surfaceLiquidKg: number;
  readonly surfaceIceKg: number;
  readonly subsurfaceLiquidKg: number;
  readonly subsurfaceIceKg: number;
  readonly atmosphericVaporKg: number;
  /** Combined suspended liquid and ice condensate. */
  readonly atmosphericCondensateKg: number;
}

/** Body-wide authoritative water inventory at one game-time instant. */
export interface WaterMassLedger {
  /** Integer game-time microseconds as a signed decimal string. */
  readonly accountedAtGameMicros: string;
  readonly reservoirs: WaterReservoirMasses;
}
