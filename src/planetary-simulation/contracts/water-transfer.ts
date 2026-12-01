export type WaterReservoir =
  | 'surfaceLiquid'
  | 'surfaceIce'
  | 'subsurfaceLiquid'
  | 'subsurfaceIce'
  | 'atmosphericVapor'
  | 'atmosphericCondensate'
  | 'externalBoundary';

export type WaterTransferKind =
  | 'evaporation'
  | 'condensation'
  | 'precipitation'
  | 'freezing'
  | 'melting'
  | 'infiltration'
  | 'runoff'
  | 'externalInput'
  | 'externalOutput'
  | 'other';

/** One directed transfer of an absolute water mass. */
export interface WaterTransferEvent {
  readonly eventId: string;
  /** Unsigned 64-bit sequence as a decimal string. */
  readonly sequence: string;
  /** Signed game-time microseconds as a decimal string. */
  readonly occurredAtGameMicros: string;
  readonly kind: WaterTransferKind;
  readonly source: WaterReservoir;
  readonly destination: WaterReservoir;
  /** Positive absolute mass in kilograms. */
  readonly massKg: number;
}

/** Ordered body-wide journal for one accounting interval. */
export interface WaterTransferBatch {
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly events: readonly WaterTransferEvent[];
}
