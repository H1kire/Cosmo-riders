import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalTransferBatch, ThermalTransferEvent } from "./contracts/thermal-transfer";
import {
  planDeterministicPlanetaryEvents,
  type PlanetaryEventDefinition,
  type PlanetaryEventCursor,
  type PlanetaryEventSchedulingBudget,
} from "./contracts/deterministic-event-scheduler";
import {
  buildThermalEventExecutionPlan,
  type ThermalEventEffect,
} from "./thermal-event-execution";
import type { ThermalSchedulerPolicy, ThermalScheduledJob } from "./contracts/thermal-scheduler";
import { PlanetaryThermalCoordinator, type ThermalCoordinatorResult, type ThermalTaskExecutor } from "./thermal-coordinator";
import { ThermalWorkerPool } from "./thermal-worker-pool";

export interface PlanetaryThermalRecoveredState {
  readonly snapshot: ThermalReservoirSnapshot;
  readonly revision: string;
  readonly lastSequence: string;
  readonly appliedEventIds: readonly string[];
  readonly eventCursors: readonly PlanetaryEventCursor[];
}

export interface PlanetaryThermalPersistence {
  loadRecovered?(scope: ThermalScope): Promise<PlanetaryThermalRecoveredState>;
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

export interface PlanetaryThermalEventModel {
  readonly planetSeed: string;
  readonly definitions: readonly PlanetaryEventDefinition[];
  readonly schedulingBudget: PlanetaryEventSchedulingBudget;
  readonly maxSourceEvents: number;
  readonly maxTransferEvents: number;
  /** Pure, deterministic domain model. No generic physical coefficients are assumed. */
  readonly resolveEffects: (event: import("./contracts/deterministic-event-scheduler").ScheduledPlanetaryEvent) => readonly ThermalEventEffect[];
}

export interface PlanetaryThermalRuntimeOptions {
  readonly policy: ThermalSchedulerPolicy;
  readonly persistence: PlanetaryThermalPersistence;
  readonly eventModelForScope?: (
    job: ThermalScheduledJob,
    opening: ThermalReservoirSnapshot,
  ) => PlanetaryThermalEventModel | null | Promise<PlanetaryThermalEventModel | null>;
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
  const prepareBatch = async (
    job: ThermalScheduledJob,
    opening: ThermalReservoirSnapshot,
    signal?: AbortSignal,
  ): Promise<ThermalTransferBatch> => {
    const ensureActive = () => {
      if (signal?.aborted) throw new DOMException("Thermal event preparation aborted.", "AbortError");
    };
    ensureActive();
    const base = await options.prepareBatch(job, opening, signal);
    ensureActive();
    if (!options.eventModelForScope) return base;
    if (!options.persistence.loadRecovered) {
      throw new Error("thermalEventIntegrationRequiresRecoveredPersistenceState");
    }
    const recovered = await options.persistence.loadRecovered(job.scope);
    ensureActive();
    if (JSON.stringify(recovered.snapshot) !== JSON.stringify(opening)) {
      throw new Error("thermalEventIntegrationOpeningSnapshotStale");
    }
    const model = await options.eventModelForScope(job, opening);
    ensureActive();
    if (!model) return base;

    let firstSequence = 1n;
    for (const event of base.events) {
      if (!/^(0|[1-9][0-9]*)$/.test(event.sequence)) throw new Error("thermalBaseBatchSequenceInvalid");
      const sequence = BigInt(event.sequence);
      if (sequence >= firstSequence) firstSequence = sequence + 1n;
    }
    const scheduled = planDeterministicPlanetaryEvents({
      planetSeed: model.planetSeed,
      scope: job.scope,
      intervalStartGameMicros: job.intervalStartGameMicros,
      intervalEndGameMicros: job.intervalEndGameMicros,
      definitions: model.definitions,
      cursors: recovered.eventCursors,
      budget: model.schedulingBudget,
    });
    if (scheduled.ok === false) throw new Error(`thermalEventScheduleRejected:${scheduled.error}`);
    if (base.events.length > job.integrationBudget.maxEvents) {
      throw new Error("thermalBaseBatchEventBudgetExceeded");
    }
    const remainingTransferBudget = job.integrationBudget.maxEvents - base.events.length;
    const execution = buildThermalEventExecutionPlan({
      intervalStartGameMicros: job.intervalStartGameMicros,
      intervalEndGameMicros: job.intervalEndGameMicros,
      events: scheduled.plan.events,
      nextEventCursors: scheduled.plan.cursors,
      alreadyAppliedEventIds: recovered.appliedEventIds,
      firstTransferSequence: firstSequence.toString(),
      maxSourceEvents: model.maxSourceEvents,
      maxTransferEvents: Math.max(1, Math.min(model.maxTransferEvents, remainingTransferBudget || 1)),
      resolveEffects: model.resolveEffects,
    });
    if (execution.ok === false) throw new Error(`thermalEventExecutionRejected:${execution.error}`);
    const sourceIds = new Set([...(base.sourceEventIds ?? []), ...execution.plan.appliedSourceEventIds]);
    const combinedEvents: readonly ThermalTransferEvent[] = [...base.events, ...execution.plan.batch.events];
    if (combinedEvents.length > job.integrationBudget.maxEvents) {
      throw new Error("thermalCombinedBatchEventBudgetExceeded");
    }
    return {
      intervalStartGameMicros: job.intervalStartGameMicros,
      intervalEndGameMicros: job.intervalEndGameMicros,
      events: combinedEvents,
      ...(sourceIds.size ? { sourceEventIds: [...sourceIds].sort() } : {}),
      nextEventCursors: execution.plan.batch.nextEventCursors ?? recovered.eventCursors,
    };
  };
  const coordinator = new PlanetaryThermalCoordinator(options.policy, {
    executor,
    prepareBatch,
    validateCandidate,
    readRevision: options.persistence.readRevision.bind(options.persistence),
    compareAndCommit: options.persistence.compareAndCommit.bind(options.persistence),
  });
  return new PlanetaryThermalRuntime(coordinator, ownedPool);
}
