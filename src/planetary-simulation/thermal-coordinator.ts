import { buildThermalSchedule, type ThermalSchedulePlan, type ThermalSchedulerPolicy } from "./contracts/thermal-scheduler";
import type { ThermalReservoirSnapshot, ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalScheduledJob } from "./contracts/thermal-scheduler";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";
import { thermalScopeKey } from "./thermal-worker-protocol";

export interface ThermalTaskExecutor {
  submit(input: {
    readonly job: ThermalScheduledJob;
    readonly openingSnapshot: ThermalReservoirSnapshot;
    readonly snapshotRevision: string;
    readonly batch: ThermalTransferBatch;
    readonly signal?: AbortSignal;
  }): Promise<ThermalReservoirSnapshot>;
}

/** The commit adapter must implement an atomic compare-and-swap on expectedRevision. */
export interface ThermalCoordinatorAdapters {
  readonly executor: ThermalTaskExecutor;
  prepareBatch(
    job: ThermalScheduledJob,
    opening: ThermalReservoirSnapshot,
    signal?: AbortSignal,
  ): Promise<ThermalTransferBatch>;
  /** Run the authoritative Rust/WASM thermal validator. Throw on any issue. */
  validateCandidate(
    opening: ThermalReservoirSnapshot,
    candidate: ThermalReservoirSnapshot,
    job: ThermalScheduledJob,
  ): Promise<void>;
  /** Return the revision only if opening is still the exact authoritative snapshot; otherwise return null. */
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

export type ThermalCoordinatorJobResult =
  | { readonly scopeKey: string; readonly status: "committed"; readonly expectedRevision: string; readonly snapshot: ThermalReservoirSnapshot }
  | { readonly scopeKey: string; readonly status: "rejected"; readonly reason: string };

export interface ThermalCoordinatorResult {
  readonly plan: ThermalSchedulePlan;
  readonly results: readonly ThermalCoordinatorJobResult[];
}

export type ThermalCoordinatorError =
  | "scheduleRejected"
  | "duplicateSnapshotScope"
  | "missingScheduledSnapshot"
  | "invalidRevision";

/**
 * Orchestrates one bounded scheduler tick. It never mutates snapshots itself:
 * candidate validation is delegated to an adapter and persistence must use CAS.
 */
export class PlanetaryThermalCoordinator {
  constructor(
    private readonly policy: ThermalSchedulerPolicy,
    private readonly adapters: ThermalCoordinatorAdapters,
  ) {}

  async run(input: {
    readonly global: ThermalReservoirSnapshot;
    readonly regional: readonly ThermalReservoirSnapshot[];
    readonly activeRegionIds: readonly number[];
    readonly targetGameMicros: string;
    readonly previousRegionCursor: number | null;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly ok: true; readonly value: ThermalCoordinatorResult }
    | { readonly ok: false; readonly error: ThermalCoordinatorError; readonly detail?: string }> {
    if (input.signal?.aborted) throw new DOMException("Thermal coordinator aborted.", "AbortError");
    const scheduled = buildThermalSchedule(
      input.global, input.regional, input.activeRegionIds,
      input.targetGameMicros, input.previousRegionCursor, this.policy,
    );
    if (scheduled.ok === false) return { ok: false, error: "scheduleRejected", detail: scheduled.error };

    const snapshots = new Map<string, ThermalReservoirSnapshot>();
    for (const snapshot of [input.global, ...input.regional]) {
      const key = thermalScopeKey(snapshot.scope);
      if (snapshots.has(key)) return { ok: false, error: "duplicateSnapshotScope", detail: key };
      snapshots.set(key, snapshot);
    }

    const outcomes = await Promise.all(scheduled.plan.jobs.map(async job => {
      const scopeKey = thermalScopeKey(job.scope);
      const opening = snapshots.get(scopeKey);
      if (!opening) return { scopeKey, status: "rejected" as const, reason: "missingScheduledSnapshot" };
      try {
        if (input.signal?.aborted) throw new DOMException("Thermal coordinator aborted.", "AbortError");
        const revision = await this.adapters.readRevision(job.scope, opening);
        if (revision === null) throw new Error("openingSnapshotStale");
        if (!/^(0|[1-9][0-9]*)$/.test(revision)) throw new Error("invalidRevision");
        const batch = await this.adapters.prepareBatch(job, opening, input.signal);
        if (batch.intervalStartGameMicros !== job.intervalStartGameMicros
            || batch.intervalEndGameMicros !== job.intervalEndGameMicros) {
          throw new Error("preparedBatchIntervalMismatch");
        }
        const candidate = await this.adapters.executor.submit({
          job, openingSnapshot: opening, snapshotRevision: revision, batch, signal: input.signal,
        });
        if (candidate.accountedAtGameMicros !== job.intervalEndGameMicros) {
          throw new Error("candidateTimeMismatch");
        }
        if (input.signal?.aborted) throw new DOMException("Thermal coordinator aborted.", "AbortError");
        await this.adapters.validateCandidate(opening, candidate, job);
        const committed = await this.adapters.compareAndCommit({
          scope: job.scope, expectedRevision: revision, opening, candidate, batch, signal: input.signal,
        });
        if (!committed) throw new Error("authoritativeRevisionChanged");
        return { scopeKey, status: "committed" as const, expectedRevision: revision, snapshot: candidate };
      } catch (error) {
        // Preserve successful sibling commits in the result even when this job is aborted.
        // The application session must publish every committed snapshot before a retry.
        return {
          scopeKey, status: "rejected" as const,
          reason: error instanceof DOMException && error.name === "AbortError"
            ? "aborted"
            : error instanceof Error ? error.message : String(error),
        };
      }
    }));

    return {
      ok: true,
      value: {
        plan: scheduled.plan,
        // Promise completion order is nondeterministic; expose results in scheduler order.
        results: outcomes,
      },
    };
  }
}
