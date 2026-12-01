/** Static planetary inputs. Physical quantities use SI units. */
export type PlanetClass = 'rocky' | 'gas-giant' | 'ice-giant' | 'dwarf-planet';

export interface PlanetEnvironmentProfile {
  readonly class: PlanetClass;
  readonly hasAtmosphere: boolean;
  readonly supportsSurfaceLiquid: boolean;
  readonly supportsSurfaceIce: boolean;
  /** Version of the deterministic Global/Regional partition scheme. */
  readonly regionSchemeVersion: number;
}

export interface PlanetDefinition {
  readonly bodyId: string;
  readonly seed: number;
  readonly massKg: number;
  readonly meanRadiusM: number;
  readonly surfaceGravityMS2: number;
  /** Signed seconds; negative means retrograde, zero is invalid. */
  readonly rotationPeriodSeconds: number;
  readonly axialTiltRadians: number;
  readonly meanStellarIrradianceWM2: number;
  readonly geothermalHeatFluxWM2: number;
  readonly profile: PlanetEnvironmentProfile;
}
