/** Body-wide interval energy accounting. All energy amounts are joules. */
export interface SurfaceEnergyBudget {
  /** Integer game-time microseconds encoded as signed decimal strings. */
  readonly intervalStartGameMicros: string;
  readonly intervalEndGameMicros: string;
  readonly stellarIncidentJ: number;
  readonly stellarReflectedJ: number;
  readonly thermalRadiatedJ: number;
  readonly geothermalInputJ: number;
  readonly otherExternalInputJ: number;
  readonly otherExternalOutputJ: number;
  /** Signed internal latent-heat exchange diagnostic, J; excluded from whole-body balance. */
  readonly latentHeatExchangeJ: number;
  /** Signed change in combined stored body energy, J. */
  readonly storedEnergyChangeJ: number;
}
