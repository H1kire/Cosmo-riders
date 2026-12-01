import type {
  PlanetaryEventDefinition,
  PlanetaryEventImportance,
  PlanetaryEventSchedulingBudget,
  ScheduledPlanetaryEvent,
} from "./deterministic-event-scheduler";
import type { ThermalScope } from "./thermal-reservoir";

export type PhysicalEventParameterType = "number" | "decimalString" | "boolean" | "string" | "enum";
export type PhysicalEventParameterValue = number | string | boolean;

export interface PhysicalEventParameterDefinition {
  readonly key: string;
  readonly type: PhysicalEventParameterType;
  /** Required unit for numeric values; use "1" for dimensionless values. */
  readonly unit?: string;
  readonly required: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly allowedValues?: readonly string[];
}

export interface PhysicalEventDefinition extends PlanetaryEventDefinition {
  readonly supportedScopes: readonly ("global" | "regional")[];
  /** Explicitly identifies which registered parameter values this event consumes. */
  readonly parameterKeys: readonly string[];
}

export interface PhysicalEventModelDescriptor {
  readonly modelId: string;
  /** Strict semantic version: MAJOR.MINOR.PATCH. No implicit fallback is allowed. */
  readonly version: string;
  readonly supportedScopes: readonly ("global" | "regional")[];
  readonly parameters: readonly PhysicalEventParameterDefinition[];
  readonly events: readonly PhysicalEventDefinition[];
}

export interface PhysicalEventModelRegistration {
  readonly descriptor: PhysicalEventModelDescriptor;
  readonly parameterValues: Readonly<Record<string, PhysicalEventParameterValue>>;
  /** Pure deterministic domain implementation. The registry supplies validated parameters. */
  readonly resolveEffects: (
    event: ScheduledPlanetaryEvent,
    parameters: Readonly<Record<string, PhysicalEventParameterValue>>,
  ) => readonly {
    readonly process: "conduction" | "surfaceAtmosphereExchange" | "phaseExchange" | "other";
    readonly sourceReservoirId: string;
    readonly destinationReservoirId: string;
    readonly energyJ: number;
  }[];
}

export interface PhysicalEventModelRegistryBudget {
  readonly scheduling: PlanetaryEventSchedulingBudget;
  readonly maxSourceEvents: number;
  readonly maxTransferEvents: number;
}

export interface ResolvedPhysicalEventModel {
  readonly planetSeed: string;
  readonly definitions: readonly PlanetaryEventDefinition[];
  readonly schedulingBudget: PlanetaryEventSchedulingBudget;
  readonly maxSourceEvents: number;
  readonly maxTransferEvents: number;
  readonly resolveEffects: (event: ScheduledPlanetaryEvent) => readonly {
    readonly process: "conduction" | "surfaceAtmosphereExchange" | "phaseExchange" | "other";
    readonly sourceReservoirId: string;
    readonly destinationReservoirId: string;
    readonly energyJ: number;
  }[];
}

export type PhysicalEventModelRegistryError =
  | "invalidPlanetSeed" | "invalidBudget" | "invalidModelId" | "invalidModelVersion"
  | "duplicateModelVersion" | "invalidScope" | "invalidParameterDefinition"
  | "duplicateParameter" | "unknownParameterValue" | "missingParameterValue"
  | "invalidParameterValue" | "invalidEventDefinition" | "invalidModelImplementation" | "duplicateEventType"
  | "unknownEventParameter" | "scopeNotSupported" | "modelNotFound";

/** Convenience type for host resolution requests. */
export interface PhysicalEventModelSelection {
  readonly modelId: string;
  readonly version: string;
  readonly scope: ThermalScope;
}
