import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";
import type { ThermalSchedulerPolicy } from "./contracts/thermal-scheduler";
import { PlanetaryThermalCoordinator, type ThermalCoordinatorResult, type ThermalTaskExecutor } from "./thermal-coordinator";
import { ThermalWorkerPool } from "./thermal-worker-pool";

export interface PlanetaryThermalPersistence {
  /** Return a revision only when opening is still the exact authoritative snapshot. */
  readRevision(scope: ThermalScope, opening: ThermalReservoirSnapshot): Promise<string | null>;
  /** Must atomically compare expectedRevision and replace opening with candidate. */
  compareAndCommit(input: {
    readonly scope: ThermalScope;
    readonly expectedRevision: string;
    readonly opening: ThermalReservoirSnapshot;
    readonly candidate: ThermalReservoirSnapshot;
  }): Promise<boolean>;
}

export interface PlanetaryThermalRuntimeOptions {
  readonly policy: ThermalSchedulerPolicy;
  readonly persistence: PlanetaryThermalPersistence;
  readonly prepareBatch: (
    job: Parameters<ConstructorParameters<typeof PlanetaryThermalCoordinator>[1]["prepareBatch"]>[0],
    opening: ThermalReservoirSnapshot,
    signal?: AbortSignal,
  ) => Promise<ThermalTransferBatch>;
  /** Test/custom host seam. Production defaults to the bounded Rust/WASM Worker pool. */
  readonly executor?: ThermalTaskExecutor;
  /** Test/custom host seam. Production defaults to the canonical Rust/WASM validator. */
  readonly validateCandidate?: (
    opening: ThermalReservoirSnapshot,
    candidate: ThermalReservoirSnapshot,
    job: Parameters<ConstructorParameters<typeof PlanetaryThermalCoordinator>[1]["validateCandidate"]>[2],
  ) => Promise<void>;
}

export interface PlanetaryThermalTickInput {
  readonly global: ThermalReservoirSnapshot;
  readonly regional: readonly ThermalReservoirSnapshot[];
  readonly activeRegionIds: readonly number[];
  readonly targetGameMicros: string;
  readonly previousRegionCursor: number | null;
  readonly signal?: AbortSignal;
}

export class PlanetaryThermalRuntime {
  private disposed = false;

  constructor(
    private readonly coordinator: PlanetaryThermalCoordinator,
    private readonly ownedExecutor: ThermalWorkerPool | null,
  ) {}

  async tick(input: PlanetaryThermalTickInput): Promise<
    { readonly ok: true; readonly value: ThermalCoordinatorResult }
    | { readonly ok: false; readonly error: string; readonly detail?: string }
  > {
    if (this.disposed) return { ok: false, error: "runtimeDisposed" };
    return this.coordinator.run(input);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ownedExecutor?.dispose();
  }

  get isDisposed(): boolean { return this.disposed; }
}

/**
 * Composes Scheduler -> bounded Worker/Rust execution -> Rust validation -> CAS.
 * The host supplies authoritative storage and physical batch preparation; this
 * runtime deliberately does not invent forcing or persist from inside Workers.
 */
export function createPlanetaryThermalRuntime(options: PlanetaryThermalRuntimeOptions): PlanetaryThermalRuntime {
  const ownedPool = options.executor ? null : new ThermalWorkerPool({ concurrency: 2, maxPendingTasks: 16 });
  const executor = options.executor ?? ownedPool!;
  const validateCandidate = options.validateCandidate ?? (async (
    opening: ThermalReservoirSnapshot,
    candidate: ThermalReservoirSnapshot,
    job: Parameters<ConstructorParameters<typeof PlanetaryThermalCoordinator>[1]["validateCandidate"]>[2],
  ) => {
    const bridge = await import("../wasm/planetary/thermal-validation");
    await bridge.validateThermalCandidateWithRust(opening, candidate, job);
  });
  const coordinator = new PlanetaryThermalCoordinator(options.policy, {
    executor,
    prepareBatch: options.prepareBatch,
    validateCandidate,
    readRevision: options.persistence.readRevision.bind(options.persistence),
    compareAndCommit: options.persistence.compareAndCommit.bind(options.persistence),
  });
  return new PlanetaryThermalRuntime(coordinator, ownedPool);
}
