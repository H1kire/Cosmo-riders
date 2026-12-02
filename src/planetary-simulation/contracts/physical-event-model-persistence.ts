import type {
  PhysicalEventModelDescriptor,
  PhysicalEventModelRegistryBudget,
  PhysicalEventParameterValue,
} from "./physical-event-model";
import type { ThermalScope } from "./thermal-reservoir";

/** One exact model build and its validated parameter snapshot, pinned for this planet. */
export interface PersistedPhysicalEventModel {
  readonly modelId: string;
  readonly version: string;
  readonly descriptor: PhysicalEventModelDescriptor;
  readonly parameterValues: Readonly<Record<string, PhysicalEventParameterValue>>;
}

/** Explicit model selection for one simulation scope. */
export interface PersistedPhysicalEventModelScopeBinding {
  readonly scope: ThermalScope;
  readonly selections: readonly {
    readonly modelId: string;
    readonly version: string;
  }[];
}

/** Complete, versioned physical-model configuration belonging to one planet. */
export interface PlanetaryPhysicalEventModelConfiguration {
  readonly schemaVersion: 1;
  readonly bodyId: string;
  /** Exact deterministic planet seed used by the registered event models. */
  readonly planetSeed: string;
  /** Scheduler and event-execution limits that affect deterministic outcomes. */
  readonly registryBudget: PhysicalEventModelRegistryBudget;
  readonly revision: string;
  readonly updatedAtUnixMs: number;
  readonly models: readonly PersistedPhysicalEventModel[];
  readonly scopeBindings: readonly PersistedPhysicalEventModelScopeBinding[];
}

export interface PlanetaryPhysicalEventModelConfigurationStore {
  load(bodyId: string): Promise<PlanetaryPhysicalEventModelConfiguration | null>;
  /** Compare-and-swap: null means the configuration does not exist yet. */
  save(
    bodyId: string,
    expectedRevision: string | null,
    next: Omit<PlanetaryPhysicalEventModelConfiguration, "revision" | "updatedAtUnixMs">,
  ): Promise<PlanetaryPhysicalEventModelConfiguration | null>;
  close(): void;
}

export type PhysicalEventModelConfigurationError =
  | "invalidBodyId" | "invalidConfiguration" | "revisionConflict"
  | "duplicateModel" | "duplicateScopeBinding" | "duplicateSelection"
  | "missingModelRegistration" | "modelDescriptorMismatch"
  | "modelParameterMismatch" | "scopeMismatch" | "unavailableModelVersion"
  | "unsupportedSchemaVersion";
