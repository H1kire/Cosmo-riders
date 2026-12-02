import type {
  PhysicalEventModelConfigurationError,
  PersistedPhysicalEventModel,
  PersistedPhysicalEventModelScopeBinding,
  PlanetaryPhysicalEventModelConfiguration,
  PlanetaryPhysicalEventModelConfigurationStore,
} from "./contracts/physical-event-model-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";
import { PlanetaryPhysicalEventModelRegistry } from "./physical-event-model-registry";
import { PlanetaryPhysicalEventModelIndexedDbStore, type PhysicalEventModelIndexedDbOptions } from "./physical-event-model-indexeddb-store";

export interface PhysicalEventModelConfigurationSelection {
  readonly scope: ThermalScope;
  readonly selections: readonly { readonly modelId: string; readonly version: string }[];
}

export type PhysicalEventModelConfigurationResult =
  | { readonly ok: true; readonly configuration: PlanetaryPhysicalEventModelConfiguration }
  | { readonly ok: false; readonly error: PhysicalEventModelConfigurationError; readonly detail?: string };

function sameScope(a: ThermalScope, b: ThermalScope): boolean {
  return a.kind === b.kind && (a.kind === "global"
    || (b.kind === "regional" && a.regionId === b.regionId));
}

function scopeKey(scope: ThermalScope): string {
  return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function sameValue(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function validateSelections(
  selections: readonly PhysicalEventModelConfigurationSelection[],
): PhysicalEventModelConfigurationError | null {
  const scopes = new Set<string>();
  for (const binding of selections) {
    if (binding.scope.kind !== "global" && binding.scope.kind !== "regional") return "scopeMismatch";
    if (binding.scope.kind === "regional"
        && (!Number.isSafeInteger(binding.scope.regionId) || binding.scope.regionId < 0 || binding.scope.regionId > 0xffff_ffff)) {
      return "scopeMismatch";
    }
    const key = scopeKey(binding.scope);
    if (scopes.has(key)) return "duplicateScopeBinding";
    scopes.add(key);
    if (binding.selections.length === 0) return "invalidConfiguration";
    const models = new Set<string>();
    for (const selection of binding.selections) {
      const modelKey = `${selection.modelId}@${selection.version}`;
      if (models.has(modelKey)) return "duplicateSelection";
      models.add(modelKey);
    }
  }
  return null;
}

/**
 * Persists exact model builds, validated parameter snapshots and per-scope
 * selections. Executable resolvers must be supplied by the installed code.
 */
export class PlanetaryPhysicalEventModelPersistence {
  static async open(
    bodyId: string,
    registry: PlanetaryPhysicalEventModelRegistry,
    options: PhysicalEventModelIndexedDbOptions = {},
  ): Promise<PlanetaryPhysicalEventModelPersistence> {
    const store = await PlanetaryPhysicalEventModelIndexedDbStore.open(bodyId, options);
    return new PlanetaryPhysicalEventModelPersistence(bodyId, store, registry);
  }

  constructor(
    private readonly bodyId: string,
    private readonly store: PlanetaryPhysicalEventModelConfigurationStore,
    private readonly registry: PlanetaryPhysicalEventModelRegistry,
  ) {}

  async save(
    expectedRevision: string | null,
    selections: readonly PhysicalEventModelConfigurationSelection[],
  ): Promise<PhysicalEventModelConfigurationResult> {
    if (!this.bodyId.trim()) return { ok: false, error: "invalidBodyId" };
    const invalid = validateSelections(selections);
    if (invalid) return { ok: false, error: invalid };

    const modelsByKey = new Map<string, PersistedPhysicalEventModel>();
    const bindings: PersistedPhysicalEventModelScopeBinding[] = [];
    for (const binding of selections) {
      const selected = [...binding.selections].sort((a, b) => {
        const left = `${a.modelId}@${a.version}`, right = `${b.modelId}@${b.version}`;
        return left < right ? -1 : left > right ? 1 : 0;
      });
      for (const selection of selected) {
        const key = `${selection.modelId}@${selection.version}`;
        const registration = this.registry.getPersistedRegistration(selection.modelId, selection.version);
        if (!registration) return { ok: false, error: "missingModelRegistration", detail: key };
        if (!registration.descriptor.supportedScopes.includes(binding.scope.kind)
            || !registration.descriptor.events.some(event => event.supportedScopes.includes(binding.scope.kind))) {
          return { ok: false, error: "scopeMismatch", detail: key };
        }
        modelsByKey.set(key, {
          modelId: selection.modelId,
          version: selection.version,
          descriptor: registration.descriptor,
          parameterValues: registration.parameterValues,
        });
      }
      bindings.push({ scope: binding.scope, selections: selected });
    }

    const next = {
      schemaVersion: 1 as const,
      bodyId: this.bodyId,
      planetSeed: this.registry.getPlanetSeed(),
      registryBudget: this.registry.getExecutionBudget(),
      models: [...modelsByKey.values()].sort((a, b) => {
        const left = `${a.modelId}@${a.version}`, right = `${b.modelId}@${b.version}`;
        return left < right ? -1 : left > right ? 1 : 0;
      }),
      scopeBindings: bindings.sort((a, b) => {
        const left = scopeKey(a.scope), right = scopeKey(b.scope);
        return left < right ? -1 : left > right ? 1 : 0;
      }),
    };
    const saved = await this.store.save(this.bodyId, expectedRevision, next);
    if (!saved) return { ok: false, error: "revisionConflict" };
    return { ok: true, configuration: saved };
  }

  /**
   * Explicit configuration migration. The caller supplies the complete target
   * model selections and exact current revision; no implicit version mapping
   * or parameter conversion is attempted.
   */
  async migrate(
    expectedRevision: string,
    targetSelections: readonly PhysicalEventModelConfigurationSelection[],
  ): Promise<PhysicalEventModelConfigurationResult> {
    const current = await this.store.load(this.bodyId);
    if (!current || current.revision !== expectedRevision) {
      return { ok: false, error: "revisionConflict" };
    }
    if (current.schemaVersion !== 1) {
      return { ok: false, error: "unsupportedSchemaVersion" };
    }
    return this.save(expectedRevision, targetSelections);
  }

  async loadAndValidate(): Promise<PhysicalEventModelConfigurationResult> {
    const configuration = await this.store.load(this.bodyId);
    if (!configuration) return { ok: false, error: "invalidConfiguration", detail: "configurationNotFound" };
    if (configuration.schemaVersion !== 1) return { ok: false, error: "unsupportedSchemaVersion" };
    if (configuration.bodyId !== this.bodyId
        || !/^(0|[1-9][0-9]*)$/.test(configuration.planetSeed)
        || configuration.planetSeed !== this.registry.getPlanetSeed()
        || !sameValue(configuration.registryBudget, this.registry.getExecutionBudget())
        || !/^(0|[1-9][0-9]*)$/.test(configuration.revision)
        || !Number.isSafeInteger(configuration.updatedAtUnixMs) || configuration.updatedAtUnixMs < 0) {
      return { ok: false, error: "invalidConfiguration" };
    }

    const invalid = validateSelections(configuration.scopeBindings.map(binding => ({
      scope: binding.scope,
      selections: binding.selections,
    })));
    if (invalid) return { ok: false, error: invalid };

    const models = new Map<string, PersistedPhysicalEventModel>();
    for (const model of configuration.models) {
      const key = `${model.modelId}@${model.version}`;
      if (models.has(key)) return { ok: false, error: "duplicateModel", detail: key };
      models.set(key, model);
      const installed = this.registry.getPersistedRegistration(model.modelId, model.version);
      if (!installed) return { ok: false, error: "unavailableModelVersion", detail: key };
      if (!sameValue(installed.descriptor, model.descriptor)) {
        return { ok: false, error: "modelDescriptorMismatch", detail: key };
      }
      if (!sameValue(installed.parameterValues, model.parameterValues)) {
        return { ok: false, error: "modelParameterMismatch", detail: key };
      }
    }

    for (const binding of configuration.scopeBindings) {
      for (const selection of binding.selections) {
        const key = `${selection.modelId}@${selection.version}`;
        if (!models.has(key)) return { ok: false, error: "invalidConfiguration", detail: key };
        const installed = this.registry.getPersistedRegistration(selection.modelId, selection.version);
        if (!installed || !installed.descriptor.supportedScopes.includes(binding.scope.kind)
            || !installed.descriptor.events.some(event => event.supportedScopes.includes(binding.scope.kind))) {
          return { ok: false, error: "scopeMismatch", detail: key };
        }
      }
    }
    return { ok: true, configuration };
  }

  async selectionsForScope(scope: ThermalScope):
    Promise<{ readonly ok: true; readonly selections: readonly { readonly modelId: string; readonly version: string }[] }
      | { readonly ok: false; readonly error: PhysicalEventModelConfigurationError; readonly detail?: string }> {
    const loaded = await this.loadAndValidate();
    if (loaded.ok === false) return loaded;
    const binding = loaded.configuration.scopeBindings.find(item => sameScope(item.scope, scope));
    if (!binding) return { ok: false, error: "scopeMismatch", detail: scopeKey(scope) };
    return { ok: true, selections: binding.selections };
  }

  close(): void {
    this.store.close();
  }
}
