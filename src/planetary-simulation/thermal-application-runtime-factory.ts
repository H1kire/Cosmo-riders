import type { ThermalReservoirSnapshot } from "./contracts/thermal-reservoir";
import type {
  PlanetaryThermalApplicationLifecycleOptions,
  ThermalApplicationPersistence,
  ThermalApplicationRuntime,
} from "./thermal-application-lifecycle";
import {
  createPlanetaryThermalRuntime,
  type PlanetaryThermalEventModel,
  type PlanetaryThermalPersistence,
  type PlanetaryThermalRuntimeOptions,
} from "./thermal-runtime";
import type { ThermalScheduledJob } from "./contracts/thermal-scheduler";

type RuntimeFactoryOptions = Omit<PlanetaryThermalRuntimeOptions, "persistence" | "eventModelForScope">;

function isRuntimePersistence(
  persistence: ThermalApplicationPersistence,
): persistence is ThermalApplicationPersistence & PlanetaryThermalPersistence {
  const candidate = persistence as ThermalApplicationPersistence & Partial<PlanetaryThermalPersistence>;
  return typeof candidate.readRevision === "function"
    && typeof candidate.compareAndCommit === "function";
}

/**
 * Production composition seam for PlanetaryThermalApplicationLifecycle.
 * It forwards the lifecycle's scope-pinned model provider into the real
 * Scheduler -> Worker/Rust -> Validator -> transactional persistence runtime.
 */
export function createPlanetaryThermalApplicationRuntimeFactory(
  options: RuntimeFactoryOptions,
): PlanetaryThermalApplicationLifecycleOptions["createRuntime"] {
  return (
    persistence: ThermalApplicationPersistence,
    eventModelForScope?: (
      job: ThermalScheduledJob,
      opening: ThermalReservoirSnapshot,
    ) => Promise<PlanetaryThermalEventModel | null>,
  ): ThermalApplicationRuntime => {
    if (!isRuntimePersistence(persistence)) {
      throw new Error("thermalApplicationRuntimeRequiresTransactionalPersistence");
    }
    return createPlanetaryThermalRuntime({
      ...options,
      persistence,
      ...(eventModelForScope ? { eventModelForScope } : {}),
    });
  };
}
