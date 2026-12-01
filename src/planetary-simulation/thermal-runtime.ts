import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";
import type { ThermalSchedulerPolicy, ThermalScheduledJob } from "./contracts/thermal-scheduler";
import { PlanetaryThermalCoordinator, type ThermalCoordinatorResult, type ThermalTaskExecutor } from "./thermal-coordinator";
import { ThermalWorkerPool } from "./thermal-worker-pool";

export interface PlanetaryThermalPersistence {
  readRevision(scope: ThermalScope, opening: ThermalReservoirSnapshot): Promise<string | null>;
  compareAndCommit(input: {
    readonly scope: ThermalScope;
    readonly expectedRevision: string;
    readonly opening: ThermalReservoirSnapshot;
    readonly candidate: ThermalReservoirSnapshot;
    readonly batch: ThermalTransferBatch;
    readonly signal?: AbortSignal;
  }): Promise<boolean>;
}

export interface PlanetaryThermalRuntimeOptions {
  readonly policy: ThermalSchedulerPolicy;
  readonly persistence: PlanetaryThermalPersistence;
  readonly prepareBatch: (
    job: ThermalScheduledJob,
    opening: ThermalReservoirSnapshot,
    signal?: AbortSignal,
  ) => Promise<ThermalTransferBatch>;
  /** Optional injection seam for tests; production defaults to the bounded Rust/WASM Worker pool. */
  readonly executor?: ThermalTaskExecutor;
  /** Optional injection seam for tests; production defaults to the canonical Rust/WASM validator. */
  readonly validateCandidate?: (
    opening: ThermalReservoirSnapshot,
    candidate: ThermalReservoirSnapshot,
    job: ThermalScheduledJob,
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

/** Composes Scheduler -> Rust/WASM Worker -> Rust validation -> host CAS persistence. */
export function createPlanetaryThermalRuntime(options: PlanetaryThermalRuntimeOptions): PlanetaryThermalRuntime {
  const ownedPool = options.executor ? null : new ThermalWorkerPool({ concurrency: 2, maxPendingTasks: 16 });
  const executor = options.executor ?? ownedPool!;
  const validateCandidate = options.validateCandidate ?? (async (
    opening: ThermalReservoirSnapshot,
    candidate: ThermalReservoirSnapshot,
    job: ThermalScheduledJob,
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
