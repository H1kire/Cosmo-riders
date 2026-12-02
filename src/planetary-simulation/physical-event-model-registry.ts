import type { ScheduledPlanetaryEvent } from "./contracts/deterministic-event-scheduler";
import type {
  PhysicalEventModelRegistration,
  PhysicalEventModelDescriptor,
  PhysicalEventModelRegistryBudget,
  PhysicalEventModelRegistryError,
  PhysicalEventModelSelection,
  PhysicalEventParameterDefinition,
  PhysicalEventParameterValue,
  ResolvedPhysicalEventModel,
} from "./contracts/physical-event-model";
import type { ThermalScope, ThermalReservoirSnapshot } from "./contracts/thermal-reservoir";
import type { ThermalScheduledJob } from "./contracts/thermal-scheduler";

const U64_MAX = 18_446_744_073_709_551_615n;
const DECIMAL = /^-?(0|[1-9][0-9]*)$/;
const UNSIGNED_DECIMAL = /^(0|[1-9][0-9]*)$/;

function isScope(value: unknown): value is "global" | "regional" {
  return value === "global" || value === "regional";
}

function supportsScope(scope: ThermalScope, supported: readonly ("global" | "regional")[]): boolean {
  return supported.includes(scope.kind);
}

function validateParameter(
  definition: PhysicalEventParameterDefinition,
  value: PhysicalEventParameterValue,
): boolean {
  switch (definition.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        && (definition.minimum === undefined || value >= definition.minimum)
        && (definition.maximum === undefined || value <= definition.maximum);
    case "decimalString":
      return typeof value === "string" && DECIMAL.test(value);
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string" && value.trim().length > 0;
    case "enum":
      return typeof value === "string" && (definition.allowedValues ?? []).includes(value);
  }
}

function validateParameterDefinition(definition: PhysicalEventParameterDefinition): boolean {
  if (!definition.key.trim()) return false;
  if (definition.type === "number") {
    return typeof definition.unit === "string" && definition.unit.trim().length > 0
      && (definition.minimum === undefined || Number.isFinite(definition.minimum))
      && (definition.maximum === undefined || Number.isFinite(definition.maximum))
      && (definition.minimum === undefined || definition.maximum === undefined
        || definition.minimum <= definition.maximum)
      && definition.allowedValues === undefined;
  }
  if (definition.minimum !== undefined || definition.maximum !== undefined) return false;
  if (definition.type === "enum") {
    return Array.isArray(definition.allowedValues) && definition.allowedValues.length > 0
      && definition.allowedValues.every(value => typeof value === "string" && value.trim().length > 0)
      && new Set(definition.allowedValues).size === definition.allowedValues.length;
  }
  if (definition.type === "decimalString" || definition.type === "boolean" || definition.type === "string") {
    return definition.allowedValues === undefined;
  }
  return false;
}

function validateRegistration(registration: PhysicalEventModelRegistration): PhysicalEventModelRegistryError | null {
  if (typeof registration.resolveEffects !== "function") return "invalidModelImplementation";
  const descriptor = registration.descriptor;
  if (!descriptor.modelId.trim()) return "invalidModelId";
  if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(descriptor.version)) return "invalidModelVersion";
  if (!descriptor.supportedScopes.length || descriptor.supportedScopes.some(scope => !isScope(scope))
      || new Set(descriptor.supportedScopes).size !== descriptor.supportedScopes.length) return "invalidScope";

  const parameterKeys = new Set<string>();
  for (const parameter of descriptor.parameters) {
    if (!validateParameterDefinition(parameter)) return "invalidParameterDefinition";
    if (parameterKeys.has(parameter.key)) return "duplicateParameter";
    parameterKeys.add(parameter.key);
  }
  for (const key of Object.keys(registration.parameterValues)) {
    if (!parameterKeys.has(key)) return "unknownParameterValue";
  }
  for (const parameter of descriptor.parameters) {
    const value = registration.parameterValues[parameter.key];
    if (value === undefined) {
      if (parameter.required) return "missingParameterValue";
      continue;
    }
    if (!validateParameter(parameter, value)) return "invalidParameterValue";
  }

  if (descriptor.events.length === 0) return "invalidEventDefinition";
  const eventIds = new Set<string>();
  for (const event of descriptor.events) {
    if (!event.eventTypeId.trim() || !UNSIGNED_DECIMAL.test(event.cadenceGameMicros)
        || BigInt(event.cadenceGameMicros) <= 0n
        || (event.importance !== "significant" && event.importance !== "background")) return "invalidEventDefinition";
    if (eventIds.has(event.eventTypeId)) return "duplicateEventType";
    eventIds.add(event.eventTypeId);
    if (!event.supportedScopes.length || event.supportedScopes.some(scope => !isScope(scope))
        || event.supportedScopes.some(scope => !descriptor.supportedScopes.includes(scope))
        || new Set(event.supportedScopes).size !== event.supportedScopes.length) return "invalidScope";
    if (event.parameterKeys.some(key => !parameterKeys.has(key))
        || new Set(event.parameterKeys).size !== event.parameterKeys.length) return "unknownEventParameter";
  }
  return null;
}

/**
 * Strict, per-planet registry. A model version is selected explicitly; no
 * "latest" fallback or silent parameter migration is performed.
 */
export class PlanetaryPhysicalEventModelRegistry {
  private readonly registrations = new Map<string, PhysicalEventModelRegistration>();
  private readonly budget: PhysicalEventModelRegistryBudget;

  constructor(
    private readonly planetSeed: string,
    budget: PhysicalEventModelRegistryBudget,
  ) {
    this.budget = Object.freeze({
      scheduling: Object.freeze({ ...budget.scheduling }),
      maxSourceEvents: budget.maxSourceEvents,
      maxTransferEvents: budget.maxTransferEvents,
    });
  }

  register(registration: PhysicalEventModelRegistration):
    { readonly ok: true } | { readonly ok: false; readonly error: PhysicalEventModelRegistryError } {
    if (!UNSIGNED_DECIMAL.test(this.planetSeed) || BigInt(this.planetSeed) > U64_MAX) {
      return { ok: false, error: "invalidPlanetSeed" };
    }
    if (!Number.isSafeInteger(this.budget.scheduling.maxDefinitions) || this.budget.scheduling.maxDefinitions < 1
        || !Number.isSafeInteger(this.budget.scheduling.maxSignificantEventsPerDefinition)
        || this.budget.scheduling.maxSignificantEventsPerDefinition < 1
        || !Number.isSafeInteger(this.budget.maxSourceEvents) || this.budget.maxSourceEvents < 1
        || !Number.isSafeInteger(this.budget.maxTransferEvents) || this.budget.maxTransferEvents < 1) {
      return { ok: false, error: "invalidBudget" };
    }
    const invalid = validateRegistration(registration);
    if (invalid) return { ok: false, error: invalid };
    const key = `${registration.descriptor.modelId}@${registration.descriptor.version}`;
    if (this.registrations.has(key)) return { ok: false, error: "duplicateModelVersion" };
    const descriptor = registration.descriptor;
    const frozenRegistration: PhysicalEventModelRegistration = Object.freeze({
      descriptor: Object.freeze({
        ...descriptor,
        supportedScopes: Object.freeze([...descriptor.supportedScopes]),
        parameters: Object.freeze(descriptor.parameters.map(parameter => Object.freeze({
          ...parameter,
          ...(parameter.allowedValues ? { allowedValues: Object.freeze([...parameter.allowedValues]) } : {}),
        }))),
        events: Object.freeze(descriptor.events.map(event => Object.freeze({
          ...event,
          supportedScopes: Object.freeze([...event.supportedScopes]),
          parameterKeys: Object.freeze([...event.parameterKeys]),
        }))),
      }),
      parameterValues: Object.freeze({ ...registration.parameterValues }),
      resolveEffects: registration.resolveEffects,
    });
    this.registrations.set(key, frozenRegistration);
    return { ok: true };
  }

  resolveForScope(
    scope: ThermalScope,
    selections: readonly PhysicalEventModelSelection[],
  ): { readonly ok: true; readonly model: ResolvedPhysicalEventModel }
   | { readonly ok: false; readonly error: PhysicalEventModelRegistryError; readonly detail?: string } {
    if (scope.kind !== "global" && scope.kind !== "regional") return { ok: false, error: "invalidScope" };
    if (scope.kind === "regional"
        && (!Number.isSafeInteger(scope.regionId) || scope.regionId < 0 || scope.regionId > 0xffff_ffff)) {
      return { ok: false, error: "invalidScope" };
    }
    if (selections.length === 0) return { ok: false, error: "modelNotFound" };

    const selectedKeys = new Set<string>();
    const definitions = [];
    const handlers = new Map<string, {
      readonly registration: PhysicalEventModelRegistration;
      readonly parameterValues: Readonly<Record<string, PhysicalEventParameterValue>>;
    }>();
    for (const selection of selections) {
      const key = `${selection.modelId}@${selection.version}`;
      if (selection.scope.kind !== scope.kind
          || (scope.kind === "regional" && selection.scope.kind === "regional" && selection.scope.regionId !== scope.regionId)) {
        return { ok: false, error: "invalidScope", detail: key };
      }
      if (selectedKeys.has(key)) return { ok: false, error: "duplicateModelVersion", detail: key };
      selectedKeys.add(key);
      const registration = this.registrations.get(key);
      if (!registration) return { ok: false, error: "modelNotFound", detail: key };
      if (!supportsScope(scope, registration.descriptor.supportedScopes)) {
        return { ok: false, error: "scopeNotSupported", detail: key };
      }
      for (const event of registration.descriptor.events) {
        if (!event.supportedScopes.includes(scope.kind)) continue;
        if (handlers.has(event.eventTypeId)) return { ok: false, error: "duplicateEventType", detail: event.eventTypeId };
        definitions.push({
          eventTypeId: event.eventTypeId,
          cadenceGameMicros: event.cadenceGameMicros,
          importance: event.importance,
        });
        const eventParameters: Record<string, PhysicalEventParameterValue> = {};
        for (const parameterKey of event.parameterKeys) {
          const value = registration.parameterValues[parameterKey];
          if (value !== undefined) eventParameters[parameterKey] = value;
        }
        handlers.set(event.eventTypeId, {
          registration,
          parameterValues: Object.freeze(eventParameters),
        });
      }
    }
    if (definitions.length === 0 || definitions.length > this.budget.scheduling.maxDefinitions) {
      return { ok: false, error: definitions.length === 0 ? "modelNotFound" : "invalidBudget" };
    }

    const resolveEffects = (event: ScheduledPlanetaryEvent) => {
      const handler = handlers.get(event.eventTypeId);
      if (!handler) throw new Error(`unregisteredEventType:${event.eventTypeId}`);
      return handler.registration.resolveEffects(event, handler.parameterValues);
    };
    return {
      ok: true,
      model: {
        planetSeed: this.planetSeed,
        definitions,
        schedulingBudget: this.budget.scheduling,
        maxSourceEvents: this.budget.maxSourceEvents,
        maxTransferEvents: this.budget.maxTransferEvents,
        resolveEffects,
      },
    };
  }

  has(modelId: string, version: string): boolean {
    return this.registrations.has(`${modelId}@${version}`);
  }

  getPersistedRegistration(modelId: string, version: string):
    { readonly descriptor: PhysicalEventModelDescriptor; readonly parameterValues: Readonly<Record<string, PhysicalEventParameterValue>> }
    | null {
    const registration = this.registrations.get(`${modelId}@${version}`);
    if (!registration) return null;
    return {
      descriptor: registration.descriptor,
      parameterValues: registration.parameterValues,
    };
  }

  getPlanetSeed(): string { return this.planetSeed; }

  getExecutionBudget(): PhysicalEventModelRegistryBudget { return this.budget; }

  get size(): number { return this.registrations.size; }
}


/** Adapter for createPlanetaryThermalRuntime({ eventModelForScope }). */
export function createPhysicalEventModelProvider(
  registry: PlanetaryPhysicalEventModelRegistry,
  selectionsForScope: (
    job: ThermalScheduledJob,
    opening: ThermalReservoirSnapshot,
  ) => readonly PhysicalEventModelSelection[],
): (
  job: ThermalScheduledJob,
  opening: ThermalReservoirSnapshot,
) => ResolvedPhysicalEventModel {
  return (job, opening) => {
    const result = registry.resolveForScope(job.scope, selectionsForScope(job, opening));
    if (result.ok === false) {
      throw new Error(`physicalEventModelRegistryRejected:${result.error}${result.detail ? `:${result.detail}` : ""}`);
    }
    return result.model;
  };
}
